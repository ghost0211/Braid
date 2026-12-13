package com.braid.android.data.protocol

import kotlinx.serialization.KSerializer
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.SerializationException
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.descriptors.SerialDescriptor
import kotlinx.serialization.descriptors.buildClassSerialDescriptor
import kotlinx.serialization.encoding.Decoder
import kotlinx.serialization.encoding.Encoder
import kotlinx.serialization.json.JsonDecoder
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonEncoder
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put

@Serializable
enum class ToolKind {
    @SerialName("read")
    Read,

    @SerialName("edit")
    Edit,

    @SerialName("delete")
    Delete,

    @SerialName("move")
    Move,

    @SerialName("search")
    Search,

    @SerialName("execute")
    Execute,

    @SerialName("fetch")
    Fetch,

    @SerialName("think")
    Think,

    @SerialName("mcp")
    Mcp,

    @SerialName("other")
    Other,
}

@Serializable
enum class ToolStatus {
    @SerialName("pending")
    Pending,

    @SerialName("inProgress")
    InProgress,

    @SerialName("completed")
    Completed,

    @SerialName("failed")
    Failed,
}

@Serializable
data class FileLocation(
    val path: String,
    val line: Int? = null,
)

@Serializable
enum class PlanStatus {
    @SerialName("pending")
    Pending,

    @SerialName("inProgress")
    InProgress,

    @SerialName("completed")
    Completed,
}

@Serializable
data class PlanEntry(
    val content: String,
    val status: PlanStatus = PlanStatus.Pending,
    val priority: String? = null,
)

@Serializable
enum class PermissionKind {
    @SerialName("allowOnce")
    AllowOnce,

    @SerialName("allowAlways")
    AllowAlways,

    @SerialName("rejectOnce")
    RejectOnce,

    @SerialName("rejectAlways")
    RejectAlways,
}

@Serializable
data class PermissionOption(
    val id: String,
    val label: String,
    val kind: PermissionKind,
)

@Serializable
enum class StopReason {
    @SerialName("endTurn")
    EndTurn,

    @SerialName("cancelled")
    Cancelled,

    @SerialName("maxTokens")
    MaxTokens,

    @SerialName("refusal")
    Refusal,

    @SerialName("error")
    Error,
}

@Serializable
data class TokenUsage(
    val input: Long = 0L,
    val output: Long = 0L,
    val cached: Long? = null,
    val reasoning: Long? = null,
)

@Serializable
data class SlashCommand(
    val name: String,
    val description: String = "",
    val inputHint: String? = null,
)

@Serializable
enum class NoticeLevel {
    @SerialName("info")
    Info,

    @SerialName("warning")
    Warning,

    @SerialName("error")
    Error,
}

@Serializable
data class TaskEventEnvelope(
    val taskId: String,
    val seq: Long,
    val ts: Long,
    val turnId: String? = null,
    val event: TaskEvent,
)

/**
 * Normalized task session event using internal discriminator `"type"` (`camelCase`).
 *
 * Covers known variants in `crates/braid-protocol/src/events.rs` plus forward-compatible
 * [Unknown] so future events never crash.
 */
@Serializable(with = TaskEventSerializer::class)
sealed interface TaskEvent {
    data class SessionStarted(
        val providerSessionId: String,
        val models: List<ModelInfo> = emptyList(),
        val modes: List<ModeInfo> = emptyList(),
        val currentModel: String? = null,
        val currentMode: String? = null,
    ) : TaskEvent

    data class TurnStarted(
        val turnId: String,
        val content: List<ContentBlock>,
    ) : TaskEvent

    data class TurnCompleted(
        val turnId: String,
        val stopReason: StopReason,
        val usage: TokenUsage? = null,
        val durationMs: Long = 0L,
    ) : TaskEvent

    data class MessageDelta(
        val itemId: String,
        val text: String,
    ) : TaskEvent

    data class MessageDone(
        val itemId: String,
    ) : TaskEvent

    data class ReasoningDelta(
        val itemId: String,
        val text: String,
    ) : TaskEvent

    data class ReasoningDone(
        val itemId: String,
        val durationMs: Long? = null,
    ) : TaskEvent

    data class ToolCallStarted(
        val itemId: String,
        val kind: ToolKind,
        val title: String,
        val input: JsonElement? = null,
        val locations: List<FileLocation> = emptyList(),
    ) : TaskEvent

