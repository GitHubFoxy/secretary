package ru.scrtrbot.app

import android.app.role.RoleManager
import android.content.ComponentName
import android.content.Intent
import android.os.Build
import android.provider.Settings
import androidx.activity.result.ActivityResult
import com.getcapacitor.JSObject
import com.getcapacitor.annotation.ActivityCallback
import android.webkit.CookieManager
import android.webkit.WebStorage
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import java.net.URI

@CapacitorPlugin(name = "Host")
class HostPlugin : Plugin() {
    @PluginMethod
    fun connect(call: PluginCall) {
        val address = call.getString("url")?.trim()?.trimEnd('/') ?: ""
        val uri = try { URI(address) } catch (_: Exception) { null }
        if (uri == null || uri.host == null || uri.userInfo != null || uri.query != null || uri.fragment != null ||
            (uri.path != null && uri.path.isNotEmpty()) ||
            !(uri.scheme == "https" || (uri.scheme == "http" && uri.host == "localhost"))) {
            call.reject("Введите HTTPS-адрес Host, например https://host.tailnet.ts.net")
            return
        }
        activity.runOnUiThread {
            activity.stopService(Intent(activity, ReplyService::class.java))
            ReplyService.clearReplies(activity)
            clearGeo(activity)
            HostAddress.set(activity, address)
            HostAddress.setPendingName(activity, call.getString("name")?.trim()?.take(80)?.ifEmpty { null })
            call.resolve()
            activity.recreate()
        }
    }

    @PluginMethod
    fun pendingName(call: PluginCall) {
        call.resolve(JSObject().put("name", HostAddress.pendingName(activity) ?: ""))
    }

    @PluginMethod
    fun clearPendingName(call: PluginCall) {
        HostAddress.setPendingName(activity, null)
        call.resolve()
    }

    @PluginMethod
    fun powerCallState(call: PluginCall) = activity.runOnUiThread {
        val allowed = (activity as? MainActivity)?.powerHost() != null
        val state = JSObject().put("allowed", allowed)
        if (allowed) MainActivity.power.pendingId?.let { state.put("id", it) }
        call.resolve(state)
    }

    @PluginMethod
    fun takePowerCall(call: PluginCall) = activity.runOnUiThread {
        call.resolve(JSObject().put("start", (activity as? MainActivity)?.takePowerCall(call.getString("id")) == true))
    }

    @PluginMethod
    fun requestAssistantRole(call: PluginCall) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            call.resolve(JSObject().put("held", false))
            return
        }
        val roles = activity.getSystemService(RoleManager::class.java)
        if (!roles.isRoleAvailable(RoleManager.ROLE_ASSISTANT)) {
            call.resolve(JSObject().put("held", false))
            return
        }
        val intent = if (roles.isRoleHeld(RoleManager.ROLE_ASSISTANT) && !assistantServiceSelected())
            Intent(Settings.ACTION_MANAGE_DEFAULT_APPS_SETTINGS)
        else roles.createRequestRoleIntent(RoleManager.ROLE_ASSISTANT)
        startActivityForResult(call, intent, "assistantRoleResult")
    }

    @ActivityCallback
    private fun assistantRoleResult(call: PluginCall?, result: ActivityResult) {
        val held = activity.getSystemService(RoleManager::class.java).isRoleHeld(RoleManager.ROLE_ASSISTANT)
        call?.resolve(JSObject().put("held", held && assistantServiceSelected()))
    }

    private fun assistantServiceSelected(): Boolean {
        val selected = Settings.Secure.getString(activity.contentResolver, "voice_interaction_service")
        return ComponentName.unflattenFromString(selected ?: "") == ComponentName(activity, AssistantService::class.java)
    }

    @PluginMethod
    fun reset(call: PluginCall) {
        activity.runOnUiThread {
            activity.stopService(Intent(activity, ReplyService::class.java))
            ReplyService.clearReplies(activity)
            clearGeo(activity)
            HostAddress.set(activity, null)
            HostAddress.setPendingName(activity, null)
            CookieManager.getInstance().removeAllCookies {
                CookieManager.getInstance().flush()
                WebStorage.getInstance().deleteAllData()
                bridge.webView.clearCache(true)
                call.resolve()
                activity.recreate()
            }
        }
    }
}
