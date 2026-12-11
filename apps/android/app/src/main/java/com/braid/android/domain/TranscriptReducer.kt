package com.braid.android.domain

import com.braid.android.data.protocol.ContentBlock
import com.braid.android.data.protocol.FileChangeKind
import com.braid.android.data.protocol.FileLocation
import com.braid.android.data.protocol.ModeInfo
import com.braid.android.data.protocol.ModelInfo
import com.braid.android.data.protocol.NoticeLevel
import com.braid.android.data.protocol.PermissionOption
import com.braid.android.data.protocol.PlanEntry
import com.braid.android.data.protocol.StopReason
import com.braid.android.data.protocol.TaskEvent
import com.braid.android.data.protocol.TaskEventEnvelope
import com.braid.android.data.protocol.TokenUsage
import com.braid.android.data.protocol.ToolKind
import com.braid.android.data.protocol.ToolOutput
import com.braid.android.data.protocol.ToolStatus
import java.util.TreeMap

data class ContextUsageInfo(
    val usedTokens: Long,
    val contextWindow: Long,
    val instructionsTokens: Long? = null,
    val lastUsage: TokenUsage? = null,
)

data class TurnSummary(
    val turnId: String,
    val stopReason: StopReason,
    val usage: TokenUsage?,
    val durationMs: Long,
)

sealed interface TranscriptItem {
    val stableKey: String
    val firstSeq: Long
    val ts: Long

    data class UserTurn(
        override val firstSeq: Long,
        val turnId: String,
        val content: List<ContentBlock>,
        override val ts: Long,
    ) : TranscriptItem {
        override val stableKey: String = "user-$firstSeq-$turnId"
    }

    data class AssistantMessage(
        val itemId: String,
        override val firstSeq: Long,
        val text: String,
        val done: Boolean,
        override val ts: Long,
    ) : TranscriptItem {
        override val stableKey: String = "msg-$itemId"
    }

    data class ReasoningBlock(
        val itemId: String,
        override val firstSeq: Long,
        val text: String,
        val done: Boolean,
        val durationMs: Long?,
        override val ts: Long,
    ) : TranscriptItem {
        override val stableKey: String = "reason-$itemId"
    }

    data class ToolCallItem(
        val itemId: String,
        override val firstSeq: Long,
        val kind: ToolKind,
        val title: String,
        val status: ToolStatus,
        val inputPreview: String?,
        val output: ToolOutput?,
        val locations: List<FileLocation>,
        override val ts: Long,
    ) : TranscriptItem {
        override val stableKey: String = "tool-$itemId"
    }

    data class FileChangeItem(
        val itemId: String,
        override val firstSeq: Long,
        val path: String,
        val change: FileChangeKind,
        val unifiedDiff: String?,
        override val ts: Long,
    ) : TranscriptItem {
        override val stableKey: String = "file-$firstSeq-$itemId"
    }

    data class PermissionCard(
        val requestId: String,
        override val firstSeq: Long,
        val itemId: String?,
        val title: String,
        val detail: String?,
        val options: List<PermissionOption>,
        val resolvedOptionId: String?,
        val byPolicy: Boolean,
        override val ts: Long,
    ) : TranscriptItem {
        override val stableKey: String = "perm-$requestId"
        val isPending: Boolean get() = resolvedOptionId == null
    }

    data class ErrorBanner(
        override val firstSeq: Long,
        val message: String,
        val recoverable: Boolean,
        val raw: String?,
        override val ts: Long,
    ) : TranscriptItem {
        override val stableKey: String = "err-$firstSeq"
    }

    data class NoticeBanner(
        override val firstSeq: Long,
        val level: NoticeLevel,
        val message: String,
        override val ts: Long,
    ) : TranscriptItem {
        override val stableKey: String = "notice-$firstSeq"
    }
}

data class TranscriptState(
    val envelopesBySeq: Map<Long, TaskEventEnvelope> = emptyMap(),
    val lastSeq: Long = 0L,
    val items: List<TranscriptItem> = emptyList(),
    val activePlan: List<PlanEntry> = emptyList(),
    val pendingPermissions: List<TranscriptItem.PermissionCard> = emptyList(),
    val contextUsage: ContextUsageInfo? = null,
    val availableModels: List<ModelInfo> = emptyList(),
    val availableModes: List<ModeInfo> = emptyList(),
    val currentModel: String? = null,
    val currentMode: String? = null,
    val suggestedTitle: String? = null,
    val lastTurnSummary: TurnSummary? = null,
)

/**
 * Deterministic reducer turning raw [TaskEventEnvelope] streams (paginated history + live WS)
 * into deduplicated, strictly `seq`-ascending [TranscriptState].
 */
object TranscriptReducer {

