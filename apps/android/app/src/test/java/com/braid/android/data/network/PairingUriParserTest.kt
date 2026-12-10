package com.braid.android.data.network

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PairingUriParserTest {

    @Test
    fun parse_validContractExampleUri() {
        val uri = "braid://pair?v=1&url=http%3A%2F%2F100.88.12.34%3A7433&code=7K9M-2P4X-8Q3R-5T6W&host=Workstation-Win11"
        val parsed = PairingUriParser.parse(uri).getOrThrow()

        assertEquals("1", parsed.version)
        assertEquals("http://100.88.12.34:7433", parsed.baseUrl)
        assertEquals("7K9M-2P4X-8Q3R-5T6W", parsed.code)
        assertEquals("Workstation-Win11", parsed.hostName)
    }

    @Test
    fun parse_supportsHttpsTrailingSlashAndEncodedChineseHostName() {
        val uri = "  braid://pair?v=1&url=https%3A%2F%2Fdev.tail123.ts.net%2F&code=ABCD-1234&host=%E5%B7%A5%E4%BD%9C%E7%AB%99%20Win11  "
        val parsed = PairingUriParser.parse(uri).getOrThrow()

        assertEquals("https://dev.tail123.ts.net", parsed.baseUrl)
        assertEquals("ABCD-1234", parsed.code)
        assertEquals("工作站 Win11", parsed.hostName)
    }

    @Test
    fun parse_allowsMissingOptionalHost() {
        val uri = "braid://pair?v=1&url=http%3A%2F%2F100.64.0.10%3A7433&code=PAIR-CODE-99"
        val parsed = PairingUriParser.parse(uri).getOrThrow()

        assertEquals("http://100.64.0.10:7433", parsed.baseUrl)
        assertEquals("PAIR-CODE-99", parsed.code)
        assertNull(parsed.hostName)
    }

    @Test
    fun parse_rejectsInvalidSchemeVersionOrMissingParams() {
        assertTrue(
            PairingUriParser.parse("https://pair?v=1&url=http%3A%2F%2F100.64.0.1%3A7433&code=ABC")
                .exceptionOrNull() is PairingUriParseException.InvalidSchemeOrHost,
        )
        assertTrue(
            PairingUriParser.parse("braid://other?v=1&url=http%3A%2F%2F100.64.0.1%3A7433&code=ABC")
                .exceptionOrNull() is PairingUriParseException.InvalidSchemeOrHost,
        )
        assertTrue(
            PairingUriParser.parse("braid://pair?v=2&url=http%3A%2F%2F100.64.0.1%3A7433&code=ABC")
                .exceptionOrNull() is PairingUriParseException.UnsupportedVersion,
        )
        assertTrue(
            PairingUriParser.parse("braid://pair?url=http%3A%2F%2F100.64.0.1%3A7433&code=ABC")
                .exceptionOrNull() is PairingUriParseException.UnsupportedVersion,
        )
        assertTrue(
            PairingUriParser.parse("braid://pair?v=1&code=ABC")
                .exceptionOrNull() is PairingUriParseException.MissingParameter,
        )
        assertTrue(
            PairingUriParser.parse("braid://pair?v=1&url=http%3A%2F%2F100.64.0.1%3A7433")
                .exceptionOrNull() is PairingUriParseException.MissingParameter,
        )
        assertTrue(
            PairingUriParser.parse("braid://pair?v=1&url=ftp%3A%2F%2F100.64.0.1%3A7433&code=ABC")
                .exceptionOrNull() is PairingUriParseException.InvalidBaseUrl,
        )
        assertTrue(
            PairingUriParser.parse("braid://pair?v=1&url=http%3A%2F%2F100.64.0.1%3A7433%3Ftoken%3Dbad&code=ABC")
                .exceptionOrNull() is PairingUriParseException.InvalidBaseUrl,
        )
    }

    @Test
    fun normalizeBaseUrl_stripsTrailingSlashAndValidatesScheme() {
        assertEquals("http://100.88.12.34:7433", PairingUriParser.normalizeBaseUrl(" http://100.88.12.34:7433/// ").getOrThrow())
        assertTrue(PairingUriParser.normalizeBaseUrl("100.88.12.34:7433").isFailure)
        assertTrue(PairingUriParser.normalizeBaseUrl("").isFailure)
    }
}
