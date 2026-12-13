package com.braid.android.domain

import com.braid.android.data.protocol.ContentBlock
import com.braid.android.data.protocol.FileChangeKind
import com.braid.android.data.protocol.FileLocation
import com.braid.android.data.protocol.ModeInfo
import com.braid.android.data.protocol.ModelInfo
import com.braid.android.data.protocol.NoticeLevel
import com.braid.android.data.protocol.PermissionOption
import com.braid.android.data.protocol.PlanEntry
import com.braid.android.data.protocol.QuestionAnswer
import com.braid.android.data.protocol.QuestionItem
import com.braid.android.data.protocol.QuestionReplyMode
import com.braid.android.data.protocol.StopReason
import com.braid.android.data.protocol.TaskEvent
import com.braid.android.data.protocol.TaskEventEnvelope
import com.braid.android.data.protocol.TokenUsage
import com.braid.android.data.protocol.ToolKind
import com.braid.android.data.protocol.ToolOutput
import com.braid.android.data.protocol.ToolStatus
import kotlinx.collections.immutable.*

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
        val turnId: String? = null,
    ) : TranscriptItem {
        override val stableKey: String = "msg-$firstSeq"
    }

    data class ReasoningBlock(
        val itemId: String,
        override val firstSeq: Long,
        val text: String,
        val done: Boolean,
        val durationMs: Long?,
        override val ts: Long,
        val turnId: String? = null,
    ) : TranscriptItem {
        override val stableKey: String = "reason-$firstSeq"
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
        val turnId: String? = null,
    ) : TranscriptItem {
        override val stableKey: String = "tool-$firstSeq"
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

    data class QuestionCard(
        val requestId: String,
        override val firstSeq: Long,
        val itemId: String?,
        val turnId: String?,
        val title: String?,
        val mode: QuestionReplyMode,
        val questions: List<QuestionItem>,
        val resolvedAnswers: List<QuestionAnswer>? = null,
        val dismissed: Boolean = false,
        override val ts: Long,
    ) : TranscriptItem {
        override val stableKey = "question-$requestId"
        val isPending get() = resolvedAnswers == null && !dismissed
    }

    data class TurnFooter(
        override val firstSeq: Long,
        val turnId: String,
        val stopReason: StopReason,
        val usage: TokenUsage?,
        val durationMs: Long,
        override val ts: Long,
    ) : TranscriptItem {
        override val stableKey = "footer-$firstSeq"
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
    val envelopesBySeq: PersistentMap<Long, TaskEventEnvelope> = persistentMapOf(),
    val questionIndexById: PersistentMap<String, Int> = persistentHashMapOf(),
    val questionByItem: PersistentMap<String, Int> = persistentHashMapOf(),
    val activeTurn: String? = null,
    val unfinished: PersistentSet<Int> = persistentSetOf(),
    val messageIndexById: PersistentMap<Pair<String?, String>, Int> = persistentHashMapOf(),
    val reasoningIndexById: PersistentMap<Pair<String?, String>, Int> = persistentHashMapOf(),
    val toolIndexById: PersistentMap<Pair<String?, String>, Int> = persistentHashMapOf(),
    val permissionIndexById: PersistentMap<String, Int> = persistentHashMapOf(),

    val lastSeq: Long = 0L,
    val items: PersistentList<TranscriptItem> = persistentListOf(),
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
        val fresh = incoming.filter { it.seq !in current.envelopesBySeq }.distinctBy { it.seq }
        if (fresh.isEmpty()) return current
        if (fresh.any { it.seq <= current.lastSeq }) return reduce(current.envelopesBySeq.values + fresh)
        val ordered = if ((1 until fresh.size).all { fresh[it - 1].seq < fresh[it].seq }) fresh else fresh.sortedBy { it.seq }
        return append(current, ordered)
    }

    fun apply(current: TranscriptState, envelope: TaskEventEnvelope) = merge(current, listOf(envelope))

    fun reduce(envelopes: Collection<TaskEventEnvelope>): TranscriptState =
        append(TranscriptState(), envelopes.distinctBy { it.seq }.sortedBy { it.seq })

    private fun append(current: TranscriptState, batch: List<TaskEventEnvelope>): TranscriptState {
        val questionIndexById = current.questionIndexById.builder()
        val questionByItem = current.questionByItem.builder()
        val history = current.envelopesBySeq.builder()
        val items = current.items.builder()
        val unfinished = current.unfinished.builder()
        // Buffer chunks per changed row so replaying one long answer copies its prefix once.
        val chunks = mutableMapOf<Int, StringBuilder>()
        var pendingPerms = current.pendingPermissions
        var activeTurn = current.activeTurn
        val messageIndexById = current.messageIndexById.builder()
        val reasoningIndexById = current.reasoningIndexById.builder()
        val toolIndexById = current.toolIndexById.builder()
        val permissionIndexById = current.permissionIndexById.builder()
        var activePlan = current.activePlan
        var contextUsage = current.contextUsage
        var availableModels = current.availableModels
        var availableModes = current.availableModes
        var currentModel = current.currentModel
        var currentMode = current.currentMode
        var suggestedTitle = current.suggestedTitle
        var lastTurnSummary = current.lastTurnSummary

        fun closeTurn(turn: String?, success: Boolean) {
            for (i in unfinished.toList()) {
                val item = items[i]
                val owner = when (item) {
                    is TranscriptItem.AssistantMessage -> item.turnId
                    is TranscriptItem.ReasoningBlock -> item.turnId
                    is TranscriptItem.ToolCallItem -> item.turnId
                    else -> continue
                }
                if (turn != null && owner != null && turn != owner) continue
                items[i] = when (item) {
                    is TranscriptItem.AssistantMessage -> item.copy(done = true)
                    is TranscriptItem.ReasoningBlock -> item.copy(done = true)
                    is TranscriptItem.ToolCallItem -> item.copy(status = if (success) ToolStatus.Completed else ToolStatus.Failed)
                }
                unfinished.remove(i)
            }
            if (turn == activeTurn || turn == null) activeTurn = null
        }

        for (env in batch) {
            history[env.seq] = env
            val turn = env.turnId ?: activeTurn
            when (val ev = env.event) {
                is TaskEvent.SessionStarted -> {
                    if (ev.models.isNotEmpty()) availableModels = ev.models
                    if (ev.modes.isNotEmpty()) availableModes = ev.modes
                    ev.currentModel?.let { currentModel = it }
                    ev.currentMode?.let { currentMode = it }
                }

                is TaskEvent.TurnStarted -> {
                    activeTurn = ev.turnId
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
                    closeTurn(ev.turnId, ev.stopReason == StopReason.EndTurn)
                    items += TranscriptItem.TurnFooter(env.seq, ev.turnId, ev.stopReason, ev.usage, ev.durationMs, env.ts)
                }
                is TaskEvent.MessageDelta -> {
                    val idx = messageIndexById[turn to ev.itemId]
                    if (idx != null) {
                        val existing = items[idx] as TranscriptItem.AssistantMessage
                        chunks.getOrPut(idx) { StringBuilder(existing.text) }.append(ev.text)
                    } else {
                        unfinished.add(items.size)
                        messageIndexById[turn to ev.itemId] = items.size
                        items += TranscriptItem.AssistantMessage(
                            turnId = turn,
                            itemId = ev.itemId,
                            firstSeq = env.seq,
                            text = ev.text,
                            done = false,
                            ts = env.ts,
                        )
                    }
                }

                is TaskEvent.MessageDone -> {
                    val idx = messageIndexById[turn to ev.itemId]
                    if (idx != null) {
                        val existing = items[idx] as TranscriptItem.AssistantMessage
                        unfinished.remove(idx)
                        items[idx] = existing.copy(done = true)
                    }
                }

                is TaskEvent.ReasoningDelta -> {
                    val idx = reasoningIndexById[turn to ev.itemId]
                    if (idx != null) {
                        val existing = items[idx] as TranscriptItem.ReasoningBlock
                        chunks.getOrPut(idx) { StringBuilder(existing.text) }.append(ev.text)
                    } else {
                        unfinished.add(items.size)
                        reasoningIndexById[turn to ev.itemId] = items.size
                        items += TranscriptItem.ReasoningBlock(
                            turnId = turn,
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
                    val idx = reasoningIndexById[turn to ev.itemId]
                    if (idx != null) {
                        val existing = items[idx] as TranscriptItem.ReasoningBlock
                        unfinished.remove(idx)
                        items[idx] = existing.copy(done = true, durationMs = ev.durationMs ?: existing.durationMs)
                    }
                }

                is TaskEvent.ToolCallStarted -> {
                    val idx = toolIndexById[turn to ev.itemId]
                    unfinished.add(idx ?: items.size)
                    val preview = ev.input?.toString()
                    val newItem = TranscriptItem.ToolCallItem(
                        turnId = turn,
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
                        toolIndexById[turn to ev.itemId] = items.size
                        items += newItem
                    }
                }

                is TaskEvent.ToolCallUpdated -> {
                    val idx = toolIndexById[turn to ev.itemId]
                    if (ev.status == ToolStatus.Pending || ev.status == ToolStatus.InProgress) {
                        unfinished.add(idx ?: items.size)
                    } else if (idx != null) unfinished.remove(idx)
                    if (idx != null) {
                        val existing = items[idx] as TranscriptItem.ToolCallItem
                        items[idx] = existing.copy(
                            status = ev.status,
                            title = ev.title ?: existing.title,
                            output = ev.output ?: existing.output,
                            locations = ev.locations ?: existing.locations,
                        )
                    } else {
                        toolIndexById[turn to ev.itemId] = items.size
                        items += TranscriptItem.ToolCallItem(
                            turnId = turn,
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

                is TaskEvent.QuestionRequested -> {
                    if (ev.requestId in questionIndexById) continue
                    val id = ev.itemId?.takeIf { it.isNotBlank() }
                    val previous = id?.let { questionByItem[it] }
                    val old = previous?.let { items[it] as TranscriptItem.QuestionCard }
                    val replace = old != null && old.isPending && old.mode == QuestionReplyMode.PromptReply &&
                        ev.mode == QuestionReplyMode.BlockingRpc
                    val index = if (replace) checkNotNull(previous) else items.size
                    val card = TranscriptItem.QuestionCard(ev.requestId, env.seq, id, turn, ev.title,
                        ev.mode, ev.questions, ts = env.ts)
                    if (replace) {
                        questionIndexById.remove(checkNotNull(old).requestId)
                        items[index] = card
                    } else items.add(card)
                    questionIndexById[ev.requestId] = index
                    if (id != null) questionByItem[id] = index
                }
                is TaskEvent.QuestionResolved -> {
                    val index = questionIndexById[ev.requestId] ?: continue
                    val card = items[index] as TranscriptItem.QuestionCard
                    if (card.isPending) items[index] = card.copy(resolvedAnswers = ev.answers, dismissed = ev.dismissed)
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
                    pendingPerms = pendingPerms.filterNot { it.requestId == ev.requestId } + card
                    if (idx != null) {
                        items[idx] = card
                    } else {
                        permissionIndexById[ev.requestId] = items.size
                        items += card
                    }
                }

                is TaskEvent.PermissionResolved -> {
                    pendingPerms = pendingPerms.filterNot { it.requestId == ev.requestId }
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
                    if (!ev.recoverable) closeTurn(null, false)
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

        for ((index, text) in chunks) {
            items[index] = when (val item = items[index]) {
                is TranscriptItem.AssistantMessage -> item.copy(text = text.toString())
                is TranscriptItem.ReasoningBlock -> item.copy(text = text.toString())
                else -> error("Unexpected text row")
            }
        }
        return TranscriptState(
            envelopesBySeq = history.build(),
            lastSeq = batch.lastOrNull()?.seq ?: current.lastSeq,
            items = items.build(),
            questionIndexById = questionIndexById.build(),
            questionByItem = questionByItem.build(),
            activeTurn = activeTurn,
            unfinished = unfinished.build(),
            messageIndexById = messageIndexById.build(),
            reasoningIndexById = reasoningIndexById.build(),
            toolIndexById = toolIndexById.build(),
            permissionIndexById = permissionIndexById.build(),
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