    fun merge(
        current: TranscriptState,
        incoming: Collection<TaskEventEnvelope>,
    ): TranscriptState {
        if (incoming.isEmpty()) return current

        // Fast path: all incoming are strictly increasing after current.lastSeq.
        val sortedMap = TreeMap<Long, TaskEventEnvelope>(current.envelopesBySeq)
        var changed = false
        for (env in incoming) {
            if (!sortedMap.containsKey(env.seq)) {
                sortedMap[env.seq] = env
                changed = true
            }
        }
        if (!changed) return current
        return reduceSorted(sortedMap)
    }

    fun apply(
        current: TranscriptState,
        envelope: TaskEventEnvelope,
    ): TranscriptState = merge(current, listOf(envelope))

    fun reduce(envelopes: Collection<TaskEventEnvelope>): TranscriptState {
        if (envelopes.isEmpty()) return TranscriptState()
        val sortedMap = TreeMap<Long, TaskEventEnvelope>()
        for (env in envelopes) {
            sortedMap.putIfAbsent(env.seq, env)
        }
        return reduceSorted(sortedMap)
    }

    private fun reduceSorted(sortedMap: TreeMap<Long, TaskEventEnvelope>): TranscriptState {
        val items = mutableListOf<TranscriptItem>()
        val messageIndexById = mutableMapOf<String, Int>()
        val reasoningIndexById = mutableMapOf<String, Int>()
        val toolIndexById = mutableMapOf<String, Int>()
        val permissionIndexById = mutableMapOf<String, Int>()

        var activePlan: List<PlanEntry> = emptyList()
        var contextUsage: ContextUsageInfo? = null
        var availableModels: List<ModelInfo> = emptyList()
        var availableModes: List<ModeInfo> = emptyList()
        var currentModel: String? = null
        var currentMode: String? = null
        var suggestedTitle: String? = null
        var lastTurnSummary: TurnSummary? = null

        for (env in sortedMap.values) {
            when (val ev = env.event) {
                is TaskEvent.SessionStarted -> {
                    if (ev.models.isNotEmpty()) availableModels = ev.models
                    if (ev.modes.isNotEmpty()) availableModes = ev.modes
                    ev.currentModel?.let { currentModel = it }
                    ev.currentMode?.let { currentMode = it }
                }

                is TaskEvent.TurnStarted -> {
                    items += TranscriptItem.UserTurn(
                        firstSeq = env.seq,
                        turnId = ev.turnId,
                        content = ev.content,
                        ts = env.ts,
                    )
                }

                is TaskEvent.TurnCompleted -> {
                    lastTurnSummary = TurnSummary(
                        turnId = ev.turnId,
                        stopReason = ev.stopReason,
                        usage = ev.usage,
                        durationMs = ev.durationMs,
                    )
                    // Ensure any still-streaming messages or reasoning blocks are closed on turn end.
                    for (i in items.indices) {
                        when (val item = items[i]) {
                            is TranscriptItem.AssistantMessage -> if (!item.done) {
                                items[i] = item.copy(done = true)
                            }

                            is TranscriptItem.ReasoningBlock -> if (!item.done) {
                                items[i] = item.copy(done = true)
                            }

                            else -> Unit
                        }
                    }
                }

                is TaskEvent.MessageDelta -> {
                    val idx = messageIndexById[ev.itemId]
                    if (idx != null) {
                        val existing = items[idx] as TranscriptItem.AssistantMessage
                        items[idx] = existing.copy(text = existing.text + ev.text)
                    } else {
                        messageIndexById[ev.itemId] = items.size
                        items += TranscriptItem.AssistantMessage(
                            itemId = ev.itemId,
                            firstSeq = env.seq,
                            text = ev.text,
                            done = false,
                            ts = env.ts,
                        )
                    }
                }

                is TaskEvent.MessageDone -> {
                    val idx = messageIndexById[ev.itemId]
                    if (idx != null) {
                        val existing = items[idx] as TranscriptItem.AssistantMessage
                        items[idx] = existing.copy(done = true)
                    }
                }

                is TaskEvent.ReasoningDelta -> {
                    val idx = reasoningIndexById[ev.itemId]
                    if (idx != null) {
                        val existing = items[idx] as TranscriptItem.ReasoningBlock
                        items[idx] = existing.copy(text = existing.text + ev.text)
                    } else {
                        reasoningIndexById[ev.itemId] = items.size
                        items += TranscriptItem.ReasoningBlock(
                            itemId = ev.itemId,
                            firstSeq = env.seq,
                            text = ev.text,
                            done = false,
                            durationMs = null,
                            ts = env.ts,
                        )
                    }
                }

                is TaskEvent.ReasoningDone -> {
                    val idx = reasoningIndexById[ev.itemId]
                    if (idx != null) {
                        val existing = items[idx] as TranscriptItem.ReasoningBlock
                        items[idx] = existing.copy(done = true, durationMs = ev.durationMs ?: existing.durationMs)
                    }
                }

                is TaskEvent.ToolCallStarted -> {
                    val idx = toolIndexById[ev.itemId]
                    val preview = ev.input?.toString()?.take(300)
                    val newItem = TranscriptItem.ToolCallItem(
                        itemId = ev.itemId,
                        firstSeq = env.seq,
                        kind = ev.kind,
                        title = ev.title,
                        status = ToolStatus.InProgress,
                        inputPreview = preview,
                        output = null,
                        locations = ev.locations,
                        ts = env.ts,
                    )
                    if (idx != null) {
                        items[idx] = newItem
                    } else {
                        toolIndexById[ev.itemId] = items.size
                        items += newItem
                    }
                }

                is TaskEvent.ToolCallUpdated -> {
                    val idx = toolIndexById[ev.itemId]
                    if (idx != null) {
                        val existing = items[idx] as TranscriptItem.ToolCallItem
                        items[idx] = existing.copy(
                            status = ev.status,
                            title = ev.title ?: existing.title,
                            output = ev.output ?: existing.output,
                            locations = ev.locations ?: existing.locations,
                        )
                    } else {
                        toolIndexById[ev.itemId] = items.size
                        items += TranscriptItem.ToolCallItem(
                            itemId = ev.itemId,
                            firstSeq = env.seq,
                            kind = ToolKind.Other,
                            title = ev.title ?: ev.itemId,
                            status = ev.status,
                            inputPreview = null,
                            output = ev.output,
                            locations = ev.locations.orEmpty(),
                            ts = env.ts,
                        )
                    }
                }

                is TaskEvent.FileChanged -> {
                    items += TranscriptItem.FileChangeItem(
                        itemId = ev.itemId,
                        firstSeq = env.seq,
                        path = ev.path,
                        change = ev.change,
                        unifiedDiff = ev.unifiedDiff,
                        ts = env.ts,
                    )
                }

                is TaskEvent.PlanUpdated -> {
                    activePlan = ev.entries
                }

                is TaskEvent.PermissionRequested -> {
                    val idx = permissionIndexById[ev.requestId]
                    val card = TranscriptItem.PermissionCard(
                        requestId = ev.requestId,
                        firstSeq = env.seq,
                        itemId = ev.itemId,
                        title = ev.title,
                        detail = ev.detail,
                        options = ev.options,
                        resolvedOptionId = null,
                        byPolicy = false,
                        ts = env.ts,
                    )
                    if (idx != null) {
                        items[idx] = card
                    } else {
                        permissionIndexById[ev.requestId] = items.size
                        items += card
                    }
                }

                is TaskEvent.PermissionResolved -> {
                    val idx = permissionIndexById[ev.requestId]
                    if (idx != null) {
                        val existing = items[idx] as TranscriptItem.PermissionCard
                        items[idx] = existing.copy(
                            resolvedOptionId = ev.optionId,
                            byPolicy = ev.byPolicy,
                        )
                    }
                }

                is TaskEvent.ModelChanged -> currentModel = ev.model
                is TaskEvent.ModeChanged -> currentMode = ev.mode
                is TaskEvent.TitleSuggested -> suggestedTitle = ev.title

                is TaskEvent.ContextUpdated -> {
                    contextUsage = ContextUsageInfo(
                        usedTokens = ev.usedTokens,
                        contextWindow = ev.contextWindow,
                        instructionsTokens = ev.instructionsTokens,
                        lastUsage = ev.lastUsage,
                    )
                }

                is TaskEvent.Error -> {
                    items += TranscriptItem.ErrorBanner(
                        firstSeq = env.seq,
                        message = ev.message,
                        recoverable = ev.recoverable,
                        raw = ev.raw,
                        ts = env.ts,
                    )
                }

                is TaskEvent.Notice -> {
                    items += TranscriptItem.NoticeBanner(
                        firstSeq = env.seq,
                        level = ev.level,
                        message = ev.message,
                        ts = env.ts,
                    )
                }

                is TaskEvent.CommandsAvailable,
                is TaskEvent.UsageUpdated,
                is TaskEvent.Unknown,
                -> {
                    // Metadata or forward-compatible unknown event: safely ignored while preserving lastSeq.
                }
            }
        }

        val pendingPerms = items
            .filterIsInstance<TranscriptItem.PermissionCard>()
            .filter { it.isPending }

        return TranscriptState(
            envelopesBySeq = sortedMap,
            lastSeq = sortedMap.lastKey(),
            items = items,
            activePlan = activePlan,
            pendingPermissions = pendingPerms,
            contextUsage = contextUsage,
            availableModels = availableModels,
            availableModes = availableModes,
            currentModel = currentModel,
            currentMode = currentMode,
            suggestedTitle = suggestedTitle,
            lastTurnSummary = lastTurnSummary,
        )
    }
}
