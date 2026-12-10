package com.braid.android.service

import android.app.Notification
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.Network
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import com.braid.android.BraidApplication
import com.braid.android.MainActivity
import com.braid.android.R
import com.braid.android.domain.ConnectionState
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch

/**
 * Optional low-priority foreground service that keeps the Tailscale WebSocket alive in the
 * background and triggers immediate reconnect on Wi-Fi / 5G network transitions.
 */
class GatewayKeepAliveService : Service() {

    private val serviceScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private var statusJob: Job? = null
    private var networkCallback: ConnectivityManager.NetworkCallback? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        BraidNotificationManager(this).ensureChannels()
        registerNetworkMonitor()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            val repo = (application as BraidApplication).repository
            repo.updateKeepAlive(false)
            stopSelf()
            return START_NOT_STICKY
        }

        val repo = (application as BraidApplication).repository
        val initialNotification = buildNotification(repo.connectionState.value, repo.sessionConfig.value?.hostName)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(
                NOTIFICATION_ID,
                initialNotification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC,
            )
        } else {
            startForeground(NOTIFICATION_ID, initialNotification)
        }

        statusJob?.cancel()
        statusJob = serviceScope.launch {
            repo.connectionState.collect { state ->
                val host = repo.sessionConfig.value?.hostName ?: "Braid"
                val updated = buildNotification(state, host)
                runCatching {
                    NotificationManagerCompat.from(this@GatewayKeepAliveService)
                        .notify(NOTIFICATION_ID, updated)
                }
            }
        }
        return START_STICKY
    }

    override fun onDestroy() {
        statusJob?.cancel()
        unregisterNetworkMonitor()
        serviceScope.cancel()
        super.onDestroy()
    }

    private fun buildNotification(state: ConnectionState, hostName: String?): Notification {
        val host = hostName?.ifBlank { "Braid" } ?: "Braid"
        val openIntent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val openPending = PendingIntent.getActivity(
            this,
            0,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        val stopIntent = Intent(this, GatewayKeepAliveService::class.java).apply {
            action = ACTION_STOP
        }
        val stopPending = PendingIntent.getService(
            this,
            1,
            stopIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        val contentText = when (state) {
            is ConnectionState.Connected -> getString(R.string.keepalive_notification_text, state.hostName)
            is ConnectionState.Reconnecting -> getString(R.string.keepalive_notification_reconnecting, host)
            ConnectionState.Mock -> getString(R.string.status_mock)
            else -> getString(R.string.keepalive_notification_reconnecting, host)
        }

        return NotificationCompat.Builder(this, BraidNotificationManager.CHANNEL_KEEP_ALIVE)
            .setSmallIcon(R.drawable.ic_stat_braid)
            .setContentTitle(getString(R.string.keepalive_notification_title))
            .setContentText(contentText)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setContentIntent(openPending)
            .addAction(0, getString(R.string.keepalive_notification_stop), stopPending)
            .build()
    }

    private fun registerNetworkMonitor() {
        val cm = getSystemService(ConnectivityManager::class.java) ?: return
        val callback = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                val repo = (application as? BraidApplication)?.repository ?: return
                repo.onNetworkAvailable()
            }
        }
        runCatching {
            cm.registerDefaultNetworkCallback(callback)
            networkCallback = callback
        }
    }

    private fun unregisterNetworkMonitor() {
        val cm = getSystemService(ConnectivityManager::class.java) ?: return
        networkCallback?.let { runCatching { cm.unregisterNetworkCallback(it) } }
        networkCallback = null
    }

    companion object {
        private const val NOTIFICATION_ID = 7433
        private const val ACTION_STOP = "com.braid.android.action.STOP_KEEP_ALIVE"

        fun start(context: Context) {
            val intent = Intent(context, GatewayKeepAliveService::class.java)
            ContextCompat.startForegroundService(context, intent)
        }

        fun stop(context: Context) {
            context.stopService(Intent(context, GatewayKeepAliveService::class.java))
        }
    }
}
