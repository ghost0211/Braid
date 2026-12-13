package com.braid.android.ui.screens

import org.junit.Assert.*
import org.junit.Test

class ScreenModelsTest {
    @Test
    fun hostIsolationAndLabels() {
        assertTrue(providerMatchesHost("codex", null))
        assertFalse(providerMatchesHost("ssh:a:codex", null))
        assertTrue(providerMatchesHost("ssh:a:codex", "a"))
        assertFalse(providerMatchesHost("ssh:ab:codex", "a"))
        assertFalse(providerMatchesHost("agy", "a"))
        assertNull(sshLabel("ssh://01M97EB0C39YBN3GB0MGPJND1H/repo"))
        assertEquals("SSH · lab", sshLabel("ssh://user@lab:22/path"))
    }

    @Test
    fun hunkNumbersResetAndSkipMetadata() {
        val diff = "--- a\n+++ b\n@@ -2,2 +5,2 @@\n same\n-old\n+new\n@@ -42 +50 @@ f\n-x\n+y"
        assertEquals(
            listOf(null to null, null to null, null to null, 2 to 5, 3 to null, null to 6,
                null to null, 42 to null, null to 50),
            numberedDiff(diff).map { it.old to it.new },
        )
    }
}
