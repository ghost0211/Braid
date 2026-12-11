package com.braid.android.data.protocol

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ProtocolSerializationTest {

    @Test
    fun contentBlock_externalTagRoundTrip() {
        val blocks: List<ContentBlock> = listOf(
            ContentBlock.Text("你好 Braid"),
            ContentBlock.Image(mimeType = "image/png", dataBase64 = "iVBORw0KGgo="),
            ContentBlock.FileRef(path = "src/App.tsx", range = LineRange(10, 25)),
            ContentBlock.FileRef(path = "README.md", range = null),
        )

        val encodedText = BraidJson.encodeToString(ContentBlockSerializer, blocks[0])
        assertEquals("""{"text":{"text":"你好 Braid"}}""", encodedText)
        assertEquals(blocks[0], BraidJson.decodeFromString(ContentBlockSerializer, encodedText))

        val encodedImg = BraidJson.encodeToString(ContentBlockSerializer, blocks[1])
        val imgObj = BraidJson.parseToJsonElement(encodedImg).jsonObject
        assertEquals("image/png", imgObj["image"]!!.jsonObject["mimeType"]!!.jsonPrimitive.content)
        assertEquals("iVBORw0KGgo=", imgObj["image"]!!.jsonObject["dataBase64"]!!.jsonPrimitive.content)
        assertEquals(blocks[1], BraidJson.decodeFromString(ContentBlockSerializer, encodedImg))

        val encodedRef = BraidJson.encodeToString(ContentBlockSerializer, blocks[2])
        val refObj = BraidJson.parseToJsonElement(encodedRef).jsonObject["fileRef"]!!.jsonObject
        assertEquals("src/App.tsx", refObj["path"]!!.jsonPrimitive.content)
        assertEquals(JsonArray(listOf(JsonPrimitive(10), JsonPrimitive(25))), refObj["range"]!!.jsonArray)
        assertEquals(blocks[2], BraidJson.decodeFromString(ContentBlockSerializer, encodedRef))

        val encodedRefNull = BraidJson.encodeToString(ContentBlockSerializer, blocks[3])
        assertEquals(blocks[3], BraidJson.decodeFromString(ContentBlockSerializer, encodedRefNull))
    }

    @Test
    fun toolOutput_externalTagRoundTrip() {
        val textOut = ToolOutput.Text("ok")
        val termOut = ToolOutput.Terminal(output = "passed", exitCode = 0)
        val termNoExit = ToolOutput.Terminal(output = "running", exitCode = null)
        val diffOut = ToolOutput.Diff(path = "src/main.rs", unifiedDiff = "+hello")

        assertEquals(
            """{"text":{"text":"ok"}}""",
            BraidJson.encodeToString(ToolOutputSerializer, textOut),
        )
        assertEquals(
            textOut,
            BraidJson.decodeFromString(ToolOutputSerializer, """{"text":{"text":"ok"}}"""),
        )

        val termWire = BraidJson.encodeToString(ToolOutputSerializer, termOut)
        assertEquals("""{"terminal":{"output":"passed","exitCode":0}}""", termWire)
        assertEquals(termOut, BraidJson.decodeFromString(ToolOutputSerializer, termWire))

        val termNullWire = BraidJson.encodeToString(ToolOutputSerializer, termNoExit)
        assertEquals(termNoExit, BraidJson.decodeFromString(ToolOutputSerializer, termNullWire))

        val diffWire = BraidJson.encodeToString(ToolOutputSerializer, diffOut)
        assertEquals("""{"diff":{"path":"src/main.rs","unifiedDiff":"+hello"}}""", diffWire)
        assertEquals(diffOut, BraidJson.decodeFromString(ToolOutputSerializer, diffWire))
    }

    @Test
    fun fileChangeKind_externalTagRoundTrip() {
        assertEquals("\"added\"", BraidJson.encodeToString(FileChangeKindSerializer, FileChangeKind.Added))
        assertEquals("\"modified\"", BraidJson.encodeToString(FileChangeKindSerializer, FileChangeKind.Modified))
        assertEquals("\"deleted\"", BraidJson.encodeToString(FileChangeKindSerializer, FileChangeKind.Deleted))
        assertEquals(
            """{"renamed":{"from":"old.rs"}}""",
            BraidJson.encodeToString(FileChangeKindSerializer, FileChangeKind.Renamed("old.rs")),
        )

        assertEquals(FileChangeKind.Added, BraidJson.decodeFromString(FileChangeKindSerializer, "\"added\""))
        assertEquals(FileChangeKind.Modified, BraidJson.decodeFromString(FileChangeKindSerializer, "\"modified\""))
        assertEquals(FileChangeKind.Deleted, BraidJson.decodeFromString(FileChangeKindSerializer, "\"deleted\""))
        assertEquals(
            FileChangeKind.Renamed("old.rs"),
            BraidJson.decodeFromString(FileChangeKindSerializer, """{"renamed":{"from":"old.rs"}}"""),
        )
    }

    @Test
    fun taskEvent_all21KnownVariantsRoundTripWithInternalTypeTag() {
        val allEvents: List<Pair<String, TaskEvent>> = listOf(
            "sessionStarted" to TaskEvent.SessionStarted(
                providerSessionId = "ps-1",
                models = listOf(ModelInfo("m1", "Model 1", listOf(Effort.Low, Effort.XHigh), true)),
                modes = listOf(ModeInfo("code", "Code", "Default mode")),
                currentModel = "m1",
                currentMode = "code",
            ),
            "turnStarted" to TaskEvent.TurnStarted(
                turnId = "t-1",
                content = listOf(ContentBlock.Text("hello")),
            ),
            "turnCompleted" to TaskEvent.TurnCompleted(
                turnId = "t-1",
                stopReason = StopReason.EndTurn,
                usage = TokenUsage(input = 1200, output = 300, cached = 800, reasoning = null),
                durationMs = 3400L,
            ),
            "messageDelta" to TaskEvent.MessageDelta(itemId = "m-1", text = "hi"),
            "messageDone" to TaskEvent.MessageDone(itemId = "m-1"),
            "reasoningDelta" to TaskEvent.ReasoningDelta(itemId = "r-1", text = "thinking"),
            "reasoningDone" to TaskEvent.ReasoningDone(itemId = "r-1", durationMs = 1200L),
            "toolCallStarted" to TaskEvent.ToolCallStarted(
                itemId = "tc-1",
                kind = ToolKind.Execute,
                title = "cargo test",
                input = buildJsonObject { put("cmd", "cargo test") },
                locations = listOf(FileLocation("src/lib.rs", 42)),
            ),
            "toolCallUpdated" to TaskEvent.ToolCallUpdated(
                itemId = "tc-1",
                status = ToolStatus.Completed,
                title = null,
                output = ToolOutput.Terminal("ok", 0),
                locations = null,
            ),
            "fileChanged" to TaskEvent.FileChanged(
                itemId = "fc-1",
                path = "src/main.rs",
                change = FileChangeKind.Modified,
                unifiedDiff = "@@ -1 +1 @@",
            ),
            "planUpdated" to TaskEvent.PlanUpdated(
                entries = listOf(PlanEntry("Step 1", PlanStatus.InProgress, null)),
            ),
            "permissionRequested" to TaskEvent.PermissionRequested(
                requestId = "req-1",
                itemId = "tc-1",
                title = "Run command",
                detail = "cargo test",
                options = listOf(PermissionOption("allow", "允许一次", PermissionKind.AllowOnce)),
            ),
            "permissionResolved" to TaskEvent.PermissionResolved(
                requestId = "req-1",
                optionId = "allow",
                byPolicy = false,
            ),
            "modelChanged" to TaskEvent.ModelChanged(model = "gpt-5.3-codex"),
            "modeChanged" to TaskEvent.ModeChanged(mode = "plan"),
            "commandsAvailable" to TaskEvent.CommandsAvailable(
                commands = listOf(SlashCommand("review", "Review code", "<path>")),
            ),
            "titleSuggested" to TaskEvent.TitleSuggested(title = "Fix WS reconnect"),
            "usageUpdated" to TaskEvent.UsageUpdated(
                usage = ProviderUsage(
                    items = listOf(UsageItem("Daily", 42.5f, 1796905000000L, "ok")),
                    fetchedAt = 1796905000000L,
                ),
            ),
            "contextUpdated" to TaskEvent.ContextUpdated(
                usedTokens = 12000L,
                contextWindow = 512000L,
                instructionsTokens = 1500L,
                lastUsage = TokenUsage(1200, 300, 800, 100),
            ),
            "error" to TaskEvent.Error(message = "boom", recoverable = true, raw = "stack"),
            "notice" to TaskEvent.Notice(level = NoticeLevel.Warning, message = "reconnecting"),
        )

        assertEquals(21, allEvents.size)
        for ((expectedType, event) in allEvents) {
            val encoded = BraidJson.encodeToString(TaskEventSerializer, event)
            val jsonObj = BraidJson.parseToJsonElement(encoded).jsonObject
            assertEquals("Wrong internal tag for $expectedType", expectedType, jsonObj["type"]!!.jsonPrimitive.content)
            val decoded = BraidJson.decodeFromString(TaskEventSerializer, encoded)
            assertEquals("Round-trip mismatch for $expectedType", event, decoded)
        }
    }

    @Test
    fun taskEvent_unknownTypeDecodesSafelyWithoutCrashing() {
        val questionRequestedWire = """
            {
              "taskId": "01JABC",
              "seq": 99,
              "ts": 1796905000123,
              "turnId": "t-1",
              "event": {
                "type": "questionRequested",
                "requestId": "q-1",
                "questions": [{"id": "a", "prompt": "Choose mode"}]
              }
            }
        """.trimIndent()

        val envelope = BraidJson.decodeFromString(TaskEventEnvelope.serializer(), questionRequestedWire)
        assertEquals("01JABC", envelope.taskId)
        assertEquals(99L, envelope.seq)
        assertTrue(envelope.event is TaskEvent.Unknown)
        val unknown = envelope.event as TaskEvent.Unknown
        assertEquals("questionRequested", unknown.rawType)
        assertNotNull(unknown.rawPayload)
    }

    @Test
    fun wsServerFrames_decodeKnownAndUnknownSafely() {
        val helloJson = """{"type":"hello","serverVersion":"0.2.1","protocolVersion":"1","hostName":"Workstation-Win11","deviceId":"01J123","serverTimeMs":1796905000000}"""
        val hello = BraidJson.decodeFromString(WsServerFrameSerializer, helloJson)
        assertEquals(
            WsServerFrame.Hello("0.2.1", "1", "Workstation-Win11", "01J123", 1796905000000L),
            hello,
        )

        val lagged = BraidJson.decodeFromString(WsServerFrameSerializer, """{"type":"lagged","skipped":128}""")
        assertEquals(WsServerFrame.Lagged(128L), lagged)

        val futureFrame = BraidJson.decodeFromString(
            WsServerFrameSerializer,
            """{"type":"questionUpdated","questionId":"q-1"}""",
        )
        assertEquals(WsServerFrame.Unknown("questionUpdated"), futureFrame)
    }

    @Test
    fun setEffortRequest_serializesExplicitNullWhenClearing() {
        val wire = BraidJsonExplicitNulls.encodeToString(SetEffortRequest.serializer(), SetEffortRequest(null))
        val obj = BraidJson.parseToJsonElement(wire).jsonObject
        assertTrue("effort key must be present when clearing", obj.containsKey("effort"))
        assertEquals(JsonNull, obj["effort"])

        val wireXHigh = BraidJsonExplicitNulls.encodeToString(
            SetEffortRequest.serializer(),
            SetEffortRequest(Effort.XHigh),
        )
        assertEquals("""{"effort":"xHigh"}""", wireXHigh)
    }

    @Test
    fun taskRecord_parsesFlattenedTaskSnapshotWithLastActivity() {
        val json = """
            {
              "id": "task-1",
              "workspaceId": "ws-1",
              "title": "Demo",
              "provider": "ssh:ubuntu-dev:agy",
              "model": "gemini-4-neon",
              "effort": "xHigh",
              "approvalPolicy": "autoEdit",
              "status": "awaitingApproval",
              "unread": true,
              "cwd": "/repo",
              "diffStats": {"files": 2, "additions": 30, "deletions": 5},
              "pinned": false,
              "archived": false,
              "createdAt": 1000,
              "updatedAt": 2000,
              "lastEventSeq": 42,
              "lastActivity": "Running tests",
              "unknownFutureField": 12345
            }
        """.trimIndent()
        val task = BraidJson.decodeFromString(TaskRecord.serializer(), json)
        assertEquals("task-1", task.id)
        assertEquals("ssh:ubuntu-dev:agy", task.provider)
        assertEquals(Effort.XHigh, task.effort)
        assertEquals(ApprovalPolicy.AutoEdit, task.approvalPolicy)
        assertEquals(TaskStatus.AwaitingApproval, task.status)
        assertEquals(42L, task.lastEventSeq)
        assertEquals("Running tests", task.lastActivity)
        assertNull(task.worktree)
    }
}
