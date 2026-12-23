package ru.scrtrbot.app

import android.Manifest.permission.*
import android.annotation.SuppressLint
import android.bluetooth.BluetoothManager
import android.bluetooth.BluetoothProfile
import android.content.Context
import android.net.wifi.WifiManager
import android.os.Build
import android.util.Base64
import org.json.JSONObject
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

data class Binding(val label: String, val digest: String)

@SuppressLint("MissingPermission")
@Suppress("DEPRECATION")
fun Context.connections(secret: String): List<Binding> {
    val result = mutableListOf<Binding>()
    fun add(label: String, address: String?) {
        if (address == null || address == "02:00:00:00:00:00" || address == "00:00:00:00:00:00") return
        val mac = Mac.getInstance("HmacSHA256")
        mac.init(SecretKeySpec(secret.toByteArray(), "HmacSHA256"))
        result += Binding(label, Base64.encodeToString(mac.doFinal(address.toByteArray()), Base64.NO_WRAP))
    }
    try {
        val wifi = applicationContext.getSystemService(WifiManager::class.java)?.connectionInfo
        if (wifi != null && wifi.networkId >= 0) add("Эта точка Wi-Fi дома", wifi.bssid)
    } catch (_: SecurityException) { /* Optional connection hidden by Android. */ }
    if (Build.VERSION.SDK_INT < 31 || allowed(BLUETOOTH_CONNECT)) {
        try {
            getSystemService(BluetoothManager::class.java)?.getConnectedDevices(BluetoothProfile.GATT)?.forEach {
                if (it.bondState == android.bluetooth.BluetoothDevice.BOND_BONDED && it.name != null)
                    add("Стационарное устройство дома · ${it.name}", it.address)
            }
        } catch (_: SecurityException) { /* Permission can change between calls. */ }
    }
    return result
}

fun Context.matchesRadio(center: JSONObject): Boolean {
    val bindings = center.optJSONObject("bindings") ?: return false
    return bindings.length() > 0 && connections(center.getString("secret")).any { bindings.has(it.digest) }
}
