package com.braid.android.data.protocol

import kotlinx.serialization.ExperimentalSerializationApi
import kotlinx.serialization.json.Json

/**
 * Canonical JSON configuration aligned with `docs/contracts/remote-gateway-v1.md` §3.1.
 */
@OptIn(ExperimentalSerializationApi::class)
val BraidJson: Json = Json {
    ignoreUnknownKeys = true
    explicitNulls = false
    isLenient = false
    encodeDefaults = true
}

/**
 * JSON encoder variant that keeps explicit `null` values for endpoints where `null`
 * carries semantic meaning (for example `POST /api/v1/tasks/{taskId}/effort` with `{"effort":null}`).
 */
@OptIn(ExperimentalSerializationApi::class)
val BraidJsonExplicitNulls: Json = Json {
    ignoreUnknownKeys = true
    explicitNulls = true
    isLenient = false
    encodeDefaults = true
}
