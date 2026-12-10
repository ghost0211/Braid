package com.braid.android.data.network

import com.braid.android.data.protocol.BraidJson
import com.braid.android.data.protocol.WsClientFrame
import com.braid.android.data.protocol.WsClientFrameSerializer
import com.braid.android.data.protocol.WsServerFrame
import com.braid.android.data.protocol.WsServerFrameSerializer
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import kotlin.math.min
import kotlin.math.roundToLong
import kotlin.random.Random

/**
 * Pure exponential backoff calculator (`1s -> 2s -> 4s -> 8s -> 15s`, `±20%` jitter, cap `30s`)
 * aligned with `docs/contracts/remote-gateway-v1.md` §5.3.
 */
object ReconnectBackoff {
    private val baseStepsMs = longArrayOf(1_000L, 2_000L, 4_000L, 8_000L, 15_000L)
    const val MAX_DELAY_MS = 30_000L

    fun nextDelayMs(attempt: Int, randomUnit: Double = Random.nextDouble()): Long {
        val index = (attempt - 1).coerceIn(0, baseStepsMs.lastIndex)
        val base = baseStepsMs[index]
        val jitterFactor = 0.8 + (randomUnit.coerceIn(0.0, 1.0) * 0.4)
        return min((base * jitterFactor).roundToLong(), MAX_DELAY_MS).coerceAtLeast(200L)
    }
}

/**
 * WebSocket event stream for `GET /ws/v1/events`.
 *
 * Authentication is strictly sent via `Authorization: Bearer <token>` HTTP handshake header
 * and NEVER placed in the URL query string.
 */
