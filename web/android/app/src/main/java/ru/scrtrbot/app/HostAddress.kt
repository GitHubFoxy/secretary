package ru.scrtrbot.app

import android.content.Context

object HostAddress {
    private fun preferences(context: Context) = context.getSharedPreferences("host", Context.MODE_PRIVATE)
    fun get(context: Context): String? = preferences(context).getString("url", null)
    fun set(context: Context, address: String?) {
        if (address == null || address != get(context)) PhoneTrustStore(context.noBackupFilesDir).forget()
        preferences(context).edit().putString("url", address).apply()
    }
    fun pendingName(context: Context): String? = preferences(context).getString("pendingName", null)
    fun setPendingName(context: Context, name: String?) = preferences(context).edit().putString("pendingName", name).apply()
}
