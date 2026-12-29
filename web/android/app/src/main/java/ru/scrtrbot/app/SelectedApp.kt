package ru.scrtrbot.app

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.content.pm.PackageManager
import android.os.Build
import java.security.MessageDigest

internal data class SelectedApp(val component: ComponentName, val uid: Int, val updated: Long, val signer: String) {
    companion object {
        const val ROSTICS = "ru.kfc.kfc_delivery"
        // Production association published by https://rostics.ru/.well-known/assetlinks.json
        private const val CERT = "a90112215015a9b81fb059c3444479bda4c53898dc4d92d4dfd732f74debaa46"
        private val packageName = Regex("[A-Za-z][A-Za-z0-9_]*(\\.[A-Za-z][A-Za-z0-9_]*)+")
        private val sensitive = Regex("bank|wallet|password|authenticat|keychain|pay(ment)?[._]|permission|installer", RegexOption.IGNORE_CASE)

        fun resolve(context: Context, pkg: String): SelectedApp? {
            if (Build.VERSION.SDK_INT < 28 || pkg == context.packageName || pkg == DEMO ||
                pkg.length > 128 || !packageName.matches(pkg) || sensitive.containsMatchIn(pkg)) return null
            val pm = context.packageManager
            return try {
                val info = pm.getPackageInfo(pkg, PackageManager.GET_SIGNING_CERTIFICATES)
                val app = info.applicationInfo ?: return null
                if (!app.enabled || app.flags and (ApplicationInfo.FLAG_SYSTEM or ApplicationInfo.FLAG_UPDATED_SYSTEM_APP or
                        ApplicationInfo.FLAG_SUSPENDED) != 0) return null
                val signer = info.signingInfo?.apkContentsSigners?.singleOrNull() ?: return null
                val hash = MessageDigest.getInstance("SHA-256").digest(signer.toByteArray()).joinToString("") { "%02x".format(it) }
                if (pkg == ROSTICS && hash != CERT) return null
                val intent = pm.getLaunchIntentForPackage(pkg) ?: return null
                val component = intent.component ?: return null
                if (component.packageName != pkg || intent.action != Intent.ACTION_MAIN ||
                    !intent.hasCategory(Intent.CATEGORY_LAUNCHER) || intent.data != null) return null
                SelectedApp(component, app.uid, info.lastUpdateTime, hash)
            } catch (_: PackageManager.NameNotFoundException) { null }
              catch (_: SecurityException) { null }
        }

        fun choices(context: Context): List<SelectedApp> {
            val intent = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
            return context.packageManager.queryIntentActivities(intent, 0)
                .map { it.activityInfo.packageName }.distinct().sorted()
                .mapNotNull { resolve(context, it) }.sortedByDescending { it.component.packageName == ROSTICS }
        }
    }
}
