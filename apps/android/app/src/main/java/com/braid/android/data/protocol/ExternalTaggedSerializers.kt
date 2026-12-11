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
import kotlinx.serialization.json.int
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put

/**
 * Inclusive 1-based line range serialized as a 2-element JSON array `[start, end]`
 * to match Rust `Option<(u32, u32)>`.
 */
data class LineRange(
    val start: Int,
    val end: Int,
)

/**
 * One block of content in a prompt.
 *
 * Wire format strictly follows Rust Serde externally tagged enum:
 * - `{"text":{"text":"..."}}`
 * - `{"image":{"mimeType":"image/png","dataBase64":"..."}}`
 * - `{"fileRef":{"path":"src/App.tsx","range":[10,25]}}`
 */
@Serializable(with = ContentBlockSerializer::class)
sealed interface ContentBlock {
    data class Text(val text: String) : ContentBlock

    data class Image(
        val mimeType: String,
        val dataBase64: String,
    ) : ContentBlock

    data class FileRef(
        val path: String,
        val range: LineRange? = null,
    ) : ContentBlock

    data class Unknown(
        val rawTag: String,
        val rawPayload: JsonObject? = null,
    ) : ContentBlock
}

object ContentBlockSerializer : KSerializer<ContentBlock> {
    override val descriptor: SerialDescriptor = buildClassSerialDescriptor("ContentBlock")

    override fun serialize(encoder: Encoder, value: ContentBlock) {
        val jsonEncoder = encoder as? JsonEncoder
            ?: throw SerializationException("ContentBlockSerializer only supports JSON")
        val element = when (value) {
            is ContentBlock.Text -> buildJsonObject {
                put(
                    "text",
                    buildJsonObject {
                        put("text", value.text)
                    },
                )
            }

            is ContentBlock.Image -> buildJsonObject {
                put(
                    "image",
                    buildJsonObject {
                        put("mimeType", value.mimeType)
                        put("dataBase64", value.dataBase64)
                    },
                )
            }

            is ContentBlock.FileRef -> buildJsonObject {
                put(
                    "fileRef",
                    buildJsonObject {
                        put("path", value.path)
                        if (value.range != null) {
                            put(
                                "range",
                                JsonArray(
                                    listOf(
                                        JsonPrimitive(value.range.start),
                                        JsonPrimitive(value.range.end),
                                    ),
                                ),
                            )
                        } else {
                            put("range", JsonNull)
                        }
                    },
                )
            }

            is ContentBlock.Unknown -> buildJsonObject {
                put(value.rawTag, value.rawPayload ?: buildJsonObject {})
            }
        }
        jsonEncoder.encodeJsonElement(element)
    }

    override fun deserialize(decoder: Decoder): ContentBlock {
        val jsonDecoder = decoder as? JsonDecoder
            ?: throw SerializationException("ContentBlockSerializer only supports JSON")
        val obj = jsonDecoder.decodeJsonElement().jsonObject
        val entry = obj.entries.firstOrNull()
            ?: throw SerializationException("Empty ContentBlock JSON object")
        val tag = entry.key
        val payload = entry.value.jsonObject
        return when (tag) {
            "text" -> ContentBlock.Text(
                text = payload["text"]?.jsonPrimitive?.content.orEmpty(),
            )

            "image" -> ContentBlock.Image(
                mimeType = payload["mimeType"]?.jsonPrimitive?.content.orEmpty(),
                dataBase64 = payload["dataBase64"]?.jsonPrimitive?.content.orEmpty(),
            )

            "fileRef" -> {
                val rangeElem = payload["range"]
                val range = if (rangeElem != null && rangeElem !is JsonNull) {
                    val arr = rangeElem.jsonArray
                    if (arr.size >= 2) {
                        LineRange(arr[0].jsonPrimitive.int, arr[1].jsonPrimitive.int)
                    } else {
                        null
                    }
                } else {
                    null
                }
                ContentBlock.FileRef(
                    path = payload["path"]?.jsonPrimitive?.content.orEmpty(),
                    range = range,
                )
            }

            else -> ContentBlock.Unknown(rawTag = tag, rawPayload = payload)
        }
    }
}

/**
 * Output emitted by a tool call.
 *
 * Wire format strictly follows Rust Serde externally tagged enum:
 * - `{"text":{"text":"..."}}`
 * - `{"terminal":{"output":"...","exitCode":0}}`
 * - `{"diff":{"path":"...","unifiedDiff":"..."}}`
 */
@Serializable(with = ToolOutputSerializer::class)
sealed interface ToolOutput {
    data class Text(val text: String) : ToolOutput

    data class Terminal(
        val output: String,
        val exitCode: Int? = null,
    ) : ToolOutput

    data class Diff(
        val path: String,
        val unifiedDiff: String,
    ) : ToolOutput

    data class Unknown(
        val rawTag: String,
        val rawPayload: JsonObject? = null,
    ) : ToolOutput
}

