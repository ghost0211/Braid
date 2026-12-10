package com.braid.android.service

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import com.braid.android.MainActivity
import com.braid.android.R
import com.braid.android.data.protocol.GatewayNotification

/**
 * Pure Android local notification manager (zero GMS / Firebase dependency).
 *
 * Provides high-priority alerts for agent approvals and standard notifications for task completions.
 */
class BraidNotificationManager(
    private val context: Context,
) {
    fun ensureChannels() {
        val manager = context.getSystemService(NotificationManager::class.java) ?: return

        val approvalChannel = NotificationChannel(
            CHANNEL_APPROVALS,
            context.getString(R.string.channel_approvals_name),
            NotificationManager.IMPORTANCE_HIGH,
        ).apply {
            description = context.getString(R.string.channel_approvals_desc)
            enableVibration(true)
        }

        val tasksChannel = NotificationChannel(
            CHANNEL_TASKS,
            context.getString(R.string.channel_tasks_name),
            NotificationManager.IMPORTANCE_DEFAULT,
        ).apply {
            description = context.getString(R.string.channel_tasks_desc)
        }

        val keepAliveChannel = NotificationChannel(
            CHANNEL_KEEP_ALIVE,
            context.getString(R.string.channel_keepalive_name),
            NotificationManager.IMPORTANCE_LOW,
        ).apply {
            description = context.getString(R.string.channel_keepalive_desc)
            setShowBadge(false)
        }

        manager.createNotificationChannel(approvalChannel)
        manager.createNotificationChannel(tasksChannel)
        manager.createNotificationChannel(keepAliveChannel)
    }

    fun showGatewayNotification(notification: GatewayNotification) {
        if (!canPostNotifications()) return
        ensureChannels()

        val isApproval = notification.kind.equals("approval", ignoreCase = true)
        val channelId = if (isApproval) CHANNEL_APPROVALS else CHANNEL_TASKS
        val title = if (isApproval) {
            context.getString(R.string.approvals_title)
        } else {
            context.getString(R.string.tasks_title)
        }

        val openIntent = Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            putExtra(EXTRA_TASK_ID, notification.taskId)
            putExtra(EXTRA_OPEN_APPROVALS, isApproval)
        }
        val pendingIntent = PendingIntent.getActivity(
            context,
            notification.taskId.hashCode(),
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        val built = NotificationCompat.Builder(context, channelId)
            .setSmallIcon(R.drawable.ic_stat_braid)
            .setContentTitle(title)
            .setContentText(notification.message)
            .setStyle(NotificationCompat.BigTextStyle().bigText(notification.message))
            .setPriority(if (isApproval) NotificationCompat.PRIORITY_HIGH else NotificationCompat.PRIORITY_DEFAULT)
            .setAutoCancel(true)
            .setContentIntent(pendingIntent)
            .build()

        runCatching {
            NotificationManagerCompat.from(context).notify(
                (notification.kind + ":" + notification.taskId).hashCode(),
                built,
            )
        }
    }

    private fun canPostNotifications(): Boolean {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            return ContextCompat.checkSelfPermission(
                context,
                Manifest.permission.POST_NOTIFICATIONS,
            ) == PackageManager.PERMISSION_GRANTED
        }
        return true
    }

    companion object {
        const val CHANNEL_APPROVALS = "braid_approvals"
        const val CHANNEL_TASKS = "braid_task_updates"
        const val CHANNEL_KEEP_ALIVE = "braid_keep_alive"

        const val EXTRA_TASK_ID = "braid_extra_task_id"
        const val EXTRA_OPEN_APPROVALS = "braid_extra_open_approvals"
    }
}
