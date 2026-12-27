package com.voxa.app

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.util.Log
import androidx.core.content.ContextCompat
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin

@CapacitorPlugin(name = "VoiceCallKeepAlive")
class VoiceCallKeepAlivePlugin : Plugin() {

    /** Called once the microphone is live, and again when the options change. */
    @PluginMethod
    fun start(call: PluginCall) {
        val keepScreenOn = call.getBoolean("keepScreenOn", false) == true
        activity.runOnUiThread {
            (activity as? MainActivity)?.setCall(active = true, keepScreenOn = keepScreenOn)
        }

        // Android refuses a microphone service without the microphone. Notifications
        // are only for show: without that permission the service still runs.
        val hasMicrophone = ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) ==
            PackageManager.PERMISSION_GRANTED
        if (hasMicrophone) {
            try {
                val intent = Intent(context, VoiceCallService::class.java)
                    .putExtra(VoiceCallService.EXTRA_ROOM, call.getString("room"))
                ContextCompat.startForegroundService(context, intent)
            } catch (e: Exception) {
                Log.e("VoiceCallKeepAlive", "Failed to start service", e)
            }
        }
        call.resolve()
    }

    @PluginMethod
    fun stop(call: PluginCall) {
        activity.runOnUiThread {
            (activity as? MainActivity)?.setCall(active = false, keepScreenOn = false)
        }
        context.stopService(Intent(context, VoiceCallService::class.java))
        call.resolve()
    }
}
