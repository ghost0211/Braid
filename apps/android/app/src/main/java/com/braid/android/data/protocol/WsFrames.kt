package com.braid.android.data.protocol

import kotlinx.serialization.KSerializer
import kotlinx.serialization.Serializable
import kotlinx.serialization.SerializationException
import kotlinx.serialization.descriptors.SerialDescriptor
import kotlinx.serialization.descriptors.buildClassSerialDescriptor
import kotlinx.serialization.encoding.Decoder
import kotlinx.serialization.encoding.Encoder
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonDecoder
import kotlinx.serialization.json.JsonEncoder
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put

/**
 * Server -> Client WebSocket frames (`GET /ws/v1/events`), discriminated by top-level `"type"`.
 */
@Serializable(with = WsServerFrameSerializer::class)
sealed interface WsServerFrame {
    data class Hello(
        val serverVersion: String,
        val protocolVersion: String,
        val hostName: String,
        val deviceId: String,
        val serverTimeMs: Long,
    ) : WsServerFrame

    data class TaskEvent(
        val envelope: TaskEventEnvelope,
    ) : WsServerFrame

    data class TaskUpdated(
        val task: TaskRecord,
    ) : WsServerFrame

    data class ProviderUpdated(
        val provider: ProviderInfo,
    ) : WsServerFrame

    data class Notification(
        val notification: GatewayNotification,
    ) : WsServerFrame

    data class ScheduleUpdated(
        val schedule: JsonObject,
    ) : WsServerFrame

    data class ScheduleDeleted(
        val scheduleId: String,
    ) : WsServerFrame

    data class Lagged(
        val skipped: Long,
    ) : WsServerFrame

    data class Pong(
        val ts: Long,
    ) : WsServerFrame

    data class Unknown(
        val rawType: String,
    ) : WsServerFrame
}

object WsServerFrameSerializer : KSerializer<WsServerFrame> {
    override val descriptor: SerialDescriptor = buildClassSerialDescriptor("WsServerFrame")

    override fun serialize(encoder: Encoder, value: WsServerFrame) {
        val jsonEncoder = encoder as? JsonEncoder
            ?: throw SerializationException("WsServerFrameSerializer only supports JSON")
        val json = jsonEncoder.json
        val obj = when (value) {
            is WsServerFrame.Hello -> buildJsonObject {
                put("type", "hello")
                put("serverVersion", value.serverVersion)
                put("protocolVersion", value.protocolVersion)
                put("hostName", value.hostName)
                put("deviceId", value.deviceId)
                put("serverTimeMs", value.serverTimeMs)
            }

            is WsServerFrame.TaskEvent -> buildJsonObject {
                put("type", "taskEvent")
                put("envelope", json.encodeToJsonElement(TaskEventEnvelope.serializer(), value.envelope))
            }

            is WsServerFrame.TaskUpdated -> buildJsonObject {
                put("type", "taskUpdated")
                put("task", json.encodeToJsonElement(TaskRecord.serializer(), value.task))
            }

            is WsServerFrame.ProviderUpdated -> buildJsonObject {
                put("type", "providerUpdated")
                put("provider", json.encodeToJsonElement(ProviderInfo.serializer(), value.provider))
            }

            is WsServerFrame.Notification -> buildJsonObject {
                put("type", "notification")
                put("notification", json.encodeToJsonElement(GatewayNotification.serializer(), value.notification))
            }

            is WsServerFrame.ScheduleUpdated -> buildJsonObject {
                put("type", "scheduleUpdated")
                put("schedule", value.schedule)
            }

            is WsServerFrame.ScheduleDeleted -> buildJsonObject {
                put("type", "scheduleDeleted")
                put("scheduleId", value.scheduleId)
            }

            is WsServerFrame.Lagged -> buildJsonObject {
                put("type", "lagged")
                put("skipped", value.skipped)
            }

            is WsServerFrame.Pong -> buildJsonObject {
                put("type", "pong")
                put("ts", value.ts)
            }

            is WsServerFrame.Unknown -> buildJsonObject {
                put("type", value.rawType)
            }
        }
        jsonEncoder.encodeJsonElement(obj)
    }

