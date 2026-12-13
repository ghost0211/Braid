package com.braid.android.data.storage

import com.braid.android.domain.ConversationDensity
import android.content.Context
import android.content.SharedPreferences

enum class GatewayMode {
    REMOTE,
    MOCK,
}

enum class ThemePreference {
    SYSTEM,
    LIGHT,
    DARK,
}

data class GatewaySessionConfig(
    val baseUrl: String,
    val hostName: String,
    val deviceId: String,
    val deviceName: String,
    val serverVersion: String,
    val protocolVersion: String,
)

data class AppPreferences(
    val density: ConversationDensity = ConversationDensity.COMPACT,
    val mode: GatewayMode = GatewayMode.REMOTE,
    val theme: ThemePreference = ThemePreference.SYSTEM,
    val keepAliveEnabled: Boolean = false,
    val notificationsEnabled: Boolean = true,
)

/**
 * Abstraction for secure gateway credential persistence and local app preferences.
 */
interface GatewayStorage {
    fun saveCredentials(config: GatewaySessionConfig, accessToken: String)
    fun loadSessionConfig(): GatewaySessionConfig?
    fun loadAccessToken(): String?
    fun clearCredentials()

    fun loadPreferences(): AppPreferences
    fun savePreferences(preferences: AppPreferences)
}

/**
 * Production storage persisting `accessToken` encrypted via [AndroidKeystoreCryptoBox]
 * in private SharedPreferences. Token values are never logged.
 */
class AndroidGatewayStorage(
    context: Context,
    private val cryptoBox: CryptoBox = AndroidKeystoreCryptoBox(),
) : GatewayStorage {

    private val authPrefs: SharedPreferences =
        context.applicationContext.getSharedPreferences(AUTH_PREFS_NAME, Context.MODE_PRIVATE)
    private val appPrefs: SharedPreferences =
        context.applicationContext.getSharedPreferences(APP_PREFS_NAME, Context.MODE_PRIVATE)

    override fun saveCredentials(config: GatewaySessionConfig, accessToken: String) {
        val encrypted = cryptoBox.encrypt(accessToken)
        authPrefs.edit()
            .putString(KEY_TOKEN_ENC, encrypted)
            .putString(KEY_BASE_URL, config.baseUrl)
            .putString(KEY_HOST_NAME, config.hostName)
            .putString(KEY_DEVICE_ID, config.deviceId)
            .putString(KEY_DEVICE_NAME, config.deviceName)
            .putString(KEY_SERVER_VERSION, config.serverVersion)
            .putString(KEY_PROTOCOL_VERSION, config.protocolVersion)
            .apply()
    }

    override fun loadSessionConfig(): GatewaySessionConfig? {
        val baseUrl = authPrefs.getString(KEY_BASE_URL, null)?.takeIf { it.isNotBlank() } ?: return null
        val deviceId = authPrefs.getString(KEY_DEVICE_ID, null)?.takeIf { it.isNotBlank() } ?: return null
        return GatewaySessionConfig(
            baseUrl = baseUrl,
            hostName = authPrefs.getString(KEY_HOST_NAME, null).orEmpty().ifBlank { baseUrl },
            deviceId = deviceId,
            deviceName = authPrefs.getString(KEY_DEVICE_NAME, null).orEmpty(),
            serverVersion = authPrefs.getString(KEY_SERVER_VERSION, null).orEmpty(),
            protocolVersion = authPrefs.getString(KEY_PROTOCOL_VERSION, null).orEmpty().ifBlank { "1" },
        )
    }

    override fun loadAccessToken(): String? {
        val encrypted = authPrefs.getString(KEY_TOKEN_ENC, null)?.takeIf { it.isNotBlank() } ?: return null
        return runCatching { cryptoBox.decrypt(encrypted) }.getOrNull()
    }

    override fun clearCredentials() {
        authPrefs.edit().clear().apply()
    }

    override fun loadPreferences(): AppPreferences {
        val mode = appPrefs.getString(KEY_MODE, null)
            ?.let { runCatching { GatewayMode.valueOf(it) }.getOrNull() }
            ?: GatewayMode.REMOTE
        val theme = appPrefs.getString(KEY_THEME, null)
            ?.let { runCatching { ThemePreference.valueOf(it) }.getOrNull() }
            ?: ThemePreference.SYSTEM
        return AppPreferences(
            mode = mode,
            density = ConversationDensity.entries.find { it.name == appPrefs.getString("density", null) }
                ?: ConversationDensity.COMPACT,
            theme = theme,
            keepAliveEnabled = appPrefs.getBoolean(KEY_KEEP_ALIVE, false),
            notificationsEnabled = appPrefs.getBoolean(KEY_NOTIFICATIONS, true),
        )
    }

    override fun savePreferences(preferences: AppPreferences) {
        appPrefs.edit()
            .putString(KEY_MODE, preferences.mode.name)
            .putString("density", preferences.density.name)
            .putString(KEY_THEME, preferences.theme.name)
            .putBoolean(KEY_KEEP_ALIVE, preferences.keepAliveEnabled)
            .putBoolean(KEY_NOTIFICATIONS, preferences.notificationsEnabled)
            .apply()
    }

    companion object {
        private const val AUTH_PREFS_NAME = "braid_secure_auth"
        private const val APP_PREFS_NAME = "braid_app_prefs"

        private const val KEY_TOKEN_ENC = "access_token_enc"
        private const val KEY_BASE_URL = "base_url"
        private const val KEY_HOST_NAME = "host_name"
        private const val KEY_DEVICE_ID = "device_id"
        private const val KEY_DEVICE_NAME = "device_name"
        private const val KEY_SERVER_VERSION = "server_version"
        private const val KEY_PROTOCOL_VERSION = "protocol_version"

        private const val KEY_MODE = "gateway_mode"
        private const val KEY_THEME = "theme_preference"
        private const val KEY_KEEP_ALIVE = "keep_alive_enabled"
        private const val KEY_NOTIFICATIONS = "notifications_enabled"
    }
}
