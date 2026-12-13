package com.braid.android.ui.components

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Bedtime
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.braid.android.R
import com.braid.android.data.protocol.DiffStats
import com.braid.android.data.protocol.TaskStatus
import com.braid.android.domain.ConnectionState
import com.braid.android.ui.theme.BraidTheme
import com.braid.android.ui.theme.providerColor

@Composable
fun ConnectionStatusPill(
    state: ConnectionState,
    modifier: Modifier = Modifier,
    onClick: (() -> Unit)? = null,
) {
    val colors = BraidTheme.colors
    val (dotColor, label) = when (state) {
        is ConnectionState.Connected -> colors.statusDone to stringResource(R.string.status_connected)
        ConnectionState.Connecting -> colors.statusRunning to stringResource(R.string.status_connecting)
        is ConnectionState.Reconnecting -> colors.statusApproval to stringResource(R.string.status_reconnecting)
        ConnectionState.Disconnected -> colors.textTertiary to stringResource(R.string.status_offline)
        ConnectionState.Mock -> colors.accent to stringResource(R.string.status_mock)
        is ConnectionState.AuthRevoked -> colors.statusError to stringResource(R.string.status_revoked)
    }

    Row(
        modifier = modifier
            .clip(RoundedCornerShape(999.dp))
            .background(colors.bgSubtle)
            .border(1.dp, colors.border, RoundedCornerShape(999.dp))
            .let { if (onClick != null) it.clickable(onClick = onClick) else it }
            .padding(horizontal = 10.dp, vertical = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Box(
            modifier = Modifier
                .size(7.dp)
                .clip(CircleShape)
                .background(dotColor),
        )
        Text(
            text = label,
            color = colors.textSecondary,
            fontSize = 11.sp,
            fontWeight = FontWeight.Medium,
        )
    }
}

@Composable
fun TaskStatusDot(
    status: TaskStatus,
    modifier: Modifier = Modifier,
    sleeping: Boolean = false,
) {
    val color = taskStatusColor(status)
    if (sleeping) {
        Icon(Icons.Default.Bedtime, stringResource(R.string.task_status_sleeping),
            modifier.size(15.dp), tint = BraidTheme.colors.accent)
        return
    }
    Box(
        modifier = modifier
            .size(8.dp)
            .clip(CircleShape)
            .background(color),
    )
}

@Composable
fun taskStatusColor(status: TaskStatus): Color {
    val colors = BraidTheme.colors
    return when (status) {
        TaskStatus.Running, TaskStatus.Starting -> colors.statusRunning
        TaskStatus.AwaitingApproval -> colors.statusApproval
        TaskStatus.Idle -> colors.statusDone
        TaskStatus.Failed -> colors.statusError
        TaskStatus.Cancelled, TaskStatus.Disconnected -> colors.textTertiary
    }
}

@Composable
fun taskStatusLabel(status: TaskStatus): String = when (status) {
    TaskStatus.Idle -> stringResource(R.string.task_status_idle)
    TaskStatus.Starting -> stringResource(R.string.task_status_starting)
    TaskStatus.Running -> stringResource(R.string.task_status_running)
    TaskStatus.AwaitingApproval -> stringResource(R.string.task_status_awaiting_approval)
    TaskStatus.Failed -> stringResource(R.string.task_status_failed)
    TaskStatus.Cancelled -> stringResource(R.string.task_status_cancelled)
    TaskStatus.Disconnected -> stringResource(R.string.task_status_disconnected)
}

@Composable
fun ProviderChip(
    providerId: String,
    modifier: Modifier = Modifier,
) {
    val colors = BraidTheme.colors
    val tint = colors.providerColor(providerId)
    val shortLabel = providerShortName(providerId)
    Box(
        modifier = modifier
            .clip(RoundedCornerShape(5.dp))
            .background(tint.copy(alpha = 0.14f))
            .border(0.5.dp, tint.copy(alpha = 0.35f), RoundedCornerShape(5.dp))
            .padding(horizontal = 6.dp, vertical = 2.dp),
    ) {
        Text(
            text = shortLabel,
            color = tint,
            fontSize = 11.sp,
            fontWeight = FontWeight.Medium,
            fontFamily = FontFamily.Monospace,
        )
    }
}

@Composable
fun DiffStatsChip(
    stats: DiffStats,
    modifier: Modifier = Modifier,
) {
    if (stats.files <= 0 && stats.additions <= 0 && stats.deletions <= 0) return
    val colors = BraidTheme.colors
    Row(
        modifier = modifier
            .clip(RoundedCornerShape(5.dp))
            .background(colors.bgSubtle)
            .padding(horizontal = 6.dp, vertical = 2.dp),
        horizontalArrangement = Arrangement.spacedBy(4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            text = "+${stats.additions}",
            color = colors.statusDone,
            fontSize = 11.sp,
            fontFamily = FontFamily.Monospace,
            fontWeight = FontWeight.Medium,
        )
        Text(
            text = "-${stats.deletions}",
            color = colors.statusError,
            fontSize = 11.sp,
            fontFamily = FontFamily.Monospace,
            fontWeight = FontWeight.Medium,
        )
    }
}

fun providerShortName(providerId: String): String = when {
    providerId.startsWith("ssh:") -> {
        val parts = providerId.split(':')
        val adapter = parts.lastOrNull().orEmpty()
        "ssh:$adapter"
    }

    providerId.startsWith("acp:") -> providerId.removePrefix("acp:")
    else -> providerId
}

fun formatRelativeTime(timestampMs: Long, nowMs: Long = System.currentTimeMillis()): String {
    if (timestampMs <= 0L) return ""
    val diffSec = ((nowMs - timestampMs) / 1000L).coerceAtLeast(0L)
    return when {
        diffSec < 45 -> "just now"
        diffSec < 3_600 -> "${diffSec / 60}m"
        diffSec < 86_400 -> "${diffSec / 3_600}h"
        else -> "${diffSec / 86_400}d"
    }
}

fun formatDuration(durationMs: Long): String {
    return if (durationMs < 1_000L) {
        "${durationMs}ms"
    } else {
        val secs = durationMs / 1000.0
        String.format("%.1fs", secs)
    }
}

fun formatCompactTokens(tokens: Long): String = when {
    tokens >= 1_000_000 -> String.format("%.1fM", tokens / 1_000_000.0)
    tokens >= 1_000 -> String.format("%.1fk", tokens / 1_000.0)
    else -> tokens.toString()
}
