package com.braid.android.ui.screens

import com.braid.android.domain.ConversationDensity
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.braid.android.R
import com.braid.android.data.storage.AppPreferences
import com.braid.android.data.storage.GatewayMode
import com.braid.android.data.storage.GatewaySessionConfig
import com.braid.android.data.storage.ThemePreference
import com.braid.android.domain.ConnectionState
import com.braid.android.ui.DiagnosticsUiState
import com.braid.android.ui.components.ConnectionStatusPill
import com.braid.android.ui.theme.BraidTheme

@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
fun SettingsScreen(
    preferences: AppPreferences,
    sessionConfig: GatewaySessionConfig?,
    connectionState: ConnectionState,
    diagnostics: DiagnosticsUiState,
    onDensity: (ConversationDensity) -> Unit,
    onSelectTheme: (ThemePreference) -> Unit,
    onToggleKeepAlive: (Boolean) -> Unit,
    onToggleNotifications: (Boolean) -> Unit,
    onSwitchToMock: () -> Unit,
    onSwitchToRemote: () -> Unit,
    onOpenPairing: () -> Unit,
    onRunDiagnostics: () -> Unit,
    onUnpair: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = BraidTheme.colors
    var showUnpairDialog by remember { mutableStateOf(false) }

    if (showUnpairDialog) {
        AlertDialog(
            onDismissRequest = { showUnpairDialog = false },
            containerColor = colors.bgPanel,
            title = {
                Text(
                    text = stringResource(R.string.settings_unpair_confirm_title),
                    color = colors.textPrimary,
                )
            },
            text = {
                Text(
                    text = stringResource(R.string.settings_unpair_confirm_msg),
                    color = colors.textSecondary,
                )
            },
            confirmButton = {
                Button(
                    onClick = {
                        showUnpairDialog = false
                        onUnpair()
                    },
                    colors = ButtonDefaults.buttonColors(
                        containerColor = colors.statusError,
                        contentColor = colors.textOnAccent,
                    ),
                ) {
                    Text(stringResource(R.string.action_confirm))
                }
            },
            dismissButton = {
                TextButton(onClick = { showUnpairDialog = false }) {
                    Text(stringResource(R.string.action_cancel))
                }
            },
        )
    }

    Scaffold(
        modifier = modifier,
        containerColor = colors.bgApp,
        topBar = {
            TopAppBar(
                colors = TopAppBarDefaults.topAppBarColors(
                    containerColor = colors.bgApp,
                    titleContentColor = colors.textPrimary,
                ),
                title = {
                    Text(
                        text = stringResource(R.string.settings_title),
                        fontSize = 20.sp,
                        fontWeight = FontWeight.SemiBold,
                    )
                },
            )
        },
    ) { innerPadding ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding)
                .verticalScroll(rememberScrollState())
                .padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            // Connection summary card
            SettingsCard(title = stringResource(R.string.settings_connection_section)) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        text = if (preferences.mode == GatewayMode.MOCK) {
                            "Mock-Workstation"
                        } else {
                            sessionConfig?.hostName ?: "-"
                        },
                        color = colors.textPrimary,
                        fontSize = 15.sp,
                        fontWeight = FontWeight.SemiBold,
                    )
                    ConnectionStatusPill(state = connectionState)
                }

                if (preferences.mode == GatewayMode.REMOTE && sessionConfig != null) {
                    KeyValueRow(stringResource(R.string.settings_url), sessionConfig.baseUrl)
                    KeyValueRow(stringResource(R.string.settings_device), sessionConfig.deviceName)
                    KeyValueRow(
                        stringResource(R.string.settings_server_version),
                        "v${sessionConfig.serverVersion} (proto v${sessionConfig.protocolVersion})",
                    )
                }

                HorizontalDivider(color = colors.border)

                OutlinedButton(
                    onClick = onRunDiagnostics,
                    enabled = !diagnostics.isRunning,
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    if (diagnostics.isRunning) {
                        CircularProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp)
                        Spacer(modifier = Modifier.size(8.dp))
                        Text(stringResource(R.string.settings_diagnostics_running))
                    } else {
                        Text(stringResource(R.string.settings_diagnostics))
                    }
                }

                diagnostics.result?.let { me ->
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(8.dp))
                            .background(colors.statusDone.copy(alpha = 0.10f))
                            .padding(10.dp),
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        Text(
                            text = "OK · ${me.hostName} (${diagnostics.latencyMs ?: 0}ms) · v${me.serverVersion}",
                            color = colors.statusDone,
                            fontSize = 12.sp,
                            fontFamily = FontFamily.Monospace,
                            fontWeight = FontWeight.SemiBold,
                        )
                        if (me.capabilities.isNotEmpty()) {
                            FlowRow(
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                                verticalArrangement = Arrangement.spacedBy(4.dp),
                            ) {
                                me.capabilities.forEach { cap ->
                                    Text(
                                        text = cap,
                                        color = colors.textSecondary,
                                        fontSize = 11.sp,
                                        fontFamily = FontFamily.Monospace,
                                        modifier = Modifier
                                            .clip(RoundedCornerShape(4.dp))
                                            .background(colors.bgSubtle)
                                            .padding(horizontal = 6.dp, vertical = 2.dp),
                                    )
                                }
                            }
                        }
                    }
                }

                diagnostics.error?.let { err ->
                    Text(text = err, color = colors.statusError, fontSize = 12.sp)
                }
            }

            // Mode switching card
            SettingsCard(title = stringResource(R.string.settings_mode_section)) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    FilterChip(
                        selected = preferences.mode == GatewayMode.MOCK,
                        onClick = onSwitchToMock,
                        label = { Text(stringResource(R.string.settings_mode_mock), fontSize = 12.sp) },
                    )
                    FilterChip(
                        selected = preferences.mode == GatewayMode.REMOTE,
                        onClick = onSwitchToRemote,
                        label = { Text(stringResource(R.string.settings_mode_remote), fontSize = 12.sp) },
                    )
                }
                OutlinedButton(
                    onClick = onOpenPairing,
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Text(stringResource(R.string.settings_pair_new_host))
                }
            }

            // Appearance card
            SettingsCard(title = stringResource(R.string.settings_appearance_section)) {
                Text(stringResource(R.string.density_title), color = colors.textSecondary)
                Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    ConversationDensity.entries.forEach { density ->
                        val name = when (density) {
                            ConversationDensity.COMPACT -> R.string.density_compact
                            ConversationDensity.BALANCED -> R.string.density_balanced
                            ConversationDensity.DETAILED -> R.string.density_detailed
                        }
                        FilterChip(preferences.density == density, { onDensity(density) },
                            label = { Text(stringResource(name), fontSize = 12.sp) })
                    }
                }
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    FilterChip(
                        selected = preferences.theme == ThemePreference.SYSTEM,
                        onClick = { onSelectTheme(ThemePreference.SYSTEM) },
                        label = { Text(stringResource(R.string.settings_theme_system), fontSize = 12.sp) },
                    )
                    FilterChip(
                        selected = preferences.theme == ThemePreference.LIGHT,
                        onClick = { onSelectTheme(ThemePreference.LIGHT) },
                        label = { Text(stringResource(R.string.settings_theme_light), fontSize = 12.sp) },
                    )
                    FilterChip(
                        selected = preferences.theme == ThemePreference.DARK,
                        onClick = { onSelectTheme(ThemePreference.DARK) },
                        label = { Text(stringResource(R.string.settings_theme_dark), fontSize = 12.sp) },
                    )
                }
            }

            // Background & Notifications
            SettingsCard(title = stringResource(R.string.settings_background_section)) {
                ToggleRow(
                    title = stringResource(R.string.settings_keep_alive),
                    description = stringResource(R.string.settings_keep_alive_desc),
                    checked = preferences.keepAliveEnabled,
                    onCheckedChange = onToggleKeepAlive,
                )
                HorizontalDivider(color = colors.border)
                ToggleRow(
                    title = stringResource(R.string.settings_notifications),
                    description = stringResource(R.string.settings_notifications_desc),
                    checked = preferences.notificationsEnabled,
                    onCheckedChange = onToggleNotifications,
                )
            }

            // Unpair & Sign Out
            if (sessionConfig != null || preferences.mode == GatewayMode.MOCK) {
                OutlinedButton(
                    onClick = { showUnpairDialog = true },
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Text(
                        text = stringResource(R.string.settings_unpair),
                        color = colors.statusError,
                    )
                }
            }

            Spacer(modifier = Modifier.height(16.dp))
        }
    }
}