    data class ToolCallUpdated(
        val itemId: String,
        val status: ToolStatus,
        val title: String? = null,
        val output: ToolOutput? = null,
        val locations: List<FileLocation>? = null,
    ) : TaskEvent

    data class FileChanged(
        val itemId: String,
        val path: String,
        val change: FileChangeKind,
        val unifiedDiff: String? = null,
    ) : TaskEvent

    data class PlanUpdated(
        val entries: List<PlanEntry>,
    ) : TaskEvent

    @Serializable
    data class QuestionRequested(
        val requestId: String,
        val itemId: String? = null,
        val title: String? = null,
        val mode: QuestionReplyMode,
        val questions: List<QuestionItem>,
    ) : TaskEvent

    @Serializable
    data class QuestionResolved(
        val requestId: String,
        val answers: List<QuestionAnswer>,
        val dismissed: Boolean = false,
    ) : TaskEvent

    data class PermissionRequested(
        val requestId: String,
        val itemId: String? = null,
        val title: String,
        val detail: String? = null,
        val options: List<PermissionOption>,
    ) : TaskEvent

    data class PermissionResolved(
        val requestId: String,
        val optionId: String,
        val byPolicy: Boolean = false,
    ) : TaskEvent

    data class ModelChanged(
        val model: String,
    ) : TaskEvent

    data class ModeChanged(
        val mode: String,
    ) : TaskEvent

    data class CommandsAvailable(
        val commands: List<SlashCommand>,
    ) : TaskEvent

    data class TitleSuggested(
        val title: String,
    ) : TaskEvent

    data class UsageUpdated(
        val usage: ProviderUsage,
    ) : TaskEvent

    data class ContextUpdated(
        val usedTokens: Long,
        val contextWindow: Long,
        val instructionsTokens: Long? = null,
        val lastUsage: TokenUsage? = null,
    ) : TaskEvent

    data class Error(
        val message: String,
        val recoverable: Boolean = true,
        val raw: String? = null,
    ) : TaskEvent

    data class Notice(
        val level: NoticeLevel = NoticeLevel.Info,
        val message: String,
    ) : TaskEvent

    data class Unknown(
        val rawType: String,
        val rawPayload: JsonObject? = null,
    ) : TaskEvent
}

object TaskEventSerializer : KSerializer<TaskEvent> {
    override val descriptor: SerialDescriptor = buildClassSerialDescriptor("TaskEvent")

