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
    @Volatile private var turns: TrustTurns? = null
    private val consumed = mutableSetOf<String>()
    private val navigation = object : WebViewListener() {
        override fun onPageStarted(webView: WebView) { disconnected() }
    }
    private val preferences = SharedPreferences.OnSharedPreferenceChangeListener { _, key ->
        if (key == "url" || key == null) disconnected()
    }
    private val store by lazy { PhoneTrustStore(activity.noBackupFilesDir) }
    private val disconnected: () -> Unit = { disconnect(false) }

    private fun disconnect(forget: Boolean): Boolean {
        val old = token
        revoke()
        val forgotten = forget && store.forget()
        if (old != null || forget && !forgotten) {
            val event = JSObject()
            if (old != null) event.put("token", old)
            if (forget && !forgotten) event.put("forgetFailed", true)
            if (forgotten) event.put("forgotten", true)
            notifyListeners("revoked", event)
        }
        return forgotten
    }

    private fun showStatus(active: ActionService, remembered: Boolean, remote: Boolean): Boolean {
        val label = when {
            !remembered -> "Secretary"
            remote -> "Secretary · удалённо"
            else -> "Secretary · доверие"
        }
        return active.showStop(label) { disconnect(true) }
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
        turns = null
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
    fun controlInfo(call: PluginCall) = activity.runOnUiThread {
        call.resolve(JSObject().put("allApps", Build.VERSION.SDK_INT >= 28)
            .put("trusted", Build.VERSION.SDK_INT >= 28)
            .put("turnRevocation", true).put("remembered", store.remembered())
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
        val remember = call.data.opt("remember") == true
        val remote = call.data.opt("remote") == true
        val scope = call.getString("scope").orEmpty()
        if (remember && (capture || protocol == 2 || Build.VERSION.SDK_INT < 28 ||
                !PhoneTrust.digest.matches(scope) || call.data.opt("remote") !is Boolean))
            return@runOnUiThread call.reject("Для доверия нужны Android 9, режим без кадров и авторизация Host")
        val duration = when {
            !remember -> "На один запрос."
            remote -> "До СТОП, включая фон и перезапуск, пока телефон разблокирован. Также по прямым текстовым просьбам с других авторизованных клиентов владельца. Без снимков."
            else -> "До СТОП, включая фон и перезапуск, пока телефон разблокирован. Только просьбы с этого телефона. Без снимков."
        }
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
        if (!begin(active)) return@runOnUiThread call.reject("Служба занята")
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
                .setMessage("Разрешить Host $host управлять телефоном через специальные возможности? $duration\n\n" +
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
                        if (protocol == 3) "$duration Host получит выбранные пакеты, кнопки и данные каталога. " +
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
            .setPositiveButton(if (remember) "Запомнить" else if (protocol == 4) "Разрешить все" else "Разрешить") { _, _ ->
                if (pending !== call) return@setPositiveButton
                val selected = choices.filterIndexed { index, _ -> checked[index] }
                if (!trusted() || MainActivity.resumed !== activity || (protocol != 4 && selected.isEmpty()) ||
                    !selected.all(::available) || !showStatus(active, remember, remote)) {
                    revoke()
                    return@setPositiveButton
                }
                val saved = if (remember) {
                    val grant = PhoneTrust(requireNotNull(host), scope, remote, requireNotNull(protocol),
                        selected.map { requireNotNull(it.app).identity() })
                    val stored = if (store.save(grant)) store.load() else null
                    if (stored != grant) {
                        store.forget()
                        revoke()
                        return@setPositiveButton
                    }
                    stored
                } else null
                dialog = null
                pending = null
                connected(call, active, requestToken, requireNotNull(protocol), selected, saved, capture)
            }.show().also {
                it.listView?.filterTouchesWhenObscured = true
                it.getButton(AlertDialog.BUTTON_POSITIVE).apply {
                    isEnabled = capture || protocol == 4
                    filterTouchesWhenObscured = true
                }
            }
    }

    private fun begin(active: ActionService): Boolean {
        if (!active.beginConsent(disconnected)) return false
        service = active
        bridge.removeWebViewListener(navigation)
        bridge.addWebViewListener(navigation)
        activity.getSharedPreferences("host", 0).registerOnSharedPreferenceChangeListener(preferences)
        return true
    }

    private fun SelectedApp.identity() = TrustedPackage(component.packageName, signer, updated)

    private fun connected(call: PluginCall, active: ActionService, requestToken: String, protocol: Int,
                          selected: List<Target>, grant: PhoneTrust?, capture: Boolean) {
        turns = if (grant != null) TrustTurns(requestToken) else null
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
        if (grant != null) result.put("trusted", true).put("remote", grant.remote).put("scope", grant.scope)
        call.resolve(result)
    }

    @PluginMethod
    fun forget(call: PluginCall) = activity.runOnUiThread {
        if (disconnect(true)) call.resolve() else call.reject("Не удалось удалить доверие")
    }

    @PluginMethod
    fun restore(call: PluginCall) = activity.runOnUiThread {
        fun denied(reason: String, remembered: Boolean = true) = call.resolve(
            JSObject().put("trusted", false).put("remembered", remembered).put("reason", reason))
        val grant = store.load() ?: return@runOnUiThread denied("none", store.remembered())
        val scope = call.getString("scope").orEmpty()
        val requestToken = call.getString("token")
        if (call.data.opt("screenshot") == true || service != null || scan != null || activity.isFinishing || activity.isDestroyed ||
            requestToken.isNullOrBlank() || !PhoneTrust.digest.matches(scope))
            return@runOnUiThread denied("unavailable")
        host = HostAddress.get(activity)
        if (!trusted()) return@runOnUiThread denied("unavailable")
        val active = ActionService.current ?: return@runOnUiThread denied("unavailable")
        if (active.locked()) return@runOnUiThread denied("locked")
        if (!active.unlocked()) return@runOnUiThread denied("unavailable")
        val selected = mutableListOf<Target>()
        if (!grant.matches(requireNotNull(host), scope) { pkg ->
                SelectedApp.resolve(activity, pkg)?.let {
                    selected.add(Target(pkg, pkg, pkg, it))
                    it.identity()
                }
            }) {
            return@runOnUiThread denied("changed", !disconnect(true))
        }
        if (!begin(active)) return@runOnUiThread denied("unavailable")
        if (!showStatus(active, true, grant.remote)) {
            revoke()
            return@runOnUiThread denied("unavailable")
        }
        connected(call, active, requestToken, grant.protocol, selected, grant, false)
    }

    @PluginMethod
    fun revokeTurn(call: PluginCall) {
        val connection = turns
        val revoked = connection?.revoke(call.data.opt("token") as? String, call.data.opt("trustTurn") as? String) == true
        activity.runOnUiThread {
            // A newer turn might already have replaced the revoked one.
            if (revoked && turns === connection && connection.idle()) service?.changeTrustTurn()
            call.resolve(JSObject().put("revoked", revoked))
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

        val trustedTurns = turns
        val turn = call.data.opt("trustTurn") as? String
        fun turnActive() = trustedTurns == null || turns === trustedTurns && trustedTurns.active(turn)
        if (trustedTurns != null) {
            var idle = true
            val accepted = trustedTurns.accept(turn) {
                idle = active.changeTrustTurn()
                if (allApps != null) allApps = ControlledApps { pkg -> SelectedApp.resolve(activity, pkg) }
            }
            if (!accepted || !idle) return@runOnUiThread blocked()
        } else if (call.data.has("trustTurn")) return@runOnUiThread blocked()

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
        fun route(source: String) = openRoute(source, target.pkg, trustedTurns != null, canLeave(source))
        active.execute(activity as MainActivity, target.pkg, command, expires, target.app, ::authorized, ::turnActive, ::route) { status, screen, elements, reason ->
            val result = JSObject().put("status", status)
            if (reason != null) result.put("reason", reason)
            if (screen != null) {
                result.put("screen", screen)
                result.put("elements", JSArray(elements.map {
                    JSObject().put("id", it.id).put("label", it.label).put("actions", JSArray(it.actions))
                }))
            }
            if (!turnActive()) {
                call.resolve(JSObject().put("status", "unverified").put("reason", "authorization"))
                return@execute
            }
            if (status == "verified") apps?.verified(key)
            call.resolve(result)
        }
    }
}
