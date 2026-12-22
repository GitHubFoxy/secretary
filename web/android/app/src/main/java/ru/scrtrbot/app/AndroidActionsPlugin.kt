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

    override fun handleOnDestroy() {
        enabled?.onInterrupt()
        enabled = null
        super.handleOnDestroy()
    }

    private fun trusted(): Boolean {
        val page = Uri.parse(bridge.webView.url ?: return false)
        val host = HostAddress.get(activity) ?: return false
        return "${page.scheme}://${page.authority}" == host
    }

    @PluginMethod
    fun enable(call: PluginCall) = activity.runOnUiThread {
        val service = ActionService.current
        if (!trusted() || MainActivity.resumed !== activity || service == null) {
            call.reject("Включите «Действия Secretary» в специальных возможностях Android")
            return@runOnUiThread
        }
        AlertDialog.Builder(activity)
            .setMessage("Разрешить этому Host открывать Telegram и YouTube и выполнять вертикальные жесты до отключения? Android даёт службе доступ к окнам. Secretary проверяет пакет и границы, не читает текст.")
            .setNegativeButton("Отмена") { _, _ -> call.reject("Отменено") }
            .setOnCancelListener { call.reject("Отменено") }
            .setPositiveButton("Разрешить") { _, _ ->
                enabled = service
                val installed = packages.filterValues { activity.packageManager.getLaunchIntentForPackage(it) != null }
                call.resolve(JSObject().put("installed", JSArray(installed.keys.toList())))
            }.show()
    }

    @PluginMethod
    fun disable(call: PluginCall) = activity.runOnUiThread {
        enabled?.onInterrupt()
        enabled = null
        call.resolve()
    }

    @PluginMethod
    fun execute(call: PluginCall) = activity.runOnUiThread {
        val service = enabled
        val pkg = packages[call.getString("target")]
        fun result(status: String) = call.resolve(JSObject().put("status", status))
        if (!trusted() || pkg == null || service == null || service !== ActionService.current) result("blocked")
        else service.execute(activity as MainActivity, pkg, call.getString("action").orEmpty(), ::result)
    }
}
