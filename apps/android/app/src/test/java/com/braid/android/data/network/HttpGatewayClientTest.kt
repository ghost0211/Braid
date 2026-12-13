package com.braid.android.data.network

import com.braid.android.data.protocol.ContentBlock
import com.braid.android.data.protocol.Effort
import com.braid.android.data.protocol.PairExchangeRequest
import com.braid.android.data.protocol.TaskEvent
import com.braid.android.data.protocol.WsServerFrame
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import okhttp3.OkHttpClient
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

class HttpGatewayClientTest {

    private lateinit var server: MockWebServer
    private lateinit var client: HttpGatewayClient
    private var unauthorizedMessage: String? = null
    private var token: String? = "brd_live_test_token_123"

    @Test
    fun questionsAndLegacyFallback() = runBlocking {
        server.enqueue(MockResponse().setBody("""[{"taskId":"t","taskTitle":"T","provider":"agy","requestId":"r","mode":"promptReply","questions":[],"requestedAt":1}]"""))
        assertEquals("r", client.listPendingQuestions().single().requestId)
        assertEquals("/api/v1/questions/pending", server.takeRequest().path)
        server.enqueue(MockResponse().setResponseCode(204))
        client.respondQuestion("t", "r", listOf(com.braid.android.data.protocol.QuestionAnswer("q", listOf("a"))))
        val post = server.takeRequest()
        assertEquals("POST", post.method)
        assertEquals("/api/v1/tasks/t/questions/r/respond", post.path)
        assertTrue(post.body.readUtf8().contains("selectedOptionIds"))
        for (status in listOf(404, 501)) {
            server.enqueue(MockResponse().setResponseCode(status))
            assertTrue(client.listPendingQuestions().isEmpty())
        }
    }

    @Before
    fun setUp() {
        server = MockWebServer()
        server.start()
        unauthorizedMessage = null
        client = HttpGatewayClient(
            baseUrlProvider = { server.url("/").toString().trimEnd('/') },
            tokenProvider = { token },
            onUnauthorized = { msg -> unauthorizedMessage = msg },
            okHttpClient = OkHttpClient(),
        )
    }

    @After
    fun tearDown() {
        server.shutdown()
    }

