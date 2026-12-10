package com.braid.android.data.network

import java.net.URI
import java.net.URLDecoder
import java.nio.charset.StandardCharsets

/**
 * Parsed payload from a `braid://pair?v=1&url=...&code=...&host=...` pairing URI.
 */
data class PairingUriPayload(
    val version: String,
    val baseUrl: String,
    val code: String,
    val hostName: String?,
)

sealed class PairingUriParseException(message: String) : IllegalArgumentException(message) {
    class InvalidSchemeOrHost(message: String) : PairingUriParseException(message)
    class UnsupportedVersion(val version: String?) :
        PairingUriParseException("Unsupported pairing URI version: ${version ?: "<missing>"}")

    class MissingParameter(val paramName: String) :
        PairingUriParseException("Missing required pairing parameter: $paramName")

    class InvalidBaseUrl(message: String) : PairingUriParseException(message)
}

/**
 * Pure-Kotlin parser for `docs/contracts/remote-gateway-v1.md` §2.1 pairing URIs.
 */
object PairingUriParser {
    const val SUPPORTED_VERSION = "1"

    fun parse(rawUri: String): Result<PairingUriPayload> = runCatching {
        val trimmed = rawUri.trim()
        if (trimmed.isEmpty()) {
            throw PairingUriParseException.InvalidSchemeOrHost("Pairing URI is empty")
        }

        val uri = try {
            URI(trimmed)
        } catch (e: Exception) {
            throw PairingUriParseException.InvalidSchemeOrHost("Malformed pairing URI: ${e.message}")
        }

        if (!uri.scheme.equals("braid", ignoreCase = true) || !uri.host.equals("pair", ignoreCase = true)) {
            throw PairingUriParseException.InvalidSchemeOrHost(
                "Expected braid://pair URI, got ${uri.scheme}://${uri.host}",
            )
        }

        val params = parseQueryParams(uri.rawQuery.orEmpty())
        val version = params["v"]?.trim()
        if (version != SUPPORTED_VERSION) {
            throw PairingUriParseException.UnsupportedVersion(version)
        }

        val rawUrl = params["url"]?.trim()?.takeIf { it.isNotEmpty() }
            ?: throw PairingUriParseException.MissingParameter("url")
        val normalizedUrl = normalizeBaseUrl(rawUrl).getOrThrow()

        val code = params["code"]?.trim()?.takeIf { it.isNotEmpty() }
            ?: throw PairingUriParseException.MissingParameter("code")

        val hostName = params["host"]?.trim()?.takeIf { it.isNotEmpty() }

        PairingUriPayload(
            version = version,
            baseUrl = normalizedUrl,
            code = code,
            hostName = hostName,
        )
    }

    /**
     * Validates and normalizes a gateway base URL (`http://` or `https://`, without trailing `/`).
     */
    fun normalizeBaseUrl(rawUrl: String): Result<String> = runCatching {
        val trimmed = rawUrl.trim().trimEnd('/')
        if (trimmed.isEmpty()) {
            throw PairingUriParseException.InvalidBaseUrl("Gateway URL cannot be empty")
        }
        val uri = try {
            URI(trimmed)
        } catch (e: Exception) {
            throw PairingUriParseException.InvalidBaseUrl("Invalid gateway URL: ${e.message}")
        }
        val scheme = uri.scheme?.lowercase()
        if (scheme != "http" && scheme != "https") {
            throw PairingUriParseException.InvalidBaseUrl(
                "Gateway URL must use http:// or https://",
            )
        }
        if (uri.host.isNullOrBlank()) {
            throw PairingUriParseException.InvalidBaseUrl("Gateway URL is missing a host")
        }
        if (!uri.rawQuery.isNullOrEmpty() || !uri.rawFragment.isNullOrEmpty()) {
            throw PairingUriParseException.InvalidBaseUrl(
                "Gateway base URL must not contain query parameters or fragments",
            )
        }
        trimmed
    }

    private fun parseQueryParams(rawQuery: String): Map<String, String> {
        if (rawQuery.isBlank()) return emptyMap()
        val result = LinkedHashMap<String, String>()
        for (pair in rawQuery.split('&')) {
            if (pair.isEmpty()) continue
            val idx = pair.indexOf('=')
            val rawKey = if (idx >= 0) pair.substring(0, idx) else pair
            val rawVal = if (idx >= 0) pair.substring(idx + 1) else ""
            val key = decodeComponent(rawKey)
            val value = decodeComponent(rawVal)
            if (key.isNotEmpty()) {
                result[key] = value
            }
        }
        return result
    }

    private fun decodeComponent(value: String): String =
        URLDecoder.decode(value.replace("+", "%2B"), StandardCharsets.UTF_8.name())
}