object ToolOutputSerializer : KSerializer<ToolOutput> {
    override val descriptor: SerialDescriptor = buildClassSerialDescriptor("ToolOutput")

    override fun serialize(encoder: Encoder, value: ToolOutput) {
        val jsonEncoder = encoder as? JsonEncoder
            ?: throw SerializationException("ToolOutputSerializer only supports JSON")
        val element = when (value) {
            is ToolOutput.Text -> buildJsonObject {
                put(
                    "text",
                    buildJsonObject {
                        put("text", value.text)
                    },
                )
            }

            is ToolOutput.Terminal -> buildJsonObject {
                put(
                    "terminal",
                    buildJsonObject {
                        put("output", value.output)
                        if (value.exitCode != null) {
                            put("exitCode", value.exitCode)
                        } else {
                            put("exitCode", JsonNull)
                        }
                    },
                )
            }

            is ToolOutput.Diff -> buildJsonObject {
                put(
                    "diff",
                    buildJsonObject {
                        put("path", value.path)
                        put("unifiedDiff", value.unifiedDiff)
                    },
                )
            }

            is ToolOutput.Unknown -> buildJsonObject {
                put(value.rawTag, value.rawPayload ?: buildJsonObject {})
            }
        }
        jsonEncoder.encodeJsonElement(element)
    }

    override fun deserialize(decoder: Decoder): ToolOutput {
        val jsonDecoder = decoder as? JsonDecoder
            ?: throw SerializationException("ToolOutputSerializer only supports JSON")
        val obj = jsonDecoder.decodeJsonElement().jsonObject
        val entry = obj.entries.firstOrNull()
            ?: throw SerializationException("Empty ToolOutput JSON object")
        val tag = entry.key
        val payload = entry.value.jsonObject
        return when (tag) {
            "text" -> ToolOutput.Text(
                text = payload["text"]?.jsonPrimitive?.content.orEmpty(),
            )

            "terminal" -> {
                val exitElem = payload["exitCode"]
                val exitCode = if (exitElem != null && exitElem !is JsonNull) {
                    exitElem.jsonPrimitive.intOrNull
                } else {
                    null
                }
                ToolOutput.Terminal(
                    output = payload["output"]?.jsonPrimitive?.content.orEmpty(),
                    exitCode = exitCode,
                )
            }

            "diff" -> ToolOutput.Diff(
                path = payload["path"]?.jsonPrimitive?.content.orEmpty(),
                unifiedDiff = payload["unifiedDiff"]?.jsonPrimitive?.content.orEmpty(),
            )

            else -> ToolOutput.Unknown(rawTag = tag, rawPayload = payload)
        }
    }
}

/**
 * Kind of change to a worktree file.
 *
 * Wire format strictly follows Rust Serde externally tagged enum:
 * - `"added"`
 * - `"modified"`
 * - `"deleted"`
 * - `{"renamed":{"from":"old.rs"}}`
 */
@Serializable(with = FileChangeKindSerializer::class)
sealed interface FileChangeKind {
    data object Added : FileChangeKind
    data object Modified : FileChangeKind
    data object Deleted : FileChangeKind
    data class Renamed(val from: String) : FileChangeKind
}

object FileChangeKindSerializer : KSerializer<FileChangeKind> {
    override val descriptor: SerialDescriptor = buildClassSerialDescriptor("FileChangeKind")

    override fun serialize(encoder: Encoder, value: FileChangeKind) {
        val jsonEncoder = encoder as? JsonEncoder
            ?: throw SerializationException("FileChangeKindSerializer only supports JSON")
        val element = when (value) {
            FileChangeKind.Added -> JsonPrimitive("added")
            FileChangeKind.Modified -> JsonPrimitive("modified")
            FileChangeKind.Deleted -> JsonPrimitive("deleted")
            is FileChangeKind.Renamed -> buildJsonObject {
                put(
                    "renamed",
                    buildJsonObject {
                        put("from", value.from)
                    },
                )
            }
        }
        jsonEncoder.encodeJsonElement(element)
    }

    override fun deserialize(decoder: Decoder): FileChangeKind {
        val jsonDecoder = decoder as? JsonDecoder
            ?: throw SerializationException("FileChangeKindSerializer only supports JSON")
        val elem = jsonDecoder.decodeJsonElement()
        if (elem is JsonPrimitive && elem.isString) {
            return when (elem.content) {
                "added" -> FileChangeKind.Added
                "modified" -> FileChangeKind.Modified
                "deleted" -> FileChangeKind.Deleted
                else -> FileChangeKind.Modified
            }
        }
        val obj = elem.jsonObject
        val renamed = obj["renamed"]?.jsonObject
        if (renamed != null) {
            return FileChangeKind.Renamed(
                from = renamed["from"]?.jsonPrimitive?.content.orEmpty(),
            )
        }
        throw SerializationException("Unexpected FileChangeKind JSON: $elem")
    }
}