    @Test
    fun healthAndPairExchange_doNotSendAuthorizationHeader() = runBlocking {
        server.enqueue(
            MockResponse()
                .setResponseCode(200)
                .setBody("""{"ok":true,"protocolVersion":"1","serverVersion":"0.2.1","hostName":"Win11-PC","requiresAuth":true}"""),
        )
        server.enqueue(
            MockResponse()
                .setResponseCode(200)
                .setBody("""{"deviceId":"dev-1","accessToken":"brd_live_new","hostName":"Win11-PC","serverVersion":"0.2.1","protocolVersion":"1"}"""),
        )

        val base = server.url("/").toString().trimEnd('/')
        val health = client.health(base)
        assertTrue(health.ok)
        assertEquals("Win11-PC", health.hostName)

        val req1 = server.takeRequest()
        assertEquals("/api/v1/health", req1.path)
        assertNull(req1.getHeader("Authorization"))

        val paired = client.pairExchange(
            base,
            PairExchangeRequest(code = "ABCD-EFGH", deviceName = "Pixel 9", platform = "android", appVersion = "0.4.0"),
        )
        assertEquals("dev-1", paired.deviceId)
        assertEquals("brd_live_new", paired.accessToken)

        val req2 = server.takeRequest()
        assertEquals("POST", req2.method)
        assertEquals("/api/v1/pair/exchange", req2.path)
        assertNull(req2.getHeader("Authorization"))
        assertTrue(req2.body.readUtf8().contains(""""code":"ABCD-EFGH""""))
    }

    @Test
    fun authenticatedEndpoints_injectBearerHeaderAndEncodeProviderIdPath() = runBlocking {
        server.enqueue(
            MockResponse()
                .setResponseCode(200)
                .setBody("""[{"id":"m1","displayName":"Model 1","efforts":["high"],"isDefault":true}]"""),
        )

        val models = client.listProviderModels("ssh:ubuntu-dev:agy", fresh = true)
        assertEquals(1, models.size)
        assertEquals("m1", models[0].id)

        val recorded = server.takeRequest()
        assertEquals("Bearer brd_live_test_token_123", recorded.getHeader("Authorization"))
        assertEquals("/api/v1/providers/ssh%3Aubuntu-dev%3Aagy/models?fresh=true", recorded.path)
    }

    @Test
    fun fileDiffAndRead_properlyEncodePathsWithSpacesAndChinese() = runBlocking {
        server.enqueue(
            MockResponse()
                .setResponseCode(200)
                .setBody("""{"path":"docs/设计 说明.md","unified":"+hello","binary":false}"""),
        )
        server.enqueue(
            MockResponse()
                .setResponseCode(200)
                .setBody("""{"text":"hello","binary":false,"size":5}"""),
        )

        val diff = client.getFileDiff("task-1", path = "docs/设计 说明.md", scope = "task")
        assertEquals("docs/设计 说明.md", diff.path)
        val r1 = server.takeRequest()
        assertEquals("docs/设计 说明.md", r1.requestUrl?.queryParameter("path"))
        assertEquals("task", r1.requestUrl?.queryParameter("scope"))

        val read = client.readTaskFile("task-1", path = "docs/设计 说明.md")
        assertEquals("hello", read.text)
        val r2 = server.takeRequest()
        assertEquals("docs/设计 说明.md", r2.requestUrl?.queryParameter("path"))
    }

    @Test
    fun unauthorized401_throwsUnauthorizedExceptionAndTriggersCallback() = runBlocking {
        server.enqueue(
            MockResponse()
                .setResponseCode(401)
                .setBody("""{"code":"unauthorized","message":"Device token revoked"}"""),
        )

        var caught: Throwable? = null
        try {
            client.me()
        } catch (t: Throwable) {
            caught = t
        }

        assertTrue(caught is UnauthorizedException)
        assertEquals("Device token revoked", (caught as UnauthorizedException).apiMessage)
        assertEquals("Device token revoked", unauthorizedMessage)
    }

    @Test
    fun eventsPaginationApprovalPromptCancelAndEffortNull_followExactWireContract() = runBlocking {
        // 1. Events pagination
        server.enqueue(
            MockResponse()
                .setResponseCode(200)
                .setBody(
                    """
                    {
                      "events": [
                        {
                          "taskId": "task-1",
                          "seq": 11,
                          "ts": 1796905000123,
                          "turnId": "t1",
                          "event": {"type": "messageDelta", "itemId": "m1", "text": "hello"}
                        }
                      ],
                      "lastSeq": 11,
                      "hasMore": true
                    }
                    """.trimIndent(),
                ),
        )
        // 2. Approval respond -> 204
        server.enqueue(MockResponse().setResponseCode(204))
        // 3. Send prompt -> 200
        server.enqueue(MockResponse().setResponseCode(200).setBody("""{"turnId":"turn-9"}"""))
        // 4. Cancel -> 204
        server.enqueue(MockResponse().setResponseCode(204))
        // 5. Effort null -> 204
        server.enqueue(MockResponse().setResponseCode(204))
        // 6. Structured 409 error
        server.enqueue(
            MockResponse()
                .setResponseCode(409)
                .setBody("""{"code":"conflict","message":"Task is already running"}"""),
        )

        val page = client.getTaskEvents("task-1", afterSeq = 10L, limit = 500)
        assertEquals(1, page.events.size)
        assertTrue(page.hasMore)
        assertEquals(11L, page.lastSeq)
        assertEquals(TaskEvent.MessageDelta("m1", "hello"), page.events[0].event)
        val r1 = server.takeRequest()
        assertEquals("/api/v1/tasks/task-1/events?afterSeq=10&limit=500", r1.path)
        assertEquals("Bearer brd_live_test_token_123", r1.getHeader("Authorization"))

        client.respondApproval("task-1", "req-7", "allow_once")
        val r2 = server.takeRequest()
        assertEquals("POST", r2.method)
        assertEquals("/api/v1/tasks/task-1/approvals/req-7/respond", r2.path)
        assertEquals("""{"optionId":"allow_once"}""", r2.body.readUtf8())

        val promptRes = client.sendPrompt(
            "task-1",
            listOf(
                ContentBlock.Text("check diff"),
                ContentBlock.Image("image/jpeg", "AAAA"),
            ),
        )
        assertEquals("turn-9", promptRes.turnId)
        val r3 = server.takeRequest()
        assertEquals("/api/v1/tasks/task-1/prompt", r3.path)
        val r3Body = r3.body.readUtf8()
        assertTrue(r3Body.contains("""{"text":{"text":"check diff"}}"""))
        assertTrue(r3Body.contains("""{"image":{"mimeType":"image/jpeg","dataBase64":"AAAA"}}"""))

        client.cancelTask("task-1")
        val r4 = server.takeRequest()
        assertEquals("/api/v1/tasks/task-1/cancel", r4.path)

        client.setTaskEffort("task-1", null)
        val r5 = server.takeRequest()
        assertEquals("/api/v1/tasks/task-1/effort", r5.path)
        assertEquals("""{"effort":null}""", r5.body.readUtf8())

        var apiErr: GatewayApiException? = null
        try {
            client.setTaskEffort("task-1", Effort.High)
        } catch (e: GatewayApiException) {
            apiErr = e
        }
        assertEquals(409, apiErr?.httpStatus)
        assertEquals("conflict", apiErr?.errorCode)
        assertEquals("Task is already running", apiErr?.apiMessage)
    }

    @Test
    fun wsEventStream_sendsBearerHeaderNeverQueryParamAndHandles4401Revocation() = runBlocking {
        val wsScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        try {
            server.enqueue(
                MockResponse().withWebSocketUpgrade(
                    object : WebSocketListener() {
                        override fun onOpen(webSocket: WebSocket, response: Response) {
                            webSocket.send(
                                """{"type":"hello","serverVersion":"0.2.1","protocolVersion":"1","hostName":"Host-1","deviceId":"d1","serverTimeMs":100}""",
                            )
                            webSocket.close(WsEventStream.WS_CLOSE_UNAUTHORIZED, "Revoked")
                        }
                    },
                ),
            )

            val stream = WsEventStream(
                okHttpClient = OkHttpClient(),
                credentialsProvider = {
                    server.url("/").toString().trimEnd('/') to "brd_live_ws_secret"
                },
                scope = wsScope,
                heartbeatIntervalMs = 60_000L,
            )

            val sawHello = CompletableDeferred<WsServerFrame.Hello>()
            val sawRevoked = CompletableDeferred<GatewayStreamSignal.AuthRevoked>()

            val collector = launch {
                stream.signals.collect { sig ->
                    if (sig is GatewayStreamSignal.Frame && sig.frame is WsServerFrame.Hello) {
                        sawHello.complete(sig.frame)
                    }
                    if (sig is GatewayStreamSignal.AuthRevoked) {
                        sawRevoked.complete(sig)
                    }
                }
            }

            stream.connect()

            val hello = withTimeout(5_000L) { sawHello.await() }
            assertEquals("Host-1", hello.hostName)
            val revoked = withTimeout(5_000L) { sawRevoked.await() }
            assertTrue(revoked.reason.contains("Revoked"))

            val upgradeReq = server.takeRequest()
            assertEquals("/ws/v1/events", upgradeReq.path)
            assertNull("Token must NEVER be in WS URL query!", upgradeReq.requestUrl?.query)
            assertEquals("Bearer brd_live_ws_secret", upgradeReq.getHeader("Authorization"))

            collector.cancel()
            stream.disconnect()
        } finally {
            wsScope.cancel()
        }
    }
}
