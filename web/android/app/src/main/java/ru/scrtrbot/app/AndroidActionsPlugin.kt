package ru.scrtrbot.app

import android.app.AlertDialog
import android.net.Uri
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin

@CapacitorPlugin(name = "AndroidActions")
class AndroidActionsPlugin : Plugin() {
    private val packages = mapOf("telegram" to "org.telegram.messenger", "youtube" to "com.google.android.youtube")
    private var enabled: ActionService? = null

    private var generation = 0L
    private var dialog: AlertDialog? = null
    private var pending: PluginCall? = null
    private var observed: ActionService? = null
    private val disconnected: () -> Unit = {
        val token = this.token
        revoke()
        if (token != null) notifyListeners("revoked", JSObject().put("token", token))
    }
    private var token: String? = null

    private fun revoke() {
        generation++
        observed?.disconnectListeners?.remove(disconnected)
        observed = null
        dialog?.dismiss()
        dialog = null
        pending?.reject("Отменено")
        pending = null
        token = null
        enabled?.onInterrupt()
        enabled = null
    }

    override fun handleOnDestroy() {
        revoke()
        super.handleOnDestroy()
    }

    private fun trusted(): Boolean {
        val page = Uri.parse(bridge.webView.url ?: return false)
        val host = HostAddress.get(activity) ?: return false
        return "${page.scheme}://${page.authority}" == host
    }

    @PluginMethod
    fun enable(call: PluginCall) = activity.runOnUiThread {
        revoke()
        val version = generation
        val service = ActionService.current
        if (!trusted() || MainActivity.resumed !== activity || service == null) {
            call.reject("Включите «Действия Secretary» в специальных возможностях Android")
            return@runOnUiThread
        }
        val requestToken = call.getString("token") ?: return@runOnUiThread call.reject("Обновите интерфейс Secretary")
        token = requestToken
        observed = service
        service.disconnectListeners.add(disconnected)
        pending = call
        dialog = AlertDialog.Builder(activity)
            .setMessage("Разрешить этому Host открывать Telegram и YouTube и выполнять вертикальные жесты до отключения? Android даёт службе доступ к окнам. Secretary проверяет пакет и границы, не читает текст.")
            .setNegativeButton("Отмена") { _, _ -> if (version == generation) revoke() }
            .setOnCancelListener { if (version == generation) revoke() }
            .setPositiveButton("Разрешить") { _, _ ->
                if (version != generation || pending !== call) return@setPositiveButton
                if (!trusted() || MainActivity.resumed !== activity || service !== ActionService.current) {
                    revoke()
                    return@setPositiveButton
                }
                dialog = null
                pending = null
                enabled = service
                val installed = packages.filterValues { activity.packageManager.getLaunchIntentForPackage(it) != null }
                call.resolve(JSObject().put("token", requestToken).put("installed", JSArray(installed.keys.toList())))
            }.show()
    }

    @PluginMethod
    fun disable(call: PluginCall) = activity.runOnUiThread {
        revoke()
        call.resolve()
    }

    @PluginMethod
    fun execute(call: PluginCall) = activity.runOnUiThread {
        val service = enabled
        val pkg = packages[call.getString("target")]
        fun result(status: String) = call.resolve(JSObject().put("status", status))
        if (!trusted() || pkg == null || service == null || token != call.getString("token") || service !== ActionService.current) result("blocked")
        else service.execute(activity as MainActivity, pkg, call.getString("action").orEmpty(), ::result)
    }
}