    override fun serialize(encoder: Encoder, value: TaskEvent) {
        val jsonEncoder = encoder as? JsonEncoder
            ?: throw SerializationException("TaskEventSerializer only supports JSON")
        val json = jsonEncoder.json
        val obj = when (value) {
            is TaskEvent.SessionStarted -> buildJsonObject {
                put("type", "sessionStarted")
                put("providerSessionId", value.providerSessionId)
                put("models", json.encodeToJsonElement(ListSerializer(ModelInfo.serializer()), value.models))
                put("modes", json.encodeToJsonElement(ListSerializer(ModeInfo.serializer()), value.modes))
                value.currentModel?.let { put("currentModel", it) }
                value.currentMode?.let { put("currentMode", it) }
            }

            is TaskEvent.TurnStarted -> buildJsonObject {
                put("type", "turnStarted")
                put("turnId", value.turnId)
                put("content", json.encodeToJsonElement(ListSerializer(ContentBlockSerializer), value.content))
            }

            is TaskEvent.TurnCompleted -> buildJsonObject {
                put("type", "turnCompleted")
                put("turnId", value.turnId)
                put("stopReason", json.encodeToJsonElement(StopReason.serializer(), value.stopReason))
                value.usage?.let { put("usage", json.encodeToJsonElement(TokenUsage.serializer(), it)) }
                put("durationMs", value.durationMs)
            }

            is TaskEvent.MessageDelta -> buildJsonObject {
                put("type", "messageDelta")
                put("itemId", value.itemId)
                put("text", value.text)
            }

            is TaskEvent.MessageDone -> buildJsonObject {
                put("type", "messageDone")
                put("itemId", value.itemId)
            }

            is TaskEvent.ReasoningDelta -> buildJsonObject {
                put("type", "reasoningDelta")
                put("itemId", value.itemId)
                put("text", value.text)
            }

            is TaskEvent.ReasoningDone -> buildJsonObject {
                put("type", "reasoningDone")
                put("itemId", value.itemId)
                value.durationMs?.let { put("durationMs", it) }
            }

            is TaskEvent.ToolCallStarted -> buildJsonObject {
                put("type", "toolCallStarted")
                put("itemId", value.itemId)
                put("kind", json.encodeToJsonElement(ToolKind.serializer(), value.kind))
                put("title", value.title)
                value.input?.let { put("input", it) }
                put("locations", json.encodeToJsonElement(ListSerializer(FileLocation.serializer()), value.locations))
            }

            is TaskEvent.ToolCallUpdated -> buildJsonObject {
                put("type", "toolCallUpdated")
                put("itemId", value.itemId)
                put("status", json.encodeToJsonElement(ToolStatus.serializer(), value.status))
                value.title?.let { put("title", it) }
                value.output?.let { put("output", json.encodeToJsonElement(ToolOutputSerializer, it)) }
                value.locations?.let {
                    put("locations", json.encodeToJsonElement(ListSerializer(FileLocation.serializer()), it))
                }
            }

            is TaskEvent.FileChanged -> buildJsonObject {
                put("type", "fileChanged")
                put("itemId", value.itemId)
                put("path", value.path)
                put("change", json.encodeToJsonElement(FileChangeKindSerializer, value.change))
                value.unifiedDiff?.let { put("unifiedDiff", it) }
            }

            is TaskEvent.PlanUpdated -> buildJsonObject {
                put("type", "planUpdated")
                put("entries", json.encodeToJsonElement(ListSerializer(PlanEntry.serializer()), value.entries))
            }

            is TaskEvent.QuestionRequested -> buildJsonObject {
                put("type", "questionRequested")
                json.encodeToJsonElement(TaskEvent.QuestionRequested.serializer(), value).jsonObject.forEach { (key, element) -> put(key, element) }
            }
            is TaskEvent.QuestionResolved -> buildJsonObject {
                put("type", "questionResolved")
                json.encodeToJsonElement(TaskEvent.QuestionResolved.serializer(), value).jsonObject.forEach { (key, element) -> put(key, element) }
            }
            is TaskEvent.PermissionRequested -> buildJsonObject {
                put("type", "permissionRequested")
                put("requestId", value.requestId)
                value.itemId?.let { put("itemId", it) }
                put("title", value.title)
                value.detail?.let { put("detail", it) }
                put("options", json.encodeToJsonElement(ListSerializer(PermissionOption.serializer()), value.options))
            }

            is TaskEvent.PermissionResolved -> buildJsonObject {
                put("type", "permissionResolved")
                put("requestId", value.requestId)
                put("optionId", value.optionId)
                put("byPolicy", value.byPolicy)
            }

            is TaskEvent.ModelChanged -> buildJsonObject {
                put("type", "modelChanged")
                put("model", value.model)
            }

            is TaskEvent.ModeChanged -> buildJsonObject {
                put("type", "modeChanged")
                put("mode", value.mode)
            }

            is TaskEvent.CommandsAvailable -> buildJsonObject {
                put("type", "commandsAvailable")
                put("commands", json.encodeToJsonElement(ListSerializer(SlashCommand.serializer()), value.commands))
            }

            is TaskEvent.TitleSuggested -> buildJsonObject {
                put("type", "titleSuggested")
                put("title", value.title)
            }

            is TaskEvent.UsageUpdated -> buildJsonObject {
                put("type", "usageUpdated")
                put("usage", json.encodeToJsonElement(ProviderUsage.serializer(), value.usage))
            }

            is TaskEvent.ContextUpdated -> buildJsonObject {
                put("type", "contextUpdated")
                put("usedTokens", value.usedTokens)
                put("contextWindow", value.contextWindow)
                value.instructionsTokens?.let { put("instructionsTokens", it) }
                value.lastUsage?.let { put("lastUsage", json.encodeToJsonElement(TokenUsage.serializer(), it)) }
            }

            is TaskEvent.Error -> buildJsonObject {
                put("type", "error")
                put("message", value.message)
                put("recoverable", value.recoverable)
                value.raw?.let { put("raw", it) }
            }

            is TaskEvent.Notice -> buildJsonObject {
                put("type", "notice")
                put("level", json.encodeToJsonElement(NoticeLevel.serializer(), value.level))
                put("message", value.message)
            }

            is TaskEvent.Unknown -> value.rawPayload ?: buildJsonObject {
                put("type", value.rawType)
            }
        }
        jsonEncoder.encodeJsonElement(obj)
    }

