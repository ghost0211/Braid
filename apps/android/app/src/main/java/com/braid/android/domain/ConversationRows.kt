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
    for (item in deduplicateQuestionFallbackItems(items)) {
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

private val optionLine = Regex("""^\s*(?:[-*•+]\s*)?\[\d+]\s*(.+)$""")
private val decoration = Regex("""(?i)[(（](recommended|推荐)[)）]|^\s*(?:Q?\d+[.)、]|[-*•])\s*|[*_`]""")
private fun normalize(s: String) = s.replace(decoration, "").trim().lowercase().replace(Regex("\\s+"), " ")

/** Only strip a matching tail. Preserve unrelated numbered examples and subsequent prose. */
fun deduplicateQuestionFallbackItems(items: List<TranscriptItem>): List<TranscriptItem> {
    val cards = items.filterIsInstance<QuestionCard>().groupBy { it.turnId }
    if (cards.isEmpty()) return items
    return items.mapNotNull { item ->
        when (item) {
            is ToolCallItem -> {
                val title = item.title.trim().lowercase()
                val ask = title in listOf("ask_question", "run ask_question", "askuserquestion") ||
                    title.startsWith("askuserquestion:")
                item.takeUnless { ask && cards[item.turnId]?.any { it.itemId == item.itemId } == true }
            }
            is AssistantMessage -> {
                val questions = cards[item.turnId]?.flatMap { it.questions } ?: return@mapNotNull item
                val prompts = questions.map { normalize(it.prompt) }
                val labels = questions.flatMap { it.options }.map { normalize(it.label) }
                val lines = item.text.lines()
                var cut = lines.size
                var matched = false
                while (cut > 0) {
                    val line = lines[cut - 1]
                    val label = optionLine.matchEntire(line)?.groupValues?.get(1)
                    if (label != null && normalize(label) in labels) matched = true
                    else if (line.isNotBlank() && (!matched || normalize(line) !in prompts)) break
                    cut--
                }
                if (!matched) item else lines.take(cut).joinToString("\n").trimEnd()
                    .takeIf { it.isNotBlank() }?.let { item.copy(text = it) }
            }
            else -> item
        }
    }
}

fun inboxCount(approvals: Int, questions: Int) = approvals + questions
