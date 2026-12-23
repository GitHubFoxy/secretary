package ru.scrtrbot.app

import android.Manifest.permission.*
import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.widget.*
import org.json.JSONObject

class GeoActivity : Activity() {
    private lateinit var panel: LinearLayout
    private var id: String? = null
    private var rev = 0
    private var action: String? = null
    private var busy = false
    private var displayed = ""
    private var place = "дом"

    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        startGeo(this)
        id = intent.getStringExtra("id")
        rev = intent.getIntExtra("rev", 0)
        action = intent.getStringExtra("action")
        panel = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(48, 120, 48, 120)
        }
        setContentView(ScrollView(this).apply { addView(panel) })
    }

    override fun onResume() {
        super.onResume()
        if (!busy) showRules()
    }

    private fun title(value: String) {
        panel.removeAllViews()
        panel.addView(TextView(this).apply { text = value; textSize = 24f })
    }

    private fun note(value: String) {
        panel.addView(TextView(this).apply {
            text = value
            textSize = 17f
            setPadding(0, 24, 0, 32)
        })
    }

    private fun button(label: String, onClick: () -> Unit) {
        panel.addView(Button(this).apply {
            text = label
            isAllCaps = false
            setOnClickListener { onClick() }
        })
    }

    private fun showRules() {
        geoQueue.execute {
            GeoStore(applicationContext).use { store ->
                val all = store.rules
                val selected = id?.let { all.optJSONObject(it) }
                val center = selected?.let { store.center(it) }
                runOnUiThread {
                    if (isFinishing || isDestroyed) return@runOnUiThread
                    val rule = selected
                    val office = rule?.optString("placeId") == "office"
                    place = if (office) "офис" else "дом"
                    title(when {
                        id == null -> "Геонапоминания"
                        office -> "При возвращении в офис"
                        else -> "При возвращении домой"
                    })
                    if (id == null) {
                        all.keys().forEach { key ->
                            val item = all.getJSONObject(key)
                            if (item.has("text")) button(item.getString("text")) {
                                id = key
                                showRules()
                            }
                        }
                        if (panel.childCount == 1) note("Нет напоминаний")
                    } else if (rule == null || rev != 0 && rev != rule.getInt("rev")) {
                        note("Напоминание изменилось. Открой карточку заново.")
                    } else {
                        rev = rule.getInt("rev")
                        displayed = rule.getString("phase")
                        render(rule, center)
                    }
                }
            }
        }
    }

    private fun edit(change: GeoStore.(JSONObject) -> Unit) {
        if (busy) return
        busy = true
        val expected = displayed
        geoQueue.execute {
            GeoStore(applicationContext).use { store ->
                val rule = store.rules.optJSONObject(id!!) ?: return@use
                if (rule.getInt("rev") != rev || !canEdit(expected, rule.getString("phase"))) return@use
                store.change(rule)
                store.save()
                store.refresh()
            }
            runOnUiThread { finish() }
        }
    }

    private fun render(rule: JSONObject, center: JSONObject?) {
        note(rule.optString("text"))
        val phase = rule.getString("phase")
        if (phase in listOf("posted", "uncertain")) {
            if (shouldNotify(phase, rule.optString("desired"), manual = true)) {
                note("Доставка не подтверждена. Уведомление могло уже прозвучать.")
                if (blocked() == null) {
                    button("Показать уведомление ещё раз") { edit {
                        deliver(it, manual = true)
                    } }
                } else button("Настройки приложения") {
                    startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:$packageName")))
                }
            }
            button("Готово") { edit {
                stop(it, true)
                it.put("phase", "done")
                emit(it, "done")
            } }
            return
        }
        if (phase in finished && phase != "fired") return note("Напоминание закрыто")
        button("Отменить напоминание") { edit {
            stop(it, true)
            it.put("phase", "cancelled").remove("text")
            if (it.optString("placeId") == "office") data.remove(it.placeKey())
            awaitRemoval(it, "cancelled")
        } }
        if (action == "cancel") return
        if (rule.getString("desired") == "draft") return note("Черновик. Дождись назначения телефона.")
        if (phase == "unknown") {
            note("Первый приход можно пропустить, пока телефон не подтвердил выход.")
            button("Я уже вне дома") { edit {
                if (it.optString("phase") == "unknown" && it.has("request")) {
                    it.put("phase", "armed").put("last", android.os.SystemClock.elapsedRealtimeNanos())
                    emit(it, "armed")
                }
            } }
        }
        note("Радиус 150 м. Для работы при закрытом приложении разреши точное местоположение всегда и уведомления. Google Play services получит центр и радиус. Host получит текст и время события. Без связи отзыв доступа дойдёт только при подключении.")
        when (blocked()) {
            "fine" -> permission("Разрешить точное местоположение", ACCESS_COARSE_LOCATION, ACCESS_FINE_LOCATION)
            "notifications" -> if (Build.VERSION.SDK_INT >= 33) permission("Разрешить уведомления", POST_NOTIFICATIONS)
            "background" -> if (Build.VERSION.SDK_INT == 29) permission("Разрешить фон", ACCESS_BACKGROUND_LOCATION)
                else note("В настройках выбери «Разрешения» → «Местоположение» → «Разрешить в любом режиме».")
            "location" -> button("Включить геолокацию") { startActivity(Intent(Settings.ACTION_LOCATION_SOURCE_SETTINGS)) }
            "channel" -> button("Разрешить канал") {
                startActivity(Intent(Settings.ACTION_CHANNEL_NOTIFICATION_SETTINGS)
                    .putExtra(Settings.EXTRA_APP_PACKAGE, packageName).putExtra(Settings.EXTRA_CHANNEL_ID, CHANNEL))
            }
            "gms" -> note("Нужны Google Play services")
            null -> if (center == null) {
                val map = action == "map"
                if (map) note("Карта © OpenStreetMap. При загрузке тайлов поставщик узнает отображаемую область и IP.")
                button(if (map) "Открыть карту" else "Определить текущую точку") {
                    busy = true
                    title("Определяю положение…")
                    measure { fix ->
                        busy = false
                        if (isDestroyed) return@measure
                        if (fix == null || !fix.fresh() || !fix.hasAccuracy() || fix.accuracy !in 0.01f..149.99f) {
                            title("Нет точной позиции")
                            button("Повторить") { showRules() }
                        } else confirm(fix.latitude, fix.longitude, map)
                    }
                }
            } else button("Проверить регистрацию") { edit {} }
        }
        button("Настройки приложения") {
            startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:$packageName")))
        }
    }

    private fun permission(label: String, vararg permissions: String) {
        button(label) { requestPermissions(permissions, 204) }
    }

    private fun confirm(lat: Double, lon: Double, map: Boolean) {
        title("Сохранить эту точку как $place?")
        val center = JSONObject().put("lat", lat).put("lon", lon).put("secret", uuid())
        val view = HomeMap(this, center, map)
        panel.addView(view, LinearLayout.LayoutParams(-1, (240 * resources.displayMetrics.density).toInt()))
        note(if (map) "© OpenStreetMap contributors · Коснись карты для выбора точки. Радиус 150 м." else "Текущая точка · радиус 150 м")
        if (RADIO_PILOT && place == "дом") offerRadio(center)
        button("Сохранить как $place и включить") {
            if (!view.ready) return@button
            edit { rule ->
                if (this.center(rule) == null && rule.getString("phase") !in finished && rule.optLong("place") == 0L) {
                    val version = data.optLong("version") + 1
                    data.put("version", version).put(rule.placeKey(), center.put("version", version))
                }
            }
        }
    }

    private fun offerRadio(center: JSONObject) {
        val bindings = JSONObject()
        center.put("bindings", bindings)
        if (Build.VERSION.SDK_INT >= 31 && !allowed(BLUETOOTH_CONNECT)) {
            note("Необязательно. Если дома есть стационарное Bluetooth-устройство, можно подтвердить подключение к нему.")
            permission("Разрешить доступ к Bluetooth", BLUETOOTH_CONNECT)
        }
        for (binding in connections(center.getString("secret"))) {
            panel.addView(CheckBox(this).apply {
                text = binding.label
                setOnCheckedChangeListener { _, checked ->
                    if (checked) bindings.put(binding.digest, true) else bindings.remove(binding.digest)
                }
            })
        }
    }
}
