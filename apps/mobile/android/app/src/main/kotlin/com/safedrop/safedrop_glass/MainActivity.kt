package com.safedrop.safedrop_glass

import android.content.Intent
import android.net.Uri
import android.net.wifi.WifiManager
import io.flutter.embedding.android.FlutterActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.MethodChannel

class MainActivity : FlutterActivity() {
    private var lock: WifiManager.MulticastLock? = null
    override fun configureFlutterEngine(engine: FlutterEngine) {
        super.configureFlutterEngine(engine)
        MethodChannel(engine.dartExecutor.binaryMessenger, "safedrop/lan")
            .setMethodCallHandler { call, result ->
                try {
                    when (call.method) {
                        "open" -> startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(call.arguments as String)))
                        "listen" -> {
                            releaseLock()
                            val wifi = applicationContext.getSystemService(WIFI_SERVICE) as WifiManager
                            lock = wifi.createMulticastLock("SafeDropGlass").apply { acquire() }
                        }
                        "stop" -> releaseLock()
                        "tone" -> getPreferences(MODE_PRIVATE).edit().putInt("tone", call.arguments as Int).apply()
                        "loadTone" -> return@setMethodCallHandler result.success(getPreferences(MODE_PRIVATE).getInt("tone", 0))
                        "theme" -> getPreferences(MODE_PRIVATE).edit().putBoolean("light",call.arguments as Boolean).apply()
                        "load" -> return@setMethodCallHandler result.success(getPreferences(MODE_PRIVATE).getBoolean("light",false))
                        else -> return@setMethodCallHandler result.notImplemented()
                    }
                    result.success(null)
                } catch (e: RuntimeException) {
                    result.error("platform", e.message, null)
                }
            }
    }
    private fun releaseLock() {
        lock?.let { if (it.isHeld) it.release() }
        lock = null
    }
    override fun onDestroy() {
        releaseLock()
        super.onDestroy()
    }
}
