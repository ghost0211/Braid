package com.braid.android.ui.components

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.ExpandLess
import androidx.compose.material.icons.filled.ExpandMore
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.braid.android.R
import com.braid.android.domain.ActivityKind
import com.braid.android.domain.TranscriptItem
import com.braid.android.domain.TranscriptItem.*
import com.braid.android.domain.activityKind
import com.braid.android.domain.summarizeActivityGroup
import com.braid.android.ui.theme.BraidTheme

private fun label(kind: ActivityKind) = when (kind) {
    ActivityKind.READ -> R.string.step_read
    ActivityKind.THINK -> R.string.step_think
    ActivityKind.EDIT -> R.string.step_edit
    ActivityKind.SEARCH -> R.string.step_search
    ActivityKind.COMMAND -> R.string.step_command
    ActivityKind.APPROVAL -> R.string.step_approval
    ActivityKind.TOOL -> R.string.step_tool
}

@Composable
fun ActivityGroupRow(
    steps: List<TranscriptItem>,
    active: Boolean,
    onFile: (String) -> Unit,
    child: Boolean = false,
    details: @Composable (TranscriptItem) -> Unit,
) {
    var expanded by rememberSaveable { mutableStateOf(false) }
    val summary = summarizeActivityGroup(steps)
    val colors = BraidTheme.colors
    val running = active && summary.runningIndex >= 0
    val current = if (running) steps[summary.runningIndex] else steps.first()
    val title = if (!running && steps.size > 1) {
        var text = stringResource(R.string.step_count, steps.size)
        for ((kind, count) in summary.counts) text += " · ${stringResource(label(kind))} $count"
        text
    } else {
        val kind = stringResource(label(activityKind(current)))
        val target = when (current) {
            is ReasoningBlock -> when {
                running -> stringResource(R.string.step_ellipsis)
                current.durationMs != null -> stringResource(R.string.conversation_thought_for, formatDuration(current.durationMs))
                else -> kind
            }
            is ToolCallItem -> when {
                !running -> "$kind · ${current.title}"
                activityKind(current) == ActivityKind.COMMAND -> stringResource(R.string.step_execute, current.title)
                else -> stringResource(R.string.step_active, "$kind · ${current.title}")
            }
            is FileChangeItem -> "$kind · ${current.path}"
            is PermissionCard -> (if (current.byPolicy) stringResource(R.string.conversation_resolved_by_policy) else kind) + " · " + current.title
            else -> kind
        }
        if (running) stringResource(R.string.step_current, summary.runningIndex + 1, target) else target
    }
    Column {
        Row(
            Modifier.fillMaxWidth().clickable { expanded = !expanded }.padding(vertical = 8.dp),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            if (running) CircularProgressIndicator(Modifier.size(14.dp), strokeWidth = 2.dp)
            else Text(if (summary.failures > 0) "●" else "✓", color = if (summary.failures > 0) colors.statusError else colors.textSecondary)
            Text(title, Modifier.weight(1f), fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis,
                color = if (steps.size == 1 && summary.failures > 0) colors.statusError else colors.textSecondary)
            if (summary.failures > 0) Text(stringResource(R.string.step_failed, summary.failures), color = colors.statusError, fontSize = 12.sp)
            if (current is FileChangeItem && steps.size == 1) {
                Text(stringResource(R.string.conversation_diff), Modifier.clickable { onFile(current.path) }, color = colors.accent)
            }
            Icon(if (expanded) Icons.Default.ExpandLess else Icons.Default.ExpandMore, null, tint = colors.textSecondary)
        }
        if (expanded) Column(Modifier.padding(start = 14.dp)) {
            if (child) details(current)
            else for (step in steps) key(step.stableKey) {
                ActivityGroupRow(listOf(step), active, onFile, child = true, details = details)
            }
        }
    }
}
