package com.braid.android.ui

import com.braid.android.data.mock.MockGatewayClient
import com.braid.android.data.protocol.ApprovalPolicy
import com.braid.android.data.protocol.ContentBlock
import com.braid.android.data.protocol.Effort
import com.braid.android.data.protocol.TaskRecord
import com.braid.android.data.storage.GatewayMode
import com.braid.android.data.storage.ThemePreference
import com.braid.android.domain.ConnectionState
import com.braid.android.domain.GatewayRepository
import com.braid.android.domain.InMemoryGatewayStorage
import com.braid.android.domain.TranscriptItem
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class BraidViewModelAndMockTest {

    private val testDispatcher = StandardTestDispatcher()

    @Before
    fun setUp() {
        Dispatchers.setMain(testDispatcher)
    }

    @After
    fun tearDown() {
        Dispatchers.resetMain()
    }

    @Test
    fun mockMode_loadsTasksStreamsTurnsApprovesAndCreatesNewTask() = runTest(testDispatcher) {
        val repoScope = TestScope(testDispatcher)
        val storage = InMemoryGatewayStorage()
        val repository = GatewayRepository(
            storage = storage,
            scope = repoScope,
            mockClientFactory = { MockGatewayClient(scope = repoScope, streamStepDelayMs = 10L) },
        )
        val vm = BraidViewModel(repository = repository, defaultDeviceName = "Pixel Test")

        // 1. Enter Mock Demo mode
        var demoReady = false
        vm.launchMockDemo { demoReady = true }
        advanceUntilIdle()
        repoScope.advanceUntilIdle()

        assertTrue(demoReady)
        assertEquals(GatewayMode.MOCK, vm.preferences.value.mode)
        assertEquals(ConnectionState.Mock, vm.connectionState.value)
        assertTrue(vm.tasks.value.size >= 4)
        assertTrue(vm.workspaces.value.isNotEmpty())
        assertTrue(vm.providers.value.isNotEmpty())
        assertEquals(1, vm.pendingApprovals.value.size)

        val question = repository.pendingQuestions.value.single()
        vm.openTask(question.taskId)
        advanceUntilIdle()
        vm.respondQuestion(question.taskId, question.requestId, emptyList(), true)
        advanceUntilIdle()
        assertTrue(repository.pendingQuestions.value.isEmpty())
        val card = vm.transcripts.value.getValue(question.taskId).items.filterIsInstance<TranscriptItem.QuestionCard>().single()
        assertTrue(card.dismissed && !card.isPending)

        // 2. One-tap approval resolution
        val approval = vm.pendingApprovals.value.single()
        vm.openTask(approval.taskId)
        advanceUntilIdle()
        repoScope.advanceUntilIdle()

        vm.respondApproval(approval.taskId, approval.requestId, "allow_once")
        advanceTimeBy(2_000L)
        advanceUntilIdle()
        repoScope.advanceTimeBy(2_000L)
        repoScope.advanceUntilIdle()

        assertTrue(vm.pendingApprovals.value.isEmpty())
        val approvedTranscript = vm.transcripts.value[approval.taskId]
        assertNotNull(approvedTranscript)
        assertTrue(approvedTranscript!!.pendingPermissions.isEmpty())
        assertTrue(
            approvedTranscript.items.filterIsInstance<TranscriptItem.AssistantMessage>()
                .any { it.text.contains("14/14") },
        )

        // 3. Send streaming follow-up prompt on idle task
        val idleTask = vm.tasks.value.first { it.id == "task-demo-idle" }
        vm.openTask(idleTask.id)
        advanceUntilIdle()
        repoScope.advanceUntilIdle()

        var sent = false
        vm.sendPrompt(idleTask.id, listOf(ContentBlock.Text("检查 diff 高亮边界"))) { sent = true }
        advanceTimeBy(2_000L)
        advanceUntilIdle()
        repoScope.advanceTimeBy(2_000L)
        repoScope.advanceUntilIdle()

        assertTrue(sent)
        val idleTranscript = vm.transcripts.value[idleTask.id]!!
        assertTrue(
            idleTranscript.items.filterIsInstance<TranscriptItem.UserTurn>()
                .any { turn ->
                    turn.content.filterIsInstance<ContentBlock.Text>().any { it.text.contains("检查 diff 高亮边界") }
                },
        )
        assertTrue(
            idleTranscript.items.filterIsInstance<TranscriptItem.AssistantMessage>().size >= 2,
        )

        // 4. Create new task and verify it streams
        var createdTask: TaskRecord? = null
        vm.createTask(
            workspaceId = vm.workspaces.value.first().id,
            provider = "agy",
            model = "gemini-4-neon",
            effort = Effort.High,
            approvalPolicy = ApprovalPolicy.AutoEdit,
            useWorktree = true,
            baseBranch = "main",
            promptText = "编写远程网关冒烟用例",
        ) { createdTask = it }
        advanceTimeBy(2_000L)
        advanceUntilIdle()
        repoScope.advanceTimeBy(2_000L)
        repoScope.advanceUntilIdle()

        assertNotNull(createdTask)
        assertTrue(vm.tasks.value.any { it.id == createdTask!!.id })
        assertNotNull(createdTask!!.worktree)

        // 5. Diff loading & Diagnostics & Theme switching
        vm.loadTaskDiff("task-demo-approval")
        advanceUntilIdle()
        repoScope.advanceUntilIdle()
        assertEquals(2, vm.diffState.value.files.size)
        assertNotNull(vm.diffState.value.selectedDiff)

        vm.runConnectionDiagnostics()
        advanceUntilIdle()
        repoScope.advanceUntilIdle()
        assertEquals("Mock-Workstation", vm.diagnosticsState.value.result?.hostName)

        vm.setTheme(ThemePreference.DARK)
        assertEquals(ThemePreference.DARK, vm.preferences.value.theme)

        // 6. Switch to remote without paired credentials triggers pairing redirect
        var neededPairing = false
        vm.switchToRemoteMode { neededPairing = true }
        advanceUntilIdle()
        assertTrue(neededPairing)

        // 7. Unpair resets state cleanly
        var unpaired = false
        vm.unpair { unpaired = true }
        advanceUntilIdle()
        repoScope.advanceUntilIdle()
        assertTrue(unpaired)
        assertFalse(repository.isAuthenticatedOrMock)
    }
}
