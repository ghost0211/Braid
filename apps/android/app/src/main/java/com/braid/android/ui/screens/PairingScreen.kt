package com.braid.android.ui.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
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
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.CheckCircle
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.QrCodeScanner
import androidx.compose.material.icons.filled.Warning
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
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
import com.braid.android.ui.PairingUiState
import com.braid.android.ui.components.QrScannerDialog
import com.braid.android.ui.theme.BraidTheme

@Composable
fun PairingScreen(
    state: PairingUiState,
    onUrlChange: (String) -> Unit,
    onCodeChange: (String) -> Unit,
    onDeviceNameChange: (String) -> Unit,
    onApplyPairingUri: (String) -> Boolean,
    onCheckHost: () -> Unit,
    onSubmitPairing: () -> Unit,
    onLaunchMockDemo: () -> Unit,
) {
    val colors = BraidTheme.colors
    var showQrScanner by remember { mutableStateOf(false) }
    var pasteUriText by remember { mutableStateOf("") }

    if (showQrScanner) {
        QrScannerDialog(
            onQrScanned = { raw ->
                showQrScanner = false
                pasteUriText = raw
                onApplyPairingUri(raw)
            },
            onDismiss = { showQrScanner = false },
        )
    }

    Scaffold(
        containerColor = colors.bgApp,
    ) { innerPadding ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding)
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 20.dp, vertical = 20.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            // Header
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(
                    text = "BRAID",
                    color = colors.accent,
                    fontSize = 12.sp,
                    fontFamily = FontFamily.Monospace,
                    fontWeight = FontWeight.Bold,
                    letterSpacing = 2.sp,
                )
                Text(
                    text = stringResource(R.string.pairing_title),
                    color = colors.textPrimary,
                    fontSize = 24.sp,
                    fontWeight = FontWeight.SemiBold,
                )
                Text(
                    text = stringResource(R.string.pairing_subtitle),
                    color = colors.textSecondary,
                    fontSize = 14.sp,
                    lineHeight = 20.sp,
                )
            }

            if (state.revokedNotice) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(10.dp))
                        .background(colors.statusError.copy(alpha = 0.14f))
                        .border(1.dp, colors.statusError.copy(alpha = 0.4f), RoundedCornerShape(10.dp))
                        .padding(12.dp),
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Icon(
                        imageVector = Icons.Default.Warning,
                        contentDescription = null,
                        tint = colors.statusError,
                        modifier = Modifier.size(20.dp),
                    )
                    Text(
                        text = stringResource(R.string.pairing_revoked_banner),
                        color = colors.textPrimary,
                        fontSize = 13.sp,
                    )
                }
            }

            // Prominent Built-in Mock Demo card
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(12.dp))
                    .background(colors.bgPanel)
                    .border(1.dp, colors.accent.copy(alpha = 0.45f), RoundedCornerShape(12.dp))
                    .padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Icon(
                        imageVector = Icons.Default.PlayArrow,
                        contentDescription = null,
                        tint = colors.accent,
                        modifier = Modifier.size(20.dp),
                    )
                    Text(
                        text = stringResource(R.string.pairing_mock_title),
                        color = colors.textPrimary,
                        fontSize = 15.sp,
                        fontWeight = FontWeight.SemiBold,
                    )
                }
                Text(
                    text = stringResource(R.string.pairing_mock_desc),
                    color = colors.textSecondary,
                    fontSize = 13.sp,
                    lineHeight = 19.sp,
                )
                Button(
                    onClick = onLaunchMockDemo,
                    enabled = !state.isPairing,
                    modifier = Modifier.fillMaxWidth(),
                    colors = ButtonDefaults.buttonColors(
                        containerColor = colors.accent,
                        contentColor = colors.textOnAccent,
                    ),
                ) {
                    Text(stringResource(R.string.pairing_mock_action))
                }
            }

            // QR Scan + Paste URI Section
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(12.dp))
                    .background(colors.bgPanel)
                    .border(1.dp, colors.border, RoundedCornerShape(12.dp))
                    .padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                OutlinedButton(
                    onClick = { showQrScanner = true },
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Icon(
                        imageVector = Icons.Default.QrCodeScanner,
                        contentDescription = null,
                        modifier = Modifier.size(18.dp),
                    )
                    Spacer(modifier = Modifier.size(8.dp))
                    Text(stringResource(R.string.pairing_scan_qr))
                }

                OutlinedTextField(
                    value = pasteUriText,
                    onValueChange = { pasteUriText = it },
                    label = { Text(stringResource(R.string.pairing_paste_uri_label)) },
                    placeholder = { Text(stringResource(R.string.pairing_paste_uri_hint)) },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )

                if (pasteUriText.isNotBlank()) {
                    OutlinedButton(
                        onClick = { onApplyPairingUri(pasteUriText) },
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Text(stringResource(R.string.pairing_parse_uri))
                    }
                }
            }

            // Host confirmation banner when parsed or health-checked
            val displayHost = state.checkedHealth?.hostName ?: state.hostHint
            if (!displayHost.isNullOrBlank() && state.urlInput.isNotBlank()) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(10.dp))
                        .background(colors.statusDone.copy(alpha = 0.12f))
                        .border(1.dp, colors.statusDone.copy(alpha = 0.35f), RoundedCornerShape(10.dp))
                        .padding(12.dp),
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Icon(
                        imageVector = Icons.Default.CheckCircle,
                        contentDescription = null,
                        tint = colors.statusDone,
                        modifier = Modifier.size(20.dp),
                    )
                    Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        Text(
                            text = "${stringResource(R.string.pairing_confirm_host_title)}: $displayHost",
                            color = colors.textPrimary,
                            fontSize = 13.sp,
                            fontWeight = FontWeight.SemiBold,
                        )
                        Text(
                            text = buildString {
                                append(state.urlInput)
                                state.checkedHealth?.let {
                                    append(" · v${it.serverVersion} (proto v${it.protocolVersion})")
                                }
                            },
                            color = colors.textSecondary,
                            fontSize = 12.sp,
                            fontFamily = FontFamily.Monospace,
                        )
                    }
                }
            }

            // Manual Connection Form
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(12.dp))
                    .background(colors.bgPanel)
                    .border(1.dp, colors.border, RoundedCornerShape(12.dp))
                    .padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Text(
                    text = stringResource(R.string.pairing_manual_section),
                    color = colors.textPrimary,
                    fontSize = 15.sp,
                    fontWeight = FontWeight.SemiBold,
                )

                OutlinedTextField(
                    value = state.urlInput,
                    onValueChange = onUrlChange,
                    label = { Text(stringResource(R.string.pairing_url_label)) },
                    placeholder = { Text(stringResource(R.string.pairing_url_hint)) },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )

                OutlinedTextField(
                    value = state.codeInput,
                    onValueChange = onCodeChange,
                    label = { Text(stringResource(R.string.pairing_code_label)) },
                    placeholder = { Text(stringResource(R.string.pairing_code_hint)) },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )

                OutlinedTextField(
                    value = state.deviceNameInput,
                    onValueChange = onDeviceNameChange,
                    label = { Text(stringResource(R.string.pairing_device_label)) },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )

                if (!state.error.isNullOrBlank()) {
                    Text(
                        text = state.error,
                        color = colors.statusError,
                        fontSize = 13.sp,
                    )
                }

                HorizontalDivider(color = colors.border)

                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    OutlinedButton(
                        onClick = onCheckHost,
                        enabled = !state.isCheckingHealth && !state.isPairing && state.urlInput.isNotBlank(),
                        modifier = Modifier.weight(1f),
                    ) {
                        if (state.isCheckingHealth) {
                            CircularProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp)
                        } else {
                            Text(stringResource(R.string.pairing_check_host))
                        }
                    }

                    Button(
                        onClick = onSubmitPairing,
                        enabled = !state.isPairing && state.urlInput.isNotBlank() && state.codeInput.isNotBlank(),
                        modifier = Modifier.weight(1f),
                        colors = ButtonDefaults.buttonColors(
                            containerColor = colors.bgSend,
                            contentColor = colors.textOnSend,
                        ),
                    ) {
                        if (state.isPairing) {
                            CircularProgressIndicator(
                                modifier = Modifier.size(16.dp),
                                strokeWidth = 2.dp,
                                color = colors.textOnSend,
                            )
                        } else {
                            Text(stringResource(R.string.pairing_pair_connect))
                        }
                    }
                }
            }

            Spacer(modifier = Modifier.height(12.dp))
        }
    }
}
