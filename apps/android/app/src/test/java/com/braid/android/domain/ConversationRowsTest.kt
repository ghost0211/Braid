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