@Composable
private fun SettingsCard(
    title: String,
    content: @Composable () -> Unit,
) {
    val colors = BraidTheme.colors
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(12.dp))
            .background(colors.bgPanel)
            .border(1.dp, colors.border, RoundedCornerShape(12.dp))
            .padding(14.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Text(
            text = title,
            color = colors.textSecondary,
            fontSize = 12.sp,
            fontWeight = FontWeight.SemiBold,
        )
        content()
    }
}

@Composable
private fun KeyValueRow(label: String, value: String) {
    val colors = BraidTheme.colors
    Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.SpaceBetween,
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(text = label, color = colors.textTertiary, fontSize = 12.sp)
        Text(
            text = value,
            color = colors.textSecondary,
            fontSize = 12.sp,
            fontFamily = FontFamily.Monospace,
        )
    }
}

@Composable
private fun ToggleRow(
    title: String,
    description: String,
    checked: Boolean,
    onCheckedChange: (Boolean) -> Unit,
) {
    val colors = BraidTheme.colors
    Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Column(
            modifier = Modifier.weight(1f),
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            Text(text = title, color = colors.textPrimary, fontSize = 14.sp, fontWeight = FontWeight.Medium)
            Text(text = description, color = colors.textSecondary, fontSize = 12.sp, lineHeight = 17.sp)
        }
        Switch(checked = checked, onCheckedChange = onCheckedChange)
    }
}
