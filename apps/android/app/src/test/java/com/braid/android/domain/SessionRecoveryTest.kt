package com.braid.android.domain

import com.braid.android.data.protocol.TaskEvent
import com.braid.android.data.protocol.TaskEventEnvelope
import com.braid.android.data.protocol.TaskRecord
import com.braid.android.data.protocol.TaskStatus
import org.junit.Assert.assertEquals
import org.junit.Test

class SessionRecoveryTest {
    private val notice = "会话空闲超过 30 分钟，已自动回收释放资源；发送消息时将自动恢复。"
    private val task = TaskRecord("t", "w", "Demo", "codex", status = TaskStatus.Disconnected, lastEventSeq = 1)
    private val idle = TaskEventEnvelope("t", 1, 1, event = TaskEvent.Notice(message = notice))

    @Test
    fun idleSnapshotAndLatestNoticeResumeWithoutButton() {
        assertEquals(SessionRecovery.AUTO_RESUME, task.copy(lastActivity = notice).sessionRecovery())
        val transcript = TranscriptReducer.reduce(listOf(idle))
        assertEquals(SessionRecovery.AUTO_RESUME, task.sessionRecovery(transcript))
        assertEquals(SessionRecovery.AUTO_RESUME, task.copy(lastActivity = notice.replace("30", "120")).sessionRecovery())
    }

    @Test
    fun interruptedOrUnknownDisconnectKeepsReconnect() {
        val interrupted = "应用重启，上一轮可能未完成"
        assertEquals(SessionRecovery.RECONNECT, task.sessionRecovery())
        assertEquals(SessionRecovery.RECONNECT, task.copy(lastActivity = interrupted).sessionRecovery())
        val cached = TranscriptReducer.reduce(listOf(idle))
        assertEquals(SessionRecovery.RECONNECT, task.copy(lastEventSeq = 2, lastActivity = interrupted).sessionRecovery(cached))
        val latest = TranscriptReducer.apply(cached, idle.copy(seq = 2, event = TaskEvent.Error("lost", false)))
        assertEquals(SessionRecovery.RECONNECT, task.copy(lastActivity = notice).sessionRecovery(latest))
    }

    @Test
    fun previousSleepNeverOverridesOtherStatuses() {
        for (status in TaskStatus.entries.filterNot { it == TaskStatus.Disconnected }) {
            val expected = if (status == TaskStatus.Failed || status == TaskStatus.Cancelled)
                SessionRecovery.RETRY else SessionRecovery.NONE
            assertEquals(expected, task.copy(status = status, lastActivity = notice).sessionRecovery())
        }
    }
}
