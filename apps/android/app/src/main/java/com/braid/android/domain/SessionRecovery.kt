package com.braid.android.domain

import com.braid.android.data.protocol.NoticeLevel
import com.braid.android.data.protocol.TaskEvent
import com.braid.android.data.protocol.TaskRecord
import com.braid.android.data.protocol.TaskStatus

enum class SessionRecovery { NONE, AUTO_RESUME, RECONNECT, RETRY }

// Gateway v1 uses Disconnected for both idle reclamation and interrupted sessions.
// Match only the server's idle notice, including a configurable timeout.
private val idleNotice = Regex("""会话空闲超过\s*\d+\s*分钟，已自动回收释放资源；发送消息时将自动恢复。""")

fun TaskRecord.sessionRecovery(transcript: TranscriptState? = null): SessionRecovery = when (status) {
    TaskStatus.Failed, TaskStatus.Cancelled -> SessionRecovery.RETRY
    TaskStatus.Disconnected -> {
        // A cached older turn must never hide a more recent unexpected disconnect.
        val latest = transcript?.takeIf { it.lastSeq >= lastEventSeq }?.let { it.envelopesBySeq[it.lastSeq]?.event }
        val message = when (latest) {
            null -> lastActivity
            is TaskEvent.Notice -> latest.message.takeIf { latest.level == NoticeLevel.Info }
            else -> null
        }
        if (message != null && idleNotice.matches(message.trim())) SessionRecovery.AUTO_RESUME
        else SessionRecovery.RECONNECT
    }
    else -> SessionRecovery.NONE
}
