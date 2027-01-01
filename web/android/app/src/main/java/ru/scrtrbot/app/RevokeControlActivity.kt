package ru.scrtrbot.app

import android.app.Activity
import android.app.AlertDialog
import android.app.KeyguardManager
import android.os.Bundle
import android.os.PowerManager
import android.widget.Toast

// A launcher shortcut runs independently of Capacitor, the Host and Accessibility.
class RevokeControlActivity : Activity() {
    private fun unlocked(): Boolean {
        val lock = getSystemService(KeyguardManager::class.java)
        return !lock.isDeviceLocked && !lock.isKeyguardLocked &&
            getSystemService(PowerManager::class.java).isInteractive
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (!unlocked()) return finish()
        val name = getString(R.string.app_name)
        val dialog = AlertDialog.Builder(this)
            .setTitle("$name · Управление телефоном")
            .setMessage("Остановить управление и удалить доверие на этом телефоне? Для подключения потребуется новое согласие.")
            .setNegativeButton("Отмена", null)
            .setPositiveButton("Остановить и забыть") { _, _ ->
                if (!unlocked()) return@setPositiveButton
                val forgotten = ActionService.current?.stopByOwner() ?: PhoneTrustStore(noBackupFilesDir).forget()
                val message = if (forgotten) "Управление остановлено. Доверие удалено."
                    else "Управление остановлено. Не удалось удалить доверие. Повторите удаление."
                Toast.makeText(this, message, Toast.LENGTH_LONG).show()
            }
            .setOnDismissListener { finish() }
            .show()
        dialog.getButton(AlertDialog.BUTTON_POSITIVE).filterTouchesWhenObscured = true
    }
}
