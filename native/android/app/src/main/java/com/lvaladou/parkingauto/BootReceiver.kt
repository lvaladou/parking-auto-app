package com.lvaladou.parkingauto

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/**
 * Without this, a phone reboot silently kills the tracking service (like any
 * other app update would — see ParkingBgGeoPlugin) and nothing restarts it
 * until the user happens to reopen the app. There's no way to resume the
 * foreground service alone on boot: it forwards fixes to a JS listener that
 * only exists once MainActivity's WebView has loaded (see
 * ParkingBgGeoPlugin.load()), so this launches the app itself, which starts
 * the service the same way it does on every normal open (see
 * js/app.js:startNativeLocationWatch). Starting an Activity from a
 * BOOT_COMPLETED receiver is one of the long-standing exemptions to
 * Android's background-activity-launch restrictions.
 */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != Intent.ACTION_BOOT_COMPLETED) return
        val launchIntent = Intent(context, MainActivity::class.java)
        launchIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK)
        context.startActivity(launchIntent)
    }
}
