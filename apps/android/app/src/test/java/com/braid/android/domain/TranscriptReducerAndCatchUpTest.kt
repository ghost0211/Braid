package com.braid.android.domain

import com.braid.android.data.mock.MockGatewayClient
import com.braid.android.data.network.GatewayClient
import com.braid.android.data.network.GatewayStreamSignal
import com.braid.android.data.network.ReconnectBackoff
import com.braid.android.data.protocol.ContentBlock
import com.braid.android.data.protocol.FileChangeKind
import com.braid.android.data.protocol.PermissionKind
import com.braid.android.data.protocol.PermissionOption
import com.braid.android.data.protocol.PlanEntry
import com.braid.android.data.protocol.PlanStatus
import com.braid.android.data.protocol.StopReason
import com.braid.android.data.protocol.TaskEvent
import com.braid.android.data.protocol.TaskEventEnvelope
import com.braid.android.data.protocol.TaskEventsPage
import com.braid.android.data.protocol.TokenUsage
import com.braid.android.data.protocol.ToolKind
import com.braid.android.data.protocol.ToolOutput
import com.braid.android.data.protocol.ToolStatus
import com.braid.android.data.protocol.WsServerFrame
import com.braid.android.data.storage.AppPreferences
import com.braid.android.data.storage.GatewayMode
import com.braid.android.data.storage.GatewaySessionConfig
import com.braid.android.data.storage.GatewayStorage
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class TranscriptReducerAndCatchUpTest {

    @Test
    fun reducer_mergesDeltasToolsApprovalsAndIgnoresUnknownEvents() {
        val envelopes = listOf(
            env(1, TaskEvent.TurnStarted("t1", listOf(ContentBlock.Text("Hello")))),
            env(2, TaskEvent.ReasoningDelta("r1", "Part A ")),
            env(3, TaskEvent.ReasoningDelta("r1", "Part B")),
            env(4, TaskEvent.ReasoningDone("r1", 900L)),
            env(5, TaskEvent.ToolCallStarted("tc1", ToolKind.Execute, "cargo test")),
            env(6, TaskEvent.ToolCallUpdated("tc1", ToolStatus.Completed, output = ToolOutput.Terminal("ok", 0))),
            env(7, TaskEvent.PlanUpdated(listOf(PlanEntry("Step 1", PlanStatus.Completed)))),
            env(
                8,
                TaskEvent.PermissionRequested(
                    requestId = "req-1",
                    itemId = "tc2",
                    title = "Allow git push?",
                    detail = "git push",
                    options = listOf(PermissionOption("allow", "Allow", PermissionKind.AllowOnce)),
                ),
            ),
            env(9, TaskEvent.Unknown("questionRequested")),
            env(10, TaskEvent.MessageDelta("m1", "Hello ")),
            env(11, TaskEvent.MessageDelta("m1", "World!")),
            env(12, TaskEvent.MessageDone("m1")),
            env(13, TaskEvent.PermissionResolved("req-1", "allow", byPolicy = false)),
            env(14, TaskEvent.FileChanged("fc1", "src/a.rs", FileChangeKind.Added, "+fn a() {}")),
            env(15, TaskEvent.ContextUpdated(5000, 100_000, lastUsage = TokenUsage(500, 100))),
            env(16, TaskEvent.TurnCompleted("t1", StopReason.EndTurn, TokenUsage(500, 100), 1200L)),
        )

        val state = TranscriptReducer.reduce(envelopes)
        assertEquals(state, envelopes.fold(TranscriptState(), TranscriptReducer::apply))
        assertEquals(16L, state.lastSeq)
        assertEquals(1, state.activePlan.size)
        assertEquals(0, state.pendingPermissions.size)
        assertEquals(5000L, state.contextUsage?.usedTokens)
        assertEquals(StopReason.EndTurn, state.lastTurnSummary?.stopReason)

        val msg = state.items.filterIsInstance<TranscriptItem.AssistantMessage>().single()
        assertEquals("Hello World!", msg.text)
        assertTrue(msg.done)

        val reasoning = state.items.filterIsInstance<TranscriptItem.ReasoningBlock>().single()
        assertEquals("Part A Part B", reasoning.text)
        assertEquals(900L, reasoning.durationMs)
        assertTrue(reasoning.done)

        val perm = state.items.filterIsInstance<TranscriptItem.PermissionCard>().single()
        assertFalse(perm.isPending)
        assertEquals("allow", perm.resolvedOptionId)
    }

    @Test
    fun reducer_deduplicatesAndOrdersOutOfOrderOverlappingEvents() {
        val outOfOrder = listOf(
            env(3, TaskEvent.MessageDelta("m1", "C")),
            env(1, TaskEvent.MessageDelta("m1", "A")),
            env(2, TaskEvent.MessageDelta("m1", "B")),
            env(2, TaskEvent.MessageDelta("m1", "B")), // Duplicate!
            env(4, TaskEvent.MessageDone("m1")),
        )

        val state = TranscriptReducer.merge(TranscriptState(), outOfOrder)
        assertEquals(4L, state.lastSeq)
        val msg = state.items.filterIsInstance<TranscriptItem.AssistantMessage>().single()
        assertEquals("ABC", msg.text)
        assertTrue(msg.done)
    }

    @Test
    fun repository_afterSeqCatchUpPaginatesAndMergesConcurrentWsFramesWithoutDuplicatesOrLoss() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val repoScope = TestScope(dispatcher)
        val page1Gate = CompletableDeferred<Unit>()
        val wsFlow = MutableSharedFlow<GatewayStreamSignal>(extraBufferCapacity = 32)

        val allHistory = listOf(
            env(1, TaskEvent.MessageDelta("m1", "1-")),
            env(2, TaskEvent.MessageDelta("m1", "2-")),
            env(3, TaskEvent.MessageDelta("m1", "3-")),
            env(4, TaskEvent.MessageDelta("m1", "4-")),
            env(5, TaskEvent.MessageDelta("m1", "5-")),
        )

        val delegate = MockGatewayClient(repoScope, streamStepDelayMs = 1L)
        val fakeClient = object : GatewayClient by delegate {
            override val isMock: Boolean = false
            val requestedAfterSeqs = mutableListOf<Long>()

            override fun eventStream(): Flow<GatewayStreamSignal> = wsFlow
            override fun connectStream() = Unit
            override fun disconnectStream() = Unit

            override suspend fun getTaskEvents(taskId: String, afterSeq: Long, limit: Int): TaskEventsPage {
                requestedAfterSeqs += afterSeq
                if (afterSeq == 0L) {
                    // Pause mid-catchup so concurrent WS frames arrive!
                    page1Gate.await()
                }
                val slice = allHistory.filter { it.seq > afterSeq }
                val page = slice.take(limit)
                val hasMore = slice.size > limit
                return TaskEventsPage(
                    events = page,
                    lastSeq = page.lastOrNull()?.seq ?: afterSeq,
                    hasMore = hasMore,
                )
            }
        }

        val storage = InMemoryGatewayStorage(
            initialPrefs = AppPreferences(mode = GatewayMode.REMOTE),
            initialSession = GatewaySessionConfig("http://100.64.0.1:7433", "Host", "dev-1", "Pixel", "0.2.1", "1"),
            initialToken = "brd_live_secret",
        )

        val repository = GatewayRepository(
            storage = storage,
            scope = repoScope,
            remoteClientFactory = { _, _, _ -> fakeClient },
            catchUpPageSize = 2,
        )
        repository.startIfReady()
        repoScope.advanceUntilIdle()

        // Start paginated catch-up (pageSize = 2 => pages: [1,2], [3,4], [5])
        val catchUpJob = launch { repository.catchUpTaskEvents("task-1") }
        testScheduler.runCurrent()

        // While page 1 is in flight, live WS pushes overlapping seq 4, 5 AND new seq 6, 7!
        wsFlow.emit(GatewayStreamSignal.Frame(WsServerFrame.TaskEvent(env(4, TaskEvent.MessageDelta("m1", "4-")))))
        wsFlow.emit(GatewayStreamSignal.Frame(WsServerFrame.TaskEvent(env(6, TaskEvent.MessageDelta("m1", "6-")))))
        wsFlow.emit(GatewayStreamSignal.Frame(WsServerFrame.TaskEvent(env(7, TaskEvent.MessageDelta("m1", "7")))))
        wsFlow.emit(GatewayStreamSignal.Frame(WsServerFrame.TaskEvent(env(8, TaskEvent.MessageDone("m1")))))
        repoScope.advanceUntilIdle()

        // Release HTTP pagination
        page1Gate.complete(Unit)
        catchUpJob.join()
        repoScope.advanceUntilIdle()

        assertEquals(listOf(0L, 2L, 4L), fakeClient.requestedAfterSeqs)

        val transcript = repository.transcripts.value["task-1"]
        assertNotNull(transcript)
        assertEquals(8L, transcript!!.lastSeq)
        assertEquals(listOf(1L, 2L, 3L, 4L, 5L, 6L, 7L, 8L), transcript.envelopesBySeq.keys.toList())
        val msg = transcript.items.filterIsInstance<TranscriptItem.AssistantMessage>().single()
        assertEquals("1-2-3-4-5-6-7", msg.text)
        assertTrue(msg.done)
    }

    @Test
    fun wsBeforeFirstPageCannotSkipHistory() = runTest {
        val ws = MutableSharedFlow<GatewayStreamSignal>(extraBufferCapacity = 8)
        val client = object : GatewayClient by MockGatewayClient(backgroundScope) {
            override fun eventStream(): Flow<GatewayStreamSignal> = ws
            override fun connectStream() = Unit
            override suspend fun getTaskEvents(taskId: String, afterSeq: Long, limit: Int): TaskEventsPage {
                assertEquals(0L, afterSeq)
                return TaskEventsPage(listOf(env(1, TaskEvent.MessageDelta("m", "prefix"))), 2, false)
            }
        }
        val repo = GatewayRepository(InMemoryGatewayStorage(AppPreferences(mode = GatewayMode.MOCK)),
            backgroundScope, mockClientFactory = { client })
        repo.startIfReady()
        testScheduler.runCurrent()
        ws.emit(GatewayStreamSignal.Frame(WsServerFrame.TaskEvent(env(2, TaskEvent.MessageDone("m")))))
        testScheduler.runCurrent()
        assertEquals(2L, repo.transcripts.value["task-1"]?.lastSeq)
        assertTrue(repo.hydratedTaskIds.value.isEmpty())
        repo.catchUpTaskEvents("task-1")
        assertTrue("task-1" in repo.hydratedTaskIds.value)
        assertTrue((repo.transcripts.value.getValue("task-1").items.single() as TranscriptItem.AssistantMessage).done)
    }

    @Test
    fun terminalEventsCloseIncompleteItemsAndBackfillIsEquivalent() {
        val start = listOf(
            env(1, TaskEvent.MessageDelta("m", "first")),
            env(2, TaskEvent.ReasoningDelta("r", "thinking")),
            env(3, TaskEvent.ToolCallStarted("tool", ToolKind.Read, "read")),
        )
        val previous = TranscriptReducer.reduce(start)
        for (terminal in listOf(
            TaskEvent.Error("fatal", false),
            TaskEvent.TurnCompleted("t1", StopReason.Cancelled, null, 42),
            TaskEvent.TurnCompleted("t1", StopReason.EndTurn, null, 42),
        )) {
            val end = env(4, terminal)
            val actual = TranscriptReducer.apply(previous, end)
            assertEquals(actual, TranscriptReducer.reduce(start + end))
            assertEquals(actual, TranscriptReducer.merge(TranscriptReducer.reduce(listOf(end)), start))
            assertTrue((actual.items[0] as TranscriptItem.AssistantMessage).done)
            assertTrue((actual.items[1] as TranscriptItem.ReasoningBlock).done)
            assertEquals(if (terminal is TaskEvent.TurnCompleted && terminal.stopReason == StopReason.EndTurn)
                ToolStatus.Completed else ToolStatus.Failed, (actual.items[2] as TranscriptItem.ToolCallItem).status)
            assertTrue(actual.unfinished.isEmpty())
        }
        assertFalse((previous.items.first() as TranscriptItem.AssistantMessage).done)
    }

    @Test
    fun globalLastSeqAndConcurrentFetch() = runTest {
        val cursors = mutableListOf<Long>()
        val client = object : GatewayClient by MockGatewayClient(this) {
            override suspend fun getTaskEvents(taskId: String, afterSeq: Long, limit: Int): TaskEventsPage {
                cursors += afterSeq
                kotlinx.coroutines.delay(1)
                val end = minOf(afterSeq + limit, 2350L)
                val page = (afterSeq + 1..end).map {
                    env(it, if (it == 2350L) TaskEvent.TurnCompleted("t1", StopReason.EndTurn, null, 200)
                    else TaskEvent.MessageDelta("m", "x"))
                }
                return TaskEventsPage(page, 2350, end < 2350)
            }
        }
        val repo = GatewayRepository(InMemoryGatewayStorage(), this, remoteClientFactory = { _,_,_ -> client })
        repeat(2) { launch { repo.catchUpTaskEvents("task-1") } }
        testScheduler.runCurrent()
        assertTrue("task-1" in repo.loadingTaskIds.value)
        advanceUntilIdle()
        assertEquals(listOf(0L, 1000L, 2000L), cursors)
        val state = repo.transcripts.value.getValue("task-1")
        assertEquals(2350, state.envelopesBySeq.size)
        assertTrue((state.items.first() as TranscriptItem.AssistantMessage).done)
        assertTrue(state.items.last() is TranscriptItem.TurnFooter)
    }

    @Test
    fun reconnectBackoff_followsExponentialStepsWithJitterAndCap() {
        // randomUnit = 0.5 => jitter factor = 1.0 (exact base step)
        assertEquals(1_000L, ReconnectBackoff.nextDelayMs(1, randomUnit = 0.5))
        assertEquals(2_000L, ReconnectBackoff.nextDelayMs(2, randomUnit = 0.5))
        assertEquals(4_000L, ReconnectBackoff.nextDelayMs(3, randomUnit = 0.5))
        assertEquals(8_000L, ReconnectBackoff.nextDelayMs(4, randomUnit = 0.5))
        assertEquals(15_000L, ReconnectBackoff.nextDelayMs(5, randomUnit = 0.5))
        assertEquals(15_000L, ReconnectBackoff.nextDelayMs(9, randomUnit = 0.5))

        // ±20% jitter bounds on step 5 (15s => 12s..18s, never > 30s)
        assertEquals(12_000L, ReconnectBackoff.nextDelayMs(5, randomUnit = 0.0))
        assertEquals(18_000L, ReconnectBackoff.nextDelayMs(5, randomUnit = 1.0))
        assertTrue(ReconnectBackoff.nextDelayMs(20, randomUnit = 1.0) <= ReconnectBackoff.MAX_DELAY_MS)
    }

    private fun env(seq: Long, event: TaskEvent): TaskEventEnvelope = TaskEventEnvelope(
        taskId = "task-1",
        seq = seq,
        ts = 1_700_000_000_000L + seq * 100L,
        turnId = "t1",
        event = event,
    )
}

internal class InMemoryGatewayStorage(
    initialPrefs: AppPreferences = AppPreferences(),
    initialSession: GatewaySessionConfig? = null,
    initialToken: String? = null,
) : GatewayStorage {
    private var prefs = initialPrefs
    private var session = initialSession
    private var token = initialToken

    override fun saveCredentials(config: GatewaySessionConfig, accessToken: String) {
        session = config
        token = accessToken
    }

    override fun loadSessionConfig(): GatewaySessionConfig? = session
    override fun loadAccessToken(): String? = token

    override fun clearCredentials() {
        session = null
        token = null
    }

    override fun loadPreferences(): AppPreferences = prefs
    override fun savePreferences(preferences: AppPreferences) {
        prefs = preferences
    }
}
