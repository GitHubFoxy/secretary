package ru.scrtrbot.app

import android.Manifest.permission.*
import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.widget.*
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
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
            setPadding(dp(20), dp(28), dp(20), dp(32))
        }
        setContentView(ScrollView(this).apply {
            setBackgroundColor(Color.rgb(10,10,10))
            setOnApplyWindowInsetsListener { view, insets ->
                view.setPadding(insets.systemWindowInsetLeft, insets.systemWindowInsetTop,
                    insets.systemWindowInsetRight, insets.systemWindowInsetBottom)
                insets
            }
            addView(panel)
        })
    }

    override fun onResume() {
        super.onResume()
        if (!busy) showRules()
    }

    private fun dp(value: Int) = (value * resources.displayMetrics.density).toInt()

    private fun title(value: String) {
        panel.removeAllViews()
        panel.addView(TextView(this).apply {
            text = value
            textSize = 25f
            setTextColor(Color.WHITE)
            setTypeface(typeface, Typeface.BOLD)
            setPadding(0, 0, 0, dp(12))
            if (Build.VERSION.SDK_INT >= 28) isAccessibilityHeading = true
        })
    }

    private fun note(value: String) {
        panel.addView(TextView(this).apply {
            text = value
            textSize = 16f
            setTextColor(Color.rgb(212,212,212))
            setLineSpacing(dp(3).toFloat(), 1f)
            setPadding(0, dp(6), 0, dp(12))
        })
    }

    private fun button(label: String, primary: Boolean = true, onClick: () -> Unit) {
        panel.addView(Button(this).apply {
            text = label
            isAllCaps = false
            textSize = 16f
            minimumHeight = dp(50)
            setPadding(dp(14), dp(12), dp(14), dp(12))
            setTextColor(if (primary) Color.BLACK else Color.WHITE)
            backgroundTintList = null
            background = android.graphics.drawable.StateListDrawable().apply {
                fun surface(color: Int) = GradientDrawable().apply {
                    cornerRadius = dp(16).toFloat()
                    setColor(color)
                }
                addState(intArrayOf(android.R.attr.state_pressed), surface(Color.GRAY))
                addState(intArrayOf(), surface(if (primary) Color.WHITE else Color.rgb(38,38,38)))
            }
            setOnClickListener { onClick() }
        }, LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = dp(10) })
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
                            if (item.has("text")) button(item.getString("text"), false) {
                                id = key
                                showRules()
                            }
                        }
                        if (panel.childCount == 1) note("Пока нет напоминаний. Напиши в чате, о чём напомнить по возвращении домой.")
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
        val version = rev
        val key = requireNotNull(id)
        geoQueue.execute {
            val applied = GeoStore(applicationContext).use { store ->
                val rule = store.rules.optJSONObject(key) ?: return@use false
                if (rule.getInt("rev") != version || !canEdit(expected, rule.getString("phase"))) return@use false
                store.change(rule)
                store.save()
                store.refresh()
                true
            }
            runOnUiThread {
                if (isFinishing || isDestroyed) return@runOnUiThread
                if (applied) finish() else {
                    busy = false
                    Toast.makeText(this, "Статус изменился. Проверь напоминание и повтори действие.", Toast.LENGTH_LONG).show()
                    showRules()
                }
            }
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
        fun cancelButton() = button("Отменить напоминание", false) { edit {
            stop(it, true)
            it.put("phase", "cancelled").remove("text")
            if (it.optString("placeId") == "office") data.remove(it.placeKey())
            awaitRemoval(it, "cancelled")
        } }
        if (action == "cancel") return cancelButton()
        if (rule.getString("desired") == "draft") {
            note("Черновик. Выбери телефон в чате.")
            return cancelButton()
        }
        if (phase == "wait_exit") note("Сначала выйди за пределы зоны. Напомню, когда вернёшься.")
        if (phase == "armed") note("Жду возвращения. Напомню один раз.")
        if (phase == "unknown") {
            note("Первый приход можно пропустить, пока телефон не подтвердил выход.")
            button(if (place == "офис") "Я уже вне офиса" else "Я уже вне дома") { edit {
                if (it.optString("phase") == "unknown" && it.has("request")) {
                    it.put("phase", "armed").put("last", android.os.SystemClock.elapsedRealtimeNanos())
                    emit(it, "armed")
                }
            } }
        }
        val reason = blocked()
        if (reason == "fine" || reason == "background")
            note("Чтобы заметить возвращение, даже когда приложение закрыто, нужен точный доступ к геопозиции в фоне.")
        if (reason == "notifications") note("Разреши уведомления, чтобы напоминание появилось на экране.")
        when (reason) {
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
            } else button("Проверить регистрацию", false) { edit {} }
        }
        note("Зона — 150 м. Центр и радиус получает Google Play services. На Host уйдут текст и время события, без координат. Без сети отмена с другого устройства может задержаться.")
        button("Настройки приложения", false) {
            startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:$packageName")))
        }
        cancelButton()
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
            if (!view.ready) return@button Toast.makeText(this, "Подожди загрузки карты", Toast.LENGTH_SHORT).show()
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
