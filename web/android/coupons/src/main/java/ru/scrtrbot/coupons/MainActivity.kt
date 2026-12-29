package ru.scrtrbot.coupons

import android.app.Activity
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.os.Bundle
import android.text.Editable
import android.text.InputFilter
import android.text.TextWatcher
import android.view.Gravity
import android.view.View
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.view.inputmethod.EditorInfo
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.window.OnBackInvokedDispatcher
import kotlin.math.roundToInt

private data class Coupon(val id: Int, val addId: Int, val label: String)

private val coupons = listOf(
    Coupon(R.id.coupon_1, R.id.add_1, "Острые крылья 5 шт., картофель фри, сырный соус · 249 ₽"),
    Coupon(R.id.coupon_2, R.id.add_2, "Острые стрипсы 6 шт., картофель фри, сырный соус · 299 ₽"),
    Coupon(R.id.coupon_3, R.id.add_3, "Острые крылья 3 шт., наггетсы 4 шт., сырный соус · 229 ₽"),
    Coupon(R.id.coupon_4, R.id.add_4, "Классический бургер, картофель фри, сырный соус · 199 ₽"),
)

class MainActivity : Activity() {
    private val red = Color.rgb(190, 30, 40)
    private val ink = Color.rgb(42, 30, 26)
    private var quantities = IntArray(coupons.size)
    private var query = ""
    private var inCart = false

    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        if (state != null) {
            quantities = requireNotNull(state.getIntArray("quantities"))
            query = state.getString("query", "")
            inCart = state.getBoolean("cart")
        }
        if (Build.VERSION.SDK_INT >= 33) {
            onBackInvokedDispatcher.registerOnBackInvokedCallback(OnBackInvokedDispatcher.PRIORITY_DEFAULT) {
                goBack()
            }
        }
        render()
    }

    override fun onSaveInstanceState(state: Bundle) {
        super.onSaveInstanceState(state)
        state.putIntArray("quantities", quantities)
        state.putString("query", query)
        state.putBoolean("cart", inCart)
    }

    @Deprecated("Android до API 33")
    override fun onBackPressed() = goBack()

    private fun goBack() {
        if (inCart) {
            inCart = false
            render()
        } else {
            finish()
        }
    }

    private fun render() {
        val root = column().apply {
            id = if (inCart) R.id.cart else R.id.catalog
            importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_YES
            setBackgroundColor(Color.rgb(250, 245, 237))
            isFocusableInTouchMode = true
            setOnApplyWindowInsetsListener { view, bars ->
                view.setPadding(dp(18) + bars.systemWindowInsetLeft, bars.systemWindowInsetTop,
                    dp(18) + bars.systemWindowInsetRight, dp(12) + bars.systemWindowInsetBottom)
                bars
            }
        }
        root.addView(label("ROSTIC’S   /   ДЕМО", 15, red).apply {
            setPadding(0, dp(20), dp(100), dp(22))
        })
        val count = label(cartCount(), 20, ink)
        count.id = R.id.count
        fun updateCount() {
            count.text = cartCount()
            count.contentDescription = quantities.mapIndexed { i, qty -> "№${i + 1}: $qty" }
                .joinToString(", ", "${count.text}. ")
        }
        updateCount()
        val cards = column()
        val list = ScrollView(this).apply {
            id = R.id.list
            addView(cards)
        }
        fun refresh() {
            cards.removeAllViews()
            coupons.forEachIndexed { index, coupon ->
                if (inCart && quantities[index] == 0) return@forEachIndexed
                if (!inCart && !coupon.label.contains(query.trim(), ignoreCase = true)) return@forEachIndexed
                val number = index + 1
                val card = column().apply {
                    if (!inCart) minimumHeight = resources.displayMetrics.heightPixels / coupons.size
                    gravity = Gravity.CENTER_VERTICAL
                    background = rounded(Color.WHITE)
                    setPadding(dp(18), dp(16), dp(18), dp(16))
                }
                val quantity = if (inCart) "   ×   ${quantities[index]}" else ""
                card.addView(label("КУПОН  0$number$quantity", 13, red))
                card.addView(label(coupon.label, 18, ink).apply {
                    id = coupon.id
                    setPadding(0, dp(10), 0, dp(16))
                })
                if (!inCart) {
                    card.addView(button(coupon.addId, "Добавить №$number").apply {
                        setOnClickListener {
                            quantities[index]++
                            updateCount()
                        }
                    })
                }
                cards.addView(card, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply {
                    topMargin = dp(14)
                })
            }
            if (cards.childCount == 0) {
                cards.addView(label(if (inCart) "Корзина пуста" else "Нет совпадений", 18, ink))
            }
            list.scrollTo(0, 0)
        }

        if (!inCart) {
            root.addView(EditText(this).apply {
                id = R.id.search
                hint = "Поиск купонов"
                setSingleLine()
                imeOptions = EditorInfo.IME_ACTION_DONE or EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING
                filters = arrayOf(InputFilter.LengthFilter(40), InputFilter { source, start, end, _, _, _ ->
                    if ((start until end).all { source[it].isLetter() || source[it] == ' ' }) null else ""
                })
                background = rounded(Color.WHITE)
                setPadding(dp(16), dp(12), dp(16), dp(12))
                setTextColor(ink)
                setHintTextColor(Color.DKGRAY)
                setText(query)
                addTextChangedListener(object : TextWatcher {
                    override fun beforeTextChanged(s: CharSequence, start: Int, count: Int, after: Int) {}
                    override fun onTextChanged(s: CharSequence, start: Int, before: Int, count: Int) {
                        query = s.toString()
                        refresh()
                    }
                    override fun afterTextChanged(s: Editable) {}
                })
            })
        }
        refresh()
        root.addView(list, LinearLayout.LayoutParams(MATCH_PARENT, 0, 1f))
        count.setPadding(0, dp(12), 0, dp(10))
        root.addView(count)
        if (inCart) {
            root.addView(button(R.id.checkout, "Оформить заказ").apply {
                isEnabled = false
                isClickable = false
            })
        } else {
            root.addView(button(R.id.show_cart, "Открыть корзину").apply {
                setOnClickListener {
                    inCart = true
                    render()
                }
            })
        }
        setContentView(root)
        root.requestFocus()
        root.requestApplyInsets()
    }

    private fun cartCount() = "Корзина: ${quantities.sum()}"
    private fun dp(value: Int) = (value * resources.displayMetrics.density).roundToInt()
    private fun column() = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
    private fun rounded(color: Int) = GradientDrawable().apply {
        setColor(color)
        cornerRadius = dp(18).toFloat()
    }

    private fun label(value: String, size: Int, color: Int) = TextView(this).apply {
        text = value
        textSize = size.toFloat()
        setTextColor(color)
        typeface = Typeface.DEFAULT_BOLD
    }

    private fun button(resource: Int, value: String) = Button(this).apply {
        id = resource
        text = value
        isAllCaps = false
        textSize = 16f
        setTextColor(Color.WHITE)
        background = rounded(when (resource) {
            R.id.checkout -> Color.DKGRAY
            R.id.show_cart -> ink
            else -> red
        })
    }
}
