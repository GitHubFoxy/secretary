package ru.scrtrbot.app

import android.app.AlertDialog
import android.content.SharedPreferences
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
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
    private var frames: MenuFrames? = null
    private var scan: MenuScan? = null
    private var dialog: AlertDialog? = null
    private var pending: PluginCall? = null
    private var service: ActionService? = null
    private var token: String? = null
    private var host: String? = null
    private var allowed = emptyList<Target>()
    private var allApps: ControlledApps<SelectedApp>? = null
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
        scan?.cancel()
        val active = service ?: return
        frames?.close()
        frames = null
        service = null
        token = null
        host = null
        allowed = emptyList()
        allApps = null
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
        scan?.paused()
        frames?.paused()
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
    fun controlInfo(call: PluginCall) {
        call.resolve(JSObject().put("allApps", Build.VERSION.SDK_INT >= 28)
            .put("menuScan", Build.VERSION.SDK_INT >= 34)
            .put("screenshot", Build.VERSION.SDK_INT >= 34))
    }

    @PluginMethod
    fun cancelMenu(call: PluginCall) = activity.runOnUiThread {
        scan?.cancel()
        call.resolve()
    }

    @PluginMethod
    fun scanMenu(call: PluginCall) = activity.runOnUiThread {
        if (Build.VERSION.SDK_INT < 34 || scan != null || service != null || MainActivity.resumed !== activity)
            return@runOnUiThread call.reject("Сначала завершите управление и откройте Secretary на Android 14 или новее")
        host = HostAddress.get(activity)
        val active = ActionService.current
        if (!trusted() || active == null || !active.unlocked())
            return@runOnUiThread call.reject("Включите «Действия Secretary» в специальных возможностях")
        val pkg = if (BuildConfig.CONTROL_LAB) "sample.catalog" else SelectedApp.ROSTICS
        val app = SelectedApp.resolve(activity, pkg)
            ?: return@runOnUiThread call.reject("Установите официальное приложение Rostic’s")
        bridge.removeWebViewListener(navigation)
        bridge.addWebViewListener(navigation)
        val prefs = activity.getSharedPreferences("host", 0)
        prefs.registerOnSharedPreferenceChangeListener(preferences)
        val reader = MenuScan(activity, active, app, ::trusted) { reason, items ->
            scan = null
            prefs.unregisterOnSharedPreferenceChangeListener(preferences)
            host = null
            call.resolve(JSObject().put("reason", reason).put("items", JSArray(items.map {
                JSObject().put("name", it.first).put("price", it.second)
            })))
        }
        scan = reader
        reader.confirm()
    }

    @PluginMethod
    fun enable(call: PluginCall) = activity.runOnUiThread {
        revoke()
        val protocol = call.getInt("protocol")
        if (protocol == 4 && Build.VERSION.SDK_INT < 28)
            return@runOnUiThread call.reject("Для всех приложений нужен Android 9 или новее")
        if (protocol != 2 && protocol != 3 && protocol != 4)
            return@runOnUiThread call.reject("Обновите Host и интерфейс Secretary перед подключением")
        val active = ActionService.current
        val requestToken = call.getString("token")
        host = HostAddress.get(activity)
        if (!trusted() || MainActivity.resumed !== activity || active == null || !active.unlocked() || requestToken.isNullOrBlank()) {
            return@runOnUiThread call.reject("Разблокируйте устройство и включите «Действия Secretary» в специальных возможностях Android")
        }
        val capture = call.data.opt("screenshot") == true
        if (capture && (protocol != 3 || Build.VERSION.SDK_INT < 34))
            return@runOnUiThread call.reject("Для кадров меню нужен Android 14 и протокол 3")
        val choices = if (capture) {
            val pkg = if (BuildConfig.CONTROL_LAB) "sample.catalog" else SelectedApp.ROSTICS
            val app = SelectedApp.resolve(activity, pkg)
                ?: return@runOnUiThread call.reject("Официальное приложение Rostic’s недоступно")
            listOf(Target(pkg, pkg, if (BuildConfig.CONTROL_LAB) "Тестовый каталог" else "Rostic’s", app))
        } else when (protocol) {
            4 -> emptyList()
            3 -> SelectedApp.choices(activity).map { app ->
                val pkg = app.component.packageName
                Target(pkg, pkg, if (pkg == SelectedApp.ROSTICS) "Rostic’s · $pkg" else pkg, app)
            }
            else -> legacy.filter(::available)
        }
        if (protocol != 4 && choices.isEmpty()) return@runOnUiThread call.reject("Нет доступных приложений")
        if (!active.beginConsent(disconnected)) return@runOnUiThread call.reject("Служба занята")
        service = active
        bridge.removeWebViewListener(navigation)
        bridge.addWebViewListener(navigation)
        activity.getSharedPreferences("host", 0).registerOnSharedPreferenceChangeListener(preferences)
        pending = call
        val checked = BooleanArray(choices.size)
        val builder = AlertDialog.Builder(activity)
        if (capture) {
            checked[0] = true
            builder.setTitle("Показать меню модели Secretary?")
                .setMessage("${choices.single().title} · только публичное меню. На один запрос разрешить открытие и прокрутку списка вперёд? " +
                    "До 10 кадров через Host $host получит модель Secretary. Провайдер может хранить кадры. " +
                    "Перед отправкой каждого кадра проверьте его на телефоне. Не разрешайте кадры с личными данными. СТОП отзывает доступ.")
        } else if (protocol == 4) {
            builder.setTitle("Все приложения")
                .setMessage("Разрешить Host $host управлять телефоном через специальные возможности на один запрос?\n\n" +
                    "Доступ распространяется на все разрешённые приложения, включая те, которые вы установите после подтверждения. " +
                    "Один пакет на запрос. Host сможет открыть приложение, нажимать кнопки навигации, прокручивать экран и вводить текст поиска. " +
                    "Он получит распознанные кнопки и данные каталога. Список приложений не передаётся.\n\n" +
                    "Секреты, платежи, системные приложения и разрешения исключены. " +
                    "Чтобы отозвать доступ раньше, нажмите СТОП поверх приложения.")
        } else {
            builder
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
        }
        dialog = builder
            .setNegativeButton("Отмена") { _, _ -> if (pending === call) revoke() }
            .setOnCancelListener { if (pending === call) revoke() }
            .setPositiveButton(if (protocol == 4) "Разрешить все" else "Разрешить") { _, _ ->
                if (pending !== call) return@setPositiveButton
                val selected = choices.filterIndexed { index, _ -> checked[index] }
                if (!trusted() || MainActivity.resumed !== activity || (protocol != 4 && selected.isEmpty()) ||
                    !selected.all(::available) || !active.showStop()) {
                    revoke()
                    return@setPositiveButton
                }
                dialog = null
                pending = null
                token = requestToken
                allowed = selected
                val result = JSObject().put("token", requestToken).put("protocol", protocol)
                    .put("installed", JSArray(selected.map { it.key }))
                if (capture) {
                    val target = selected.single()
                    frames = MenuFrames(active, requireNotNull(target.app), {
                        service === active && token == requestToken && trusted() && available(target)
                    }, disconnected)
                    result.put("screenshot", true)
                } else if (protocol == 4) {
                    allApps = ControlledApps { pkg -> SelectedApp.resolve(activity, pkg) }
                    result.put("allApps", true)
                }
                call.resolve(result)
            }.show().also {
                it.getButton(AlertDialog.BUTTON_POSITIVE).apply {
                    isEnabled = capture || protocol == 4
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
        val id = call.getString("id")
        val expires = call.getLong("expires")
        val command = ControlCommand(call.getString("action").orEmpty(), call.getString("screen"),
            call.getString("element"), call.getString("text"))
        fun blocked(reason: String = "authorization") = call.resolve(JSObject().put("status", "blocked").put("reason", reason))
        val key = call.getString("target") ?: return@runOnUiThread blocked()
        if (active == null || grant == null || grant != call.getString("token") || !trusted() ||
            id.isNullOrBlank() || id.length > 128 || expires == null || consumed.size >= 4096 ||
            !consumed.add(id)) return@runOnUiThread blocked()
        if (expires <= System.currentTimeMillis()) return@runOnUiThread blocked("expired")

        val apps = allApps
        val target = if (apps == null) {
            allowed.singleOrNull { it.key == key } ?: return@runOnUiThread blocked()
        } else {
            val app = apps.pin(key) ?: return@runOnUiThread blocked()
            Target(key, key, key, app)
        }
        frames?.let {
            it.execute(call, command.action, expires)
            return@runOnUiThread
        }
        if (!command.valid(target.pkg == DEMO, target.app != null)) return@runOnUiThread blocked()
        fun authorized(): Boolean = service === active && token == grant && trusted() && available(target)
        fun canLeave(pkg: String): Boolean = pkg == activity.packageName ||
            (apps?.canLeave(pkg) ?: allowed.any { it.pkg == pkg && available(it) })
        active.execute(activity as MainActivity, target.pkg, command, expires, target.app, ::authorized, ::canLeave) { status, screen, elements, reason ->
            if (status == "verified") apps?.verified(key)
            val result = JSObject().put("status", status)
            if (reason != null) result.put("reason", reason)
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
