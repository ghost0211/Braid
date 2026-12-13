package com.braid.android.ui.screens

import com.braid.android.data.protocol.ProviderInfo
import com.braid.android.data.protocol.ProviderStatus
import com.braid.android.data.protocol.Workspace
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
        assertEquals("lab", sshLabel("ssh://user@lab:22/path"))
    }

    @Test
    fun localAndRemoteProjectsHaveIndependentGroupsAndReadableLabels() {
        val local = Workspace("w", "Braid", "D:/Braid")
        val ssh = local.copy(sshHostId = "host", path = "/repo")
        val remote = projectGroup("w", ssh, "agy")
        assertNull(projectGroup("w", local, "agy").hostId)
        assertEquals("host", remote.hostId)
        assertNotEquals(projectGroup("__scratch__", null, "agy"),
            projectGroup("__scratch__", null, "ssh:host:agy"))
        val providers = listOf(
            ProviderInfo("ssh:host2:agy", "Agent · other", ProviderStatus.Ready),
            ProviderInfo("ssh:host:agy", "Agent · 实验机", ProviderStatus.Ready),
        )
        assertEquals("实验机", hostName(remote, ssh, providers))
        assertNull(hostName(remote, ssh, listOf(providers.last().copy(displayName = "Agent · 01M97EB0C39YBN3GB0MGPJND1H"))))
        assertEquals("lab", sshLabel("ssh://user@lab/中文 项目"))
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
