package com.braid.android.domain

import com.braid.android.data.protocol.ToolKind
import com.braid.android.data.protocol.ToolStatus
import com.braid.android.domain.TranscriptItem.*

enum class ConversationDensity { COMPACT, BALANCED, DETAILED }

sealed interface ConversationRow {
    val key: String
    data class SingleItem(val item: TranscriptItem) : ConversationRow {
        override val key = item.stableKey
    }
    data class ActivityGroup(val items: List<TranscriptItem>) : ConversationRow {
        override val key = "activity-${items.first().stableKey}"
    }
}

fun isCollapsibleActivityItem(item: TranscriptItem) = when (item) {
    is ReasoningBlock, is ToolCallItem, is FileChangeItem -> true
    is PermissionCard -> !item.isPending
    else -> false
}

fun buildConversationRows(
    items: List<TranscriptItem>,
    density: ConversationDensity = ConversationDensity.COMPACT,
): List<ConversationRow> = buildList {
    var group = mutableListOf<TranscriptItem>()
    fun flush() {
        if (group.isNotEmpty()) add(ConversationRow.ActivityGroup(group))
        group = mutableListOf()
    }
    for (item in items) {
        if (!isCollapsibleActivityItem(item) || density == ConversationDensity.DETAILED) {
            flush()
            add(ConversationRow.SingleItem(item))
        } else {
            if (density == ConversationDensity.BALANCED &&
                (item !is ToolCallItem || item.kind !in listOf(ToolKind.Read, ToolKind.Search) ||
                    (group.lastOrNull() as? ToolCallItem)?.kind != item.kind)
            ) flush()
            group.add(item)
        }
    }
    flush()
}

enum class ActivityKind { THINK, READ, EDIT, SEARCH, COMMAND, APPROVAL, TOOL }

fun activityKind(item: TranscriptItem) = when (item) {
    is ReasoningBlock -> ActivityKind.THINK
    is PermissionCard -> ActivityKind.APPROVAL
    is FileChangeItem -> ActivityKind.EDIT
    is ToolCallItem -> when (item.kind) {
        ToolKind.Read -> ActivityKind.READ
        ToolKind.Search -> ActivityKind.SEARCH
        ToolKind.Execute -> ActivityKind.COMMAND
        ToolKind.Edit, ToolKind.Move, ToolKind.Delete -> ActivityKind.EDIT
        else -> ActivityKind.TOOL
    }
    else -> error("Expected activity")
}

data class ActivitySummary(val runningIndex: Int, val failures: Int, val counts: Map<ActivityKind, Int>)

fun summarizeActivityGroup(items: List<TranscriptItem>) = ActivitySummary(
    items.indexOfLast {
        (it is ReasoningBlock && !it.done) ||
            (it is ToolCallItem && (it.status == ToolStatus.InProgress || it.status == ToolStatus.Pending))
    },
    items.count { it is ToolCallItem && it.status == ToolStatus.Failed },
    items.groupingBy(::activityKind).eachCount(),
)
