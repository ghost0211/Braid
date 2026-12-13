package com.braid.android.domain

import com.braid.android.data.protocol.*
import com.braid.android.domain.TranscriptItem.*
import org.junit.Assert.*
import org.junit.Test

class ConversationRowsTest {
    private val tool = ToolCallItem("id", 2, ToolKind.Read, "read", ToolStatus.Failed, null, null, emptyList(), 1)
    private val steps = listOf(
        ReasoningBlock("r", 1, "...", false, null, 1),
        tool,
        FileChangeItem("f", 3, "file", FileChangeKind.Added, null, 1),
        PermissionCard("p", 4, null, "allow", null, emptyList(), "ok", true, 1),
    )

    @Test
    fun wireReplacementAndFallback() {
        val wire = """{"type":"questionRequested","mode":"promptReply","requestId":"q","itemId":"id","questions":[{"id":"a","prompt":"Pick","options":[{"id":"yes","label":"Yes"}]}]}"""
        val first = BraidJson.decodeFromString(TaskEventSerializer, wire) as TaskEvent.QuestionRequested
        val second = first.copy(requestId = "rpc", mode = QuestionReplyMode.BlockingRpc)
        val resolved = TaskEvent.QuestionResolved("rpc", listOf(QuestionAnswer("a", listOf("yes"))))
        val events = listOf(first, second, resolved, TaskEvent.QuestionResolved("rpc", emptyList(), true))
            .mapIndexed { i, event ->
                val encoded = BraidJson.encodeToString(TaskEventSerializer, event)
                assertEquals(event, BraidJson.decodeFromString(TaskEventSerializer, encoded))
                TaskEventEnvelope("t", i + 1L, 1, "turn", event)
            }
        val state = events.fold(TranscriptState(), TranscriptReducer::apply)
        assertEquals(TranscriptReducer.reduce(events), state)
        val card = state.items.single() as QuestionCard
        assertFalse(card.isPending)
        assertFalse(card.dismissed)
        assertEquals(resolved.answers, card.resolvedAnswers)
        val message = AssistantMessage("m", 5, "Intro\nPick\n- [1] Yes (Recommended)", true, 1, "turn")
        val rows = buildConversationRows(listOf(tool.copy(turnId = "turn", title = "ask_question"), card, message))
        assertEquals(listOf(ConversationRow.SingleItem(card), ConversationRow.SingleItem(message.copy(text = "Intro"))), rows)
        assertEquals(3, inboxCount(1, 2))
    }

    @Test
    fun densityAndSummary() {
        val pending = (steps.last() as PermissionCard).copy(resolvedOptionId = null)
        val rows = buildConversationRows(steps + pending)
        assertEquals(steps, (rows.first() as ConversationRow.ActivityGroup).items)
        assertEquals(ConversationRow.SingleItem(pending), rows.last())
        assertEquals(4, buildConversationRows(steps, ConversationDensity.BALANCED).size)
        assertEquals(1, buildConversationRows(listOf(tool, tool.copy(itemId = "2")), ConversationDensity.BALANCED).size)
        assertTrue(buildConversationRows(steps, ConversationDensity.DETAILED).all { it is ConversationRow.SingleItem })
        val summary = summarizeActivityGroup(steps)
        assertEquals(0, summary.runningIndex)
        assertEquals(1, summary.failures)
    }
}
