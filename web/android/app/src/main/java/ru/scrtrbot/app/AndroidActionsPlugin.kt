package ru.scrtrbot.app

import android.app.AlertDialog
import android.content.SharedPreferences
import android.content.pm.PackageManager
import android.net.Uri
import android.webkit.WebView
import android.widget.TextView
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.WebViewListener
import com.getcapacitor.annotation.CapacitorPlugin

internal const val DEMO = "ru.scrtrbot.coupons"

private data class Target(val key: String, val pkg: String, val title: String, val app: SelectedApp? = null)

private val legacy = listOf(
    Target("telegram", "org.telegram.messenger", "Telegram · открытие и жесты"),
    Target("youtube", "com.google.android.youtube", "YouTube · открытие и жесты"),
    Target("rostics_demo", DEMO, "Тестовые купоны · чтение каталога и корзины, поиск, добавление и навигация")
)

@CapacitorPlugin(name = "AndroidActions")
class AndroidActionsPlugin : Plugin() {
    private var dialog: AlertDialog? = null
    private var pending: PluginCall? = null
    private var service: ActionService? = null
    private var token: String? = null
    private var host: String? = null
    private var allowed = emptyList<Target>()
    private val consumed = mutableSetOf<String>()
    private val navigation = object : WebViewListener() {
        override fun onPageStarted(webView: WebView) { disconnected() }
    }
    private val preferences = SharedPreferences.OnSharedPreferenceChangeListener { _, key ->
        if (key == "url" || key == null) disconnected()
    }
    private val disconnected: () -> Unit = {
        val old = token
        revoke()
        if (old != null) notifyListeners("revoked", JSObject().put("token", old))
    }

    private fun revoke() {
        val active = service ?: return
        service = null
        token = null
        host = null
        allowed = emptyList()
        consumed.clear()
        activity.getSharedPreferences("host", 0).unregisterOnSharedPreferenceChangeListener(preferences)
        active.stopControl()
        dialog?.dismiss()
        dialog = null
        pending?.reject("Отменено")
        pending = null
    }

    override fun handleOnPause() {
        // The socket lives in the background WebView while the selected app is in front.
        if (pending != null) revoke()
        super.handleOnPause()
    }

    override fun handleOnDestroy() {
        revoke()
        bridge.removeWebViewListener(navigation)
        super.handleOnDestroy()
    }

    private fun trusted(): Boolean {
        val page = Uri.parse(bridge.webView.url ?: return false)
        return host != null && host == HostAddress.get(activity) && "${page.scheme}://${page.authority}" == host
    }

    private fun available(target: Target): Boolean = with(activity.packageManager) {
        if (target.app != null) return SelectedApp.resolve(activity, target.pkg) == target.app
        (target.pkg != DEMO || BuildConfig.CONTROL_LAB &&
            checkSignatures(activity.packageName, DEMO) == PackageManager.SIGNATURE_MATCH) &&
            getLaunchIntentForPackage(target.pkg)?.component?.packageName == target.pkg
    }

    @PluginMethod
    fun enable(call: PluginCall) = activity.runOnUiThread {
        revoke()
        val protocol = call.getInt("protocol")
        if (protocol != 2 && protocol != 3)
            return@runOnUiThread call.reject("Обновите Host и интерфейс Secretary перед подключением")
        val active = ActionService.current
        val requestToken = call.getString("token")
        host = HostAddress.get(activity)
        if (!trusted() || MainActivity.resumed !== activity || active == null || !active.unlocked() || requestToken.isNullOrBlank()) {
            return@runOnUiThread call.reject("Разблокируйте устройство и включите «Действия Secretary» в специальных возможностях Android")
        }
        val choices = if (protocol == 3) SelectedApp.choices(activity).map { app ->
            val pkg = app.component.packageName
            Target(pkg, pkg, if (pkg == SelectedApp.ROSTICS) "Rostic’s · $pkg" else pkg, app)
        } else legacy.filter(::available)
        if (choices.isEmpty()) return@runOnUiThread call.reject("Нет доступных приложений")
        if (!active.beginConsent(disconnected)) return@runOnUiThread call.reject("Служба занята")
        service = active
        bridge.removeWebViewListener(navigation)
        bridge.addWebViewListener(navigation)
        activity.getSharedPreferences("host", 0).registerOnSharedPreferenceChangeListener(preferences)
        pending = call
        val checked = BooleanArray(choices.size)
        dialog = AlertDialog.Builder(activity)
            .setCustomTitle(TextView(activity).apply {
                val inset = (20 * resources.displayMetrics.density).toInt()
                setPadding(inset, inset, inset, inset / 2)
                textSize = 17f
                text = "Разрешить управление через специальные возможности?\n$host\n" +
                    if (protocol == 3) "На один запрос. Host получит выбранные пакеты, кнопки и данные каталога. " +
                        "Разрешаете открытие, навигацию и поиск? Отзыв кнопкой СТОП."
                    else "Выберите приложения для текущего соединения. Чтобы отозвать доступ, нажмите СТОП."
            })
            .setMultiChoiceItems(choices.map { it.title }.toTypedArray(), checked) { d, _, _ ->
                (d as AlertDialog).getButton(AlertDialog.BUTTON_POSITIVE).isEnabled = checked.any { it }
            }
            .setNegativeButton("Отмена") { _, _ -> if (pending === call) revoke() }
            .setOnCancelListener { if (pending === call) revoke() }
            .setPositiveButton("Разрешить") { _, _ ->
                if (pending !== call) return@setPositiveButton
                val selected = choices.filterIndexed { index, _ -> checked[index] }
                if (!trusted() || MainActivity.resumed !== activity || selected.isEmpty() ||
                    !selected.all(::available) || !active.showStop()) {
                    revoke()
                    return@setPositiveButton
                }
                dialog = null
                pending = null
                token = requestToken
                allowed = selected
                call.resolve(JSObject().put("token", requestToken).put("protocol", protocol)
                    .put("installed", JSArray(selected.map { it.key })))
            }.show().also {
                it.getButton(AlertDialog.BUTTON_POSITIVE).apply {
                    isEnabled = false
                    filterTouchesWhenObscured = true
                }
            }
    }

    @PluginMethod
    fun disable(call: PluginCall) = activity.runOnUiThread {
        revoke()
        call.resolve()
    }

    @PluginMethod
    fun execute(call: PluginCall) = activity.runOnUiThread {
        val active = service
        val grant = token
        val target = allowed.singleOrNull { it.key == call.getString("target") }
        val id = call.getString("id")
        val expires = call.getLong("expires")
        val command = ControlCommand(call.getString("action").orEmpty(), call.getString("screen"),
            call.getString("element"), call.getString("text"))
        fun blocked() = call.resolve(JSObject().put("status", "blocked"))
        if (active == null || grant == null || grant != call.getString("token") || target == null ||
            id.isNullOrBlank() || id.length > 128 || expires == null || consumed.size >= 4096 ||
            !consumed.add(id) || !command.valid(target.pkg == DEMO, target.app != null)) return@runOnUiThread blocked()

        fun authorized(): Boolean = service === active && token == grant && trusted() && available(target)
        active.execute(activity as MainActivity, target.pkg, command, expires, target.app, ::authorized,
            canLeave = { pkg -> pkg == activity.packageName || allowed.any { it.pkg == pkg } }) { status, screen, elements ->
            val result = JSObject().put("status", status)
            if (screen != null) {
                result.put("screen", screen)
                result.put("elements", JSArray(elements.map {
                    JSObject().put("id", it.id).put("label", it.label).put("actions", JSArray(it.actions))
                }))
            }
            call.resolve(result)
        }
    }
}
