package com.braid.android.ui.theme

import android.app.Activity
import android.content.Context
import android.content.ContextWrapper
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.sp
import androidx.core.view.WindowCompat
import com.braid.android.data.storage.ThemePreference

val LocalBraidColors = staticCompositionLocalOf { DarkBraidColors }

object BraidTheme {
    val colors: BraidColors
        @Composable
        get() = LocalBraidColors.current
}

private val BraidTypography = Typography(
    titleLarge = TextStyle(
        fontSize = 20.sp,
        lineHeight = 26.sp,
        fontWeight = FontWeight.SemiBold,
    ),
    titleMedium = TextStyle(
        fontSize = 16.sp,
        lineHeight = 22.sp,
        fontWeight = FontWeight.SemiBold,
    ),
    titleSmall = TextStyle(
        fontSize = 14.sp,
        lineHeight = 20.sp,
        fontWeight = FontWeight.SemiBold,
    ),
    bodyLarge = TextStyle(
        fontSize = 15.sp,
        lineHeight = 22.sp,
        fontWeight = FontWeight.Normal,
    ),
    bodyMedium = TextStyle(
        fontSize = 14.sp,
        lineHeight = 21.sp,
        fontWeight = FontWeight.Normal,
    ),
    bodySmall = TextStyle(
        fontSize = 12.sp,
        lineHeight = 17.sp,
        fontWeight = FontWeight.Normal,
    ),
    labelMedium = TextStyle(
        fontSize = 12.sp,
        lineHeight = 16.sp,
        fontWeight = FontWeight.Medium,
    ),
    labelSmall = TextStyle(
        fontSize = 11.sp,
        lineHeight = 14.sp,
        fontWeight = FontWeight.Medium,
        fontFamily = FontFamily.Monospace,
    ),
)

@Composable
fun BraidTheme(
    themePreference: ThemePreference = ThemePreference.SYSTEM,
    content: @Composable () -> Unit,
) {
    val darkTheme = when (themePreference) {
        ThemePreference.SYSTEM -> isSystemInDarkTheme()
        ThemePreference.DARK -> true
        ThemePreference.LIGHT -> false
    }

    val braidColors = if (darkTheme) DarkBraidColors else LightBraidColors
    val accentTint = braidColors.accent.copy(alpha = if (darkTheme) 0.22f else 0.14f)
    val materialScheme = if (darkTheme) {
        darkColorScheme(
            primary = braidColors.accent,
            onPrimary = braidColors.textOnAccent,
            primaryContainer = accentTint,
            onPrimaryContainer = braidColors.accent,
            secondary = braidColors.accent,
            onSecondary = braidColors.textOnAccent,
            secondaryContainer = accentTint,
            onSecondaryContainer = braidColors.accent,
            background = braidColors.bgApp,
            onBackground = braidColors.textPrimary,
            surface = braidColors.bgPanel,
            onSurface = braidColors.textPrimary,
            surfaceVariant = braidColors.bgSubtle,
            onSurfaceVariant = braidColors.textSecondary,
            surfaceContainerLowest = braidColors.bgApp,
            surfaceContainerLow = braidColors.bgPanel,
            surfaceContainer = braidColors.bgPanel,
            surfaceContainerHigh = braidColors.bgElevated,
            surfaceContainerHighest = braidColors.bgSubtle,
            outline = braidColors.border,
            outlineVariant = braidColors.borderStrong,
            error = braidColors.statusError,
            onError = braidColors.textOnAccent,
        )
    } else {
        lightColorScheme(
            primary = braidColors.accent,
            onPrimary = braidColors.textOnAccent,
            primaryContainer = accentTint,
            onPrimaryContainer = braidColors.accent,
            secondary = braidColors.accent,
            onSecondary = braidColors.textOnAccent,
            secondaryContainer = accentTint,
            onSecondaryContainer = braidColors.accent,
            background = braidColors.bgApp,
            onBackground = braidColors.textPrimary,
            surface = braidColors.bgPanel,
            onSurface = braidColors.textPrimary,
            surfaceVariant = braidColors.bgSubtle,
            onSurfaceVariant = braidColors.textSecondary,
            surfaceContainerLowest = braidColors.bgPanel,
            surfaceContainerLow = braidColors.bgPanel,
            surfaceContainer = braidColors.bgSubtle,
            surfaceContainerHigh = braidColors.bgElevated,
            surfaceContainerHighest = braidColors.bgSubtle,
            outline = braidColors.border,
            outlineVariant = braidColors.borderStrong,
            error = braidColors.statusError,
            onError = braidColors.textOnAccent,
        )
    }

    val view = LocalView.current
    if (!view.isInEditMode) {
        SideEffect {
            val window = view.context.findActivity()?.window ?: return@SideEffect
            WindowCompat.getInsetsController(window, view).apply {
                isAppearanceLightStatusBars = !darkTheme
                isAppearanceLightNavigationBars = !darkTheme
            }
        }
    }

    CompositionLocalProvider(LocalBraidColors provides braidColors) {
        MaterialTheme(
            colorScheme = materialScheme,
            typography = BraidTypography,
            content = content,
        )
    }
}

private tailrec fun Context.findActivity(): Activity? = when (this) {
    is Activity -> this
    is ContextWrapper -> baseContext.findActivity()
    else -> null
}