    override fun deserialize(decoder: Decoder): WsServerFrame {
        val jsonDecoder = decoder as? JsonDecoder
            ?: throw SerializationException("WsServerFrameSerializer only supports JSON")
        val json = jsonDecoder.json
        val obj = jsonDecoder.decodeJsonElement().jsonObject
        val type = obj["type"]?.takeIf { it !is JsonNull }?.jsonPrimitive?.content.orEmpty()

        return when (type) {
            "hello" -> WsServerFrame.Hello(
                serverVersion = obj["serverVersion"]?.jsonPrimitive?.content.orEmpty(),
                protocolVersion = obj["protocolVersion"]?.jsonPrimitive?.content.orEmpty(),
                hostName = obj["hostName"]?.jsonPrimitive?.content.orEmpty(),
                deviceId = obj["deviceId"]?.jsonPrimitive?.content.orEmpty(),
                serverTimeMs = obj["serverTimeMs"]?.jsonPrimitive?.longOrNull ?: 0L,
            )

            "taskEvent" -> WsServerFrame.TaskEvent(
                envelope = json.decodeFromJsonElement(
                    TaskEventEnvelope.serializer(),
                    obj["envelope"] ?: throw SerializationException("Missing envelope in taskEvent frame"),
                ),
            )

            "taskUpdated" -> WsServerFrame.TaskUpdated(
                task = json.decodeFromJsonElement(
                    TaskRecord.serializer(),
                    obj["task"] ?: throw SerializationException("Missing task in taskUpdated frame"),
                ),
            )

            "providerUpdated" -> WsServerFrame.ProviderUpdated(
                provider = json.decodeFromJsonElement(
                    ProviderInfo.serializer(),
                    obj["provider"] ?: throw SerializationException("Missing provider in providerUpdated frame"),
                ),
            )

            "notification" -> WsServerFrame.Notification(
                notification = json.decodeFromJsonElement(
                    GatewayNotification.serializer(),
                    obj["notification"] ?: throw SerializationException("Missing notification in frame"),
                ),
            )

            "scheduleUpdated" -> WsServerFrame.ScheduleUpdated(
                schedule = obj["schedule"]?.jsonObject ?: buildJsonObject {},
            )

            "scheduleDeleted" -> WsServerFrame.ScheduleDeleted(
                scheduleId = obj["scheduleId"]?.jsonPrimitive?.content.orEmpty(),
            )

            "lagged" -> WsServerFrame.Lagged(
                skipped = obj["skipped"]?.jsonPrimitive?.longOrNull ?: 0L,
            )

            "pong" -> WsServerFrame.Pong(
                ts = obj["ts"]?.jsonPrimitive?.longOrNull ?: 0L,
            )

            else -> WsServerFrame.Unknown(rawType = type)
        }
    }
}

/**
 * Client -> Server WebSocket frames (`GET /ws/v1/events`).
 */
@Serializable(with = WsClientFrameSerializer::class)
sealed interface WsClientFrame {
    data class Auth(val token: String) : WsClientFrame
    data class Ping(val ts: Long) : WsClientFrame
    data class Subscribe(val taskIds: List<String>? = null) : WsClientFrame
}

object WsClientFrameSerializer : KSerializer<WsClientFrame> {
    override val descriptor: SerialDescriptor = buildClassSerialDescriptor("WsClientFrame")

    override fun serialize(encoder: Encoder, value: WsClientFrame) {
        val jsonEncoder = encoder as? JsonEncoder
            ?: throw SerializationException("WsClientFrameSerializer only supports JSON")
        val obj = when (value) {
            is WsClientFrame.Auth -> buildJsonObject {
                put("type", "auth")
                put("token", value.token)
            }

            is WsClientFrame.Ping -> buildJsonObject {
                put("type", "ping")
                put("ts", value.ts)
            }

            is WsClientFrame.Subscribe -> buildJsonObject {
                put("type", "subscribe")
                if (value.taskIds != null) {
                    put("taskIds", JsonArray(value.taskIds.map { JsonPrimitive(it) }))
                } else {
                    put("taskIds", JsonNull)
                }
            }
        }
        jsonEncoder.encodeJsonElement(obj)
    }

    override fun deserialize(decoder: Decoder): WsClientFrame {
        val jsonDecoder = decoder as? JsonDecoder
            ?: throw SerializationException("WsClientFrameSerializer only supports JSON")
        val obj = jsonDecoder.decodeJsonElement().jsonObject
        return when (obj["type"]?.jsonPrimitive?.content) {
            "auth" -> WsClientFrame.Auth(obj["token"]?.jsonPrimitive?.content.orEmpty())
            "ping" -> WsClientFrame.Ping(obj["ts"]?.jsonPrimitive?.longOrNull ?: 0L)
            "subscribe" -> {
                val idsElem = obj["taskIds"]
                val ids = if (idsElem != null && idsElem !is JsonNull) {
                    (idsElem as JsonArray).map { it.jsonPrimitive.content }
                } else {
                    null
                }
                WsClientFrame.Subscribe(ids)
            }

            else -> throw SerializationException("Unknown WsClientFrame type")
        }
    }
}