class WsEventStream(
    private val okHttpClient: OkHttpClient,
    private val credentialsProvider: () -> Pair<String, String>?,
    private val scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.IO),
    private val heartbeatIntervalMs: Long = 25_000L,
) {
    private val _signals = MutableSharedFlow<GatewayStreamSignal>(extraBufferCapacity = 256)
    val signals: Flow<GatewayStreamSignal> = _signals.asSharedFlow()

    @Volatile
    private var desiredConnected: Boolean = false

    @Volatile
    private var currentWebSocket: WebSocket? = null

    @Volatile
    private var subscribedTaskIds: List<String>? = null

    @Volatile
    private var reconnectAttempt: Int = 0

    private var heartbeatJob: Job? = null
    private var reconnectJob: Job? = null

    private val lock = Any()

    fun connect() {
        synchronized(lock) {
            desiredConnected = true
            reconnectAttempt = 0
            reconnectJob?.cancel()
            reconnectJob = null
            if (currentWebSocket != null) return
            openSocketLocked()
        }
    }

    fun disconnect() {
        synchronized(lock) {
            desiredConnected = false
            reconnectAttempt = 0
            reconnectJob?.cancel()
            reconnectJob = null
            heartbeatJob?.cancel()
            heartbeatJob = null
            currentWebSocket?.close(1000, "Client disconnect")
            currentWebSocket = null
        }
        _signals.tryEmit(GatewayStreamSignal.Disconnected)
    }

    fun triggerReconnect() {
        synchronized(lock) {
            if (!desiredConnected) return
            reconnectAttempt = 0
            reconnectJob?.cancel()
            reconnectJob = null
            heartbeatJob?.cancel()
            heartbeatJob = null
            currentWebSocket?.cancel()
            currentWebSocket = null
            openSocketLocked()
        }
    }

    fun subscribeTasks(taskIds: List<String>?) {
        subscribedTaskIds = taskIds
        val ws = currentWebSocket ?: return
        sendClientFrame(ws, WsClientFrame.Subscribe(taskIds))
    }

    private fun openSocketLocked() {
        val creds = credentialsProvider()
        if (creds == null) {
            desiredConnected = false
            _signals.tryEmit(GatewayStreamSignal.Disconnected)
            return
        }
        val (baseUrl, token) = creds
        val wsUrl = buildWsUrl(baseUrl)
        val request = Request.Builder()
            .url(wsUrl)
            .header("Authorization", "Bearer $token")
            .build()

        _signals.tryEmit(GatewayStreamSignal.Connecting)

        val socket = okHttpClient.newWebSocket(request, SocketListener())
        currentWebSocket = socket
    }

    private fun buildWsUrl(baseUrl: String): String {
        val parsed = baseUrl.trimEnd('/').toHttpUrl()
        val httpTarget = parsed.newBuilder()
            .addPathSegment("ws")
            .addPathSegment("v1")
            .addPathSegment("events")
            .build()
            .toString()
        return when {
            httpTarget.startsWith("https://") -> "wss://" + httpTarget.removePrefix("https://")
            httpTarget.startsWith("http://") -> "ws://" + httpTarget.removePrefix("http://")
            else -> httpTarget
        }
    }

    private fun sendClientFrame(ws: WebSocket, frame: WsClientFrame) {
        val encoded = BraidJson.encodeToString(WsClientFrameSerializer, frame)
        ws.send(encoded)
    }

    private fun startHeartbeat(ws: WebSocket) {
        heartbeatJob?.cancel()
        heartbeatJob = scope.launch {
            while (isActive && currentWebSocket === ws) {
                delay(heartbeatIntervalMs)
                if (currentWebSocket === ws) {
                    sendClientFrame(ws, WsClientFrame.Ping(System.currentTimeMillis()))
                }
            }
        }
    }

    private fun scheduleReconnect(reason: String?) {
        val delayMs: Long
        val attempt: Int
        synchronized(lock) {
            heartbeatJob?.cancel()
            heartbeatJob = null
            if (!desiredConnected) {
                _signals.tryEmit(GatewayStreamSignal.Disconnected)
                return
            }
            reconnectAttempt += 1
            attempt = reconnectAttempt
            delayMs = ReconnectBackoff.nextDelayMs(attempt)
            reconnectJob?.cancel()
            reconnectJob = scope.launch {
                delay(delayMs)
                synchronized(lock) {
                    if (desiredConnected && currentWebSocket == null) {
                        openSocketLocked()
                    }
                }
            }
        }
        _signals.tryEmit(GatewayStreamSignal.Reconnecting(attempt = attempt, nextDelayMs = delayMs, reason = reason))
    }

    private inner class SocketListener : WebSocketListener() {
        override fun onOpen(webSocket: WebSocket, response: Response) {
            synchronized(lock) {
                if (currentWebSocket !== webSocket) return
                reconnectAttempt = 0
            }
            _signals.tryEmit(GatewayStreamSignal.Connected)
            startHeartbeat(webSocket)
            subscribedTaskIds?.let { sendClientFrame(webSocket, WsClientFrame.Subscribe(it)) }
        }

        override fun onMessage(webSocket: WebSocket, text: String) {
            if (currentWebSocket !== webSocket) return
            val frame = runCatching {
                BraidJson.decodeFromString(WsServerFrameSerializer, text)
            }.getOrElse {
                WsServerFrame.Unknown(rawType = "decode_error")
            }
            _signals.tryEmit(GatewayStreamSignal.Frame(frame))
        }

        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
            webSocket.close(code, reason)
        }

        override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
            synchronized(lock) {
                if (currentWebSocket === webSocket) {
                    currentWebSocket = null
                }
                heartbeatJob?.cancel()
                heartbeatJob = null
            }
            if (code == WS_CLOSE_UNAUTHORIZED) {
                synchronized(lock) {
                    desiredConnected = false
                    reconnectJob?.cancel()
                    reconnectJob = null
                }
                _signals.tryEmit(
                    GatewayStreamSignal.AuthRevoked(
                        reason.ifBlank { "Device revoked or token unauthorized (4401)" },
                    ),
                )
            } else {
                scheduleReconnect(reason.ifBlank { "Closed ($code)" })
            }
        }

        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
            synchronized(lock) {
                if (currentWebSocket === webSocket) {
                    currentWebSocket = null
                }
                heartbeatJob?.cancel()
                heartbeatJob = null
            }
            if (response?.code == 401) {
                synchronized(lock) {
                    desiredConnected = false
                    reconnectJob?.cancel()
                    reconnectJob = null
                }
                _signals.tryEmit(
                    GatewayStreamSignal.AuthRevoked("Unauthorized WebSocket handshake (401)"),
                )
            } else {
                scheduleReconnect(t.message ?: "WebSocket connection failed")
            }
        }
    }

    companion object {
        const val WS_CLOSE_UNAUTHORIZED = 4401
    }
}
