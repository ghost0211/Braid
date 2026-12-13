package com.braid.android.ui.theme

import androidx.compose.runtime.Immutable
import androidx.compose.ui.graphics.Color

/**
 * Semantic color palette mirrored 1:1 from Braid desktop `apps/desktop/src/styles/tokens.css`.
 */
@Immutable
data class BraidColors(
    val bgApp: Color,
    val bgPanel: Color,
    val bgElevated: Color,
    val bgSubtle: Color,
    val border: Color,
    val borderStrong: Color,
    val textPrimary: Color,
    val textSecondary: Color,
    val textTertiary: Color,
    val accent: Color,
    val remoteHost: Color,
    val textOnAccent: Color,
    val bgSend: Color,
    val textOnSend: Color,
    val statusRunning: Color,
    val statusApproval: Color,
    val statusDone: Color,
    val statusError: Color,
    val diffAddBg: Color,
    val diffDelBg: Color,
    val bgCode: Color,
    val textCode: Color,
    val providerAgy: Color,
    val providerCodex: Color,
    val providerClaude: Color,
    val providerOpenCode: Color,
    val providerPi: Color,
    val providerAcp: Color,
)

val DarkBraidColors = BraidColors(
    bgApp = Color(0xFF111316),
    bgPanel = Color(0xFF1A1C20),
    bgElevated = Color(0xFF21242A),
    bgSubtle = Color(0xFF242830),
    border = Color(0xFF272B33),
    borderStrong = Color(0xFF373D48),
    textPrimary = Color(0xFFECEEF1),
    textSecondary = Color(0xFF9BA3B0),
    textTertiary = Color(0xFF6D7583),
    accent = Color(0xFF6E8CFF),
    remoteHost = Color(0xFF58D5BD),
    textOnAccent = Color(0xFF0F1115),
    bgSend = Color(0xFFECEEF1),
    textOnSend = Color(0xFF111316),
    statusRunning = Color(0xFF6E8CFF),
    statusApproval = Color(0xFFF5A524),
    statusDone = Color(0xFF3FB950),
    statusError = Color(0xFFF04B4B),
    diffAddBg = Color(0x263FB950),
    diffDelBg = Color(0x26F04B4B),
    bgCode = Color(0xFF121418),
    textCode = Color(0xFFD0D7DE),
    providerAgy = Color(0xFF4F8BFF),
    providerCodex = Color(0xFF10A37F),
    providerClaude = Color(0xFFD97757),
    providerOpenCode = Color(0xFF22C1DC),
    providerPi = Color(0xFFE0A82E),
    providerAcp = Color(0xFFA78BFA),
)

val LightBraidColors = BraidColors(
    bgApp = Color(0xFFF6F8F7),
    bgPanel = Color(0xFFFFFFFF),
    bgElevated = Color(0xFFFFFFFF),
    bgSubtle = Color(0xFFF3F5F4),
    border = Color(0xFFE5EAE7),
    borderStrong = Color(0xFFD3DBD7),
    textPrimary = Color(0xFF1A1D1C),
    textSecondary = Color(0xFF5D6562),
    textTertiary = Color(0xFF8D9692),
    accent = Color(0xFF315EFB),
    remoteHost = Color(0xFF007565),
    textOnAccent = Color(0xFFFFFFFF),
    bgSend = Color(0xFF262928),
    textOnSend = Color(0xFFFFFFFF),
    statusRunning = Color(0xFF315EFB),
    statusApproval = Color(0xFFD48806),
    statusDone = Color(0xFF1F883D),
    statusError = Color(0xFFCF222E),
    diffAddBg = Color(0xFFE6FFEC),
    diffDelBg = Color(0xFFFFEBE9),
    bgCode = Color(0xFFF6F8F7),
    textCode = Color(0xFF1A1D1C),
    providerAgy = Color(0xFF315EFB),
    providerCodex = Color(0xFF10A37F),
    providerClaude = Color(0xFFD97757),
    providerOpenCode = Color(0xFF0891B2),
    providerPi = Color(0xFFC78B12),
    providerAcp = Color(0xFF7C3AED),
)

fun BraidColors.providerColor(providerId: String): Color {
    val normalized = providerId.lowercase()
    return when {
        normalized.contains("agy") -> providerAgy
        normalized.contains("codex") -> providerCodex
        normalized.contains("claude") -> providerClaude
        normalized.contains("opencode") -> providerOpenCode
        normalized.contains(":pi") || normalized == "pi" -> providerPi
        normalized.contains("acp") -> providerAcp
        else -> accent
    }
}