    override fun deserialize(decoder: Decoder): TaskEvent {
        val jsonDecoder = decoder as? JsonDecoder
            ?: throw SerializationException("TaskEventSerializer only supports JSON")
        val json = jsonDecoder.json
        val obj = jsonDecoder.decodeJsonElement().jsonObject
        val type = obj.str("type") ?: ""

        return when (type) {
            "sessionStarted" -> TaskEvent.SessionStarted(
                providerSessionId = obj.str("providerSessionId").orEmpty(),
                models = obj["models"]?.takeIf { it !is JsonNull }?.let {
                    json.decodeFromJsonElement(ListSerializer(ModelInfo.serializer()), it)
                } ?: emptyList(),
                modes = obj["modes"]?.takeIf { it !is JsonNull }?.let {
                    json.decodeFromJsonElement(ListSerializer(ModeInfo.serializer()), it)
                } ?: emptyList(),
                currentModel = obj.str("currentModel"),
                currentMode = obj.str("currentMode"),
            )

            "turnStarted" -> TaskEvent.TurnStarted(
                turnId = obj.str("turnId").orEmpty(),
                content = obj["content"]?.takeIf { it !is JsonNull }?.let {
                    json.decodeFromJsonElement(ListSerializer(ContentBlockSerializer), it)
                } ?: emptyList(),
            )

            "turnCompleted" -> TaskEvent.TurnCompleted(
                turnId = obj.str("turnId").orEmpty(),
                stopReason = obj["stopReason"]?.takeIf { it !is JsonNull }?.let {
                    runCatching { json.decodeFromJsonElement(StopReason.serializer(), it) }
                        .getOrDefault(StopReason.EndTurn)
                } ?: StopReason.EndTurn,
                usage = obj["usage"]?.takeIf { it !is JsonNull }?.let {
                    json.decodeFromJsonElement(TokenUsage.serializer(), it)
                },
                durationMs = obj.longOrNull("durationMs") ?: 0L,
            )

            "messageDelta" -> TaskEvent.MessageDelta(
                itemId = obj.str("itemId").orEmpty(),
                text = obj.str("text").orEmpty(),
            )

            "messageDone" -> TaskEvent.MessageDone(
                itemId = obj.str("itemId").orEmpty(),
            )

            "reasoningDelta" -> TaskEvent.ReasoningDelta(
                itemId = obj.str("itemId").orEmpty(),
                text = obj.str("text").orEmpty(),
            )

            "reasoningDone" -> TaskEvent.ReasoningDone(
                itemId = obj.str("itemId").orEmpty(),
                durationMs = obj.longOrNull("durationMs"),
            )

            "toolCallStarted" -> TaskEvent.ToolCallStarted(
                itemId = obj.str("itemId").orEmpty(),
                kind = obj["kind"]?.takeIf { it !is JsonNull }?.let {
                    runCatching { json.decodeFromJsonElement(ToolKind.serializer(), it) }
                        .getOrDefault(ToolKind.Other)
                } ?: ToolKind.Other,
                title = obj.str("title").orEmpty(),
                input = obj["input"]?.takeIf { it !is JsonNull },
                locations = obj["locations"]?.takeIf { it !is JsonNull }?.let {
                    json.decodeFromJsonElement(ListSerializer(FileLocation.serializer()), it)
                } ?: emptyList(),
            )

            "toolCallUpdated" -> TaskEvent.ToolCallUpdated(
                itemId = obj.str("itemId").orEmpty(),
                status = obj["status"]?.takeIf { it !is JsonNull }?.let {
                    runCatching { json.decodeFromJsonElement(ToolStatus.serializer(), it) }
                        .getOrDefault(ToolStatus.InProgress)
                } ?: ToolStatus.InProgress,
                title = obj.str("title"),
                output = obj["output"]?.takeIf { it !is JsonNull }?.let {
                    json.decodeFromJsonElement(ToolOutputSerializer, it)
                },
                locations = obj["locations"]?.takeIf { it !is JsonNull }?.let {
                    json.decodeFromJsonElement(ListSerializer(FileLocation.serializer()), it)
                },
            )

            "fileChanged" -> TaskEvent.FileChanged(
                itemId = obj.str("itemId").orEmpty(),
                path = obj.str("path").orEmpty(),
                change = obj["change"]?.takeIf { it !is JsonNull }?.let {
                    json.decodeFromJsonElement(FileChangeKindSerializer, it)
                } ?: FileChangeKind.Modified,
                unifiedDiff = obj.str("unifiedDiff"),
            )

            "planUpdated" -> TaskEvent.PlanUpdated(
                entries = obj["entries"]?.takeIf { it !is JsonNull }?.let {
                    json.decodeFromJsonElement(ListSerializer(PlanEntry.serializer()), it)
                } ?: emptyList(),
            )

            "questionRequested" -> json.decodeFromJsonElement(TaskEvent.QuestionRequested.serializer(), obj)
            "questionResolved" -> json.decodeFromJsonElement(TaskEvent.QuestionResolved.serializer(), obj)
            "permissionRequested" -> TaskEvent.PermissionRequested(
                requestId = obj.str("requestId").orEmpty(),
                itemId = obj.str("itemId"),
                title = obj.str("title").orEmpty(),
                detail = obj.str("detail"),
                options = obj["options"]?.takeIf { it !is JsonNull }?.let {
                    json.decodeFromJsonElement(ListSerializer(PermissionOption.serializer()), it)
                } ?: emptyList(),
            )

            "permissionResolved" -> TaskEvent.PermissionResolved(
                requestId = obj.str("requestId").orEmpty(),
                optionId = obj.str("optionId").orEmpty(),
                byPolicy = obj.boolOrNull("byPolicy") ?: false,
            )

            "modelChanged" -> TaskEvent.ModelChanged(
                model = obj.str("model").orEmpty(),
            )

            "modeChanged" -> TaskEvent.ModeChanged(
                mode = obj.str("mode").orEmpty(),
            )

            "commandsAvailable" -> TaskEvent.CommandsAvailable(
                commands = obj["commands"]?.takeIf { it !is JsonNull }?.let {
                    json.decodeFromJsonElement(ListSerializer(SlashCommand.serializer()), it)
                } ?: emptyList(),
            )

            "titleSuggested" -> TaskEvent.TitleSuggested(
                title = obj.str("title").orEmpty(),
            )

            "usageUpdated" -> TaskEvent.UsageUpdated(
                usage = obj["usage"]?.takeIf { it !is JsonNull }?.let {
                    json.decodeFromJsonElement(ProviderUsage.serializer(), it)
                } ?: ProviderUsage(),
            )

            "contextUpdated" -> TaskEvent.ContextUpdated(
                usedTokens = obj.longOrNull("usedTokens") ?: 0L,
                contextWindow = obj.longOrNull("contextWindow") ?: 0L,
                instructionsTokens = obj.longOrNull("instructionsTokens"),
                lastUsage = obj["lastUsage"]?.takeIf { it !is JsonNull }?.let {
                    json.decodeFromJsonElement(TokenUsage.serializer(), it)
                },
            )

            "error" -> TaskEvent.Error(
                message = obj.str("message").orEmpty(),
                recoverable = obj.boolOrNull("recoverable") ?: true,
                raw = obj.str("raw"),
            )

            "notice" -> TaskEvent.Notice(
                level = obj["level"]?.takeIf { it !is JsonNull }?.let {
                    runCatching { json.decodeFromJsonElement(NoticeLevel.serializer(), it) }
                        .getOrDefault(NoticeLevel.Info)
                } ?: NoticeLevel.Info,
                message = obj.str("message").orEmpty(),
            )

            else -> TaskEvent.Unknown(
                rawType = type,
                rawPayload = obj,
            )
        }
    }
}

private fun JsonObject.str(key: String): String? {
    val elem = this[key] ?: return null
    if (elem is JsonNull) return null
    return (elem as? JsonPrimitive)?.content
}

private fun JsonObject.longOrNull(key: String): Long? {
    val elem = this[key] ?: return null
    if (elem is JsonNull) return null
    return (elem as? JsonPrimitive)?.longOrNull
}

private fun JsonObject.boolOrNull(key: String): Boolean? {
    val elem = this[key] ?: return null
    if (elem is JsonNull) return null
    return (elem as? JsonPrimitive)?.booleanOrNull
}
