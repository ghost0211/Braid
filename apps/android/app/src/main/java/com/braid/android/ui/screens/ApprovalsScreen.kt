package com.braid.android.ui.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.OpenInNew
import androidx.compose.material.icons.filled.CheckCircle
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.braid.android.R
import com.braid.android.data.protocol.PendingApproval
import com.braid.android.data.protocol.PendingQuestion
import com.braid.android.data.protocol.PermissionKind
import com.braid.android.data.protocol.QuestionAnswer
import com.braid.android.ui.components.ProviderChip
import com.braid.android.ui.components.QuestionCard
import com.braid.android.ui.components.formatRelativeTime
import com.braid.android.ui.theme.BraidTheme

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ApprovalsScreen(
    approvals: List<PendingApproval>,
    questions: List<PendingQuestion>,
    error: String?,
    onAnswer: (String, String, List<QuestionAnswer>, Boolean) -> Unit,
    submittingIds: Set<String>,
    onRespond: (taskId: String, requestId: String, optionId: String) -> Unit,
    onOpenTask: (String) -> Unit,
    onRefresh: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = BraidTheme.colors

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
                        text = stringResource(R.string.approvals_title),
                        fontSize = 20.sp,
                        fontWeight = FontWeight.SemiBold,
                    )
                },
                actions = {
                    IconButton(onClick = onRefresh) {
                        Icon(
                            imageVector = Icons.Default.Refresh,
                            contentDescription = stringResource(R.string.tasks_refresh),
                            tint = colors.textSecondary,
                        )
                    }
                },
            )
        },
    ) { innerPadding ->
        if (approvals.isEmpty() && questions.isEmpty()) {
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .padding(innerPadding)
                    .padding(32.dp),
                contentAlignment = Alignment.Center,
            ) {
                Column(
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Icon(
                        imageVector = Icons.Default.CheckCircle,
                        contentDescription = null,
                        tint = colors.statusDone,
                        modifier = Modifier.size(40.dp),
                    )
                    Text(
                        text = stringResource(R.string.approvals_empty_title),
                        color = colors.textPrimary,
                        fontSize = 16.sp,
                        fontWeight = FontWeight.SemiBold,
                    )
                    Text(
                        text = stringResource(R.string.approvals_empty_desc),
                        color = colors.textSecondary,
                        fontSize = 13.sp,
                    )
                }
            }
        } else {
            LazyColumn(
                modifier = Modifier
                    .fillMaxSize()
                    .padding(innerPadding),
                contentPadding = PaddingValues(16.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                if (error != null) item { Text(error, color = colors.statusError) }
                items(questions, key = { "q/${it.taskId}/${it.requestId}" }) { q ->
                    Column {
                        androidx.compose.material3.TextButton(onClick = { onOpenTask(q.taskId) }) {
                            Text(q.taskTitle + " · " + stringResource(R.string.approvals_open_conversation))
                        }
                        val card = com.braid.android.domain.TranscriptItem.QuestionCard(
                            q.requestId, 0, q.itemId, null, q.title, q.mode, q.questions, ts = q.requestedAt,
                        )
                        QuestionCard(card, "${q.taskId}/${q.requestId}" in submittingIds) { answers, dismissed ->
                            onAnswer(q.taskId, q.requestId, answers, dismissed)
                        }
                    }
                }
                items(approvals, key = { it.requestId }) { approval ->
                    ApprovalInboxCard(
                        approval = approval,
                        isSubmitting = submittingIds.contains(approval.requestId),
                        onRespond = { optionId -> onRespond(approval.taskId, approval.requestId, optionId) },
                        onOpenTask = { onOpenTask(approval.taskId) },
                    )
                }
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun ApprovalInboxCard(
    approval: PendingApproval,
    isSubmitting: Boolean,
    onRespond: (String) -> Unit,
    onOpenTask: () -> Unit,
) {
    val colors = BraidTheme.colors
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(12.dp))
            .background(colors.bgPanel)
            .border(1.dp, colors.statusApproval.copy(alpha = 0.5f), RoundedCornerShape(12.dp))
            .padding(14.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        // Header: Provider + Task title + timestamp
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            ProviderChip(providerId = approval.provider)
            Text(
                text = approval.taskTitle,
                color = colors.textSecondary,
                fontSize = 12.sp,
                modifier = Modifier.weight(1f),
                maxLines = 1,
            )
            Text(
                text = formatRelativeTime(approval.requestedAt),
                color = colors.textTertiary,
                fontSize = 11.sp,
                fontFamily = FontFamily.Monospace,
            )
        }

        // Request title
        Text(
            text = approval.title,
            color = colors.textPrimary,
            fontSize = 15.sp,
            fontWeight = FontWeight.SemiBold,
        )

        // Monospace detail box
        if (!approval.detail.isNullOrBlank()) {
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(8.dp))
                    .background(colors.bgCode)
                    .border(1.dp, colors.border, RoundedCornerShape(8.dp))
                    .padding(10.dp),
            ) {
                Text(
                    text = approval.detail,
                    color = colors.textCode,
                    fontSize = 12.sp,
                    lineHeight = 17.sp,
                    fontFamily = FontFamily.Monospace,
                )
            }
        }

        // Action buttons
        FlowRow(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            approval.options.forEach { option ->
                val isAllow = option.kind == PermissionKind.AllowOnce || option.kind == PermissionKind.AllowAlways
                if (isAllow) {
                    Button(
                        onClick = { onRespond(option.id) },
                        enabled = !isSubmitting,
                        colors = ButtonDefaults.buttonColors(
                            containerColor = if (option.kind == PermissionKind.AllowOnce) colors.statusDone else colors.accent,
                            contentColor = colors.textOnAccent,
                        ),
                    ) {
                        if (isSubmitting) {
                            CircularProgressIndicator(
                                modifier = Modifier.size(14.dp),
                                strokeWidth = 2.dp,
                                color = colors.textOnAccent,
                            )
                            Spacer(modifier = Modifier.size(6.dp))
                        }
                        Text(option.label, fontSize = 13.sp)
                    }
                } else {
                    OutlinedButton(
                        onClick = { onRespond(option.id) },
                        enabled = !isSubmitting,
                    ) {
                        Text(option.label, color = colors.statusError, fontSize = 13.sp)
                    }
                }
            }
        }

        // Jump to conversation
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.End,
        ) {
            TextButton(onClick = onOpenTask) {
                Text(stringResource(R.string.approvals_open_conversation), fontSize = 12.sp)
                Spacer(modifier = Modifier.size(4.dp))
                Icon(
                    imageVector = Icons.AutoMirrored.Filled.OpenInNew,
                    contentDescription = null,
                    modifier = Modifier.size(14.dp),
                )
            }
        }
    }
}
