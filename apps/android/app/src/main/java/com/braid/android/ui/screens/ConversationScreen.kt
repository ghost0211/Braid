package com.braid.android.ui.screens

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import android.util.Base64
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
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
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.Send
import androidx.compose.material.icons.filled.ArrowDownward
import androidx.compose.material.icons.filled.Build
import androidx.compose.material.icons.filled.CheckCircle
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Difference
import androidx.compose.material.icons.filled.ErrorOutline
import androidx.compose.material.icons.filled.ExpandLess
import androidx.compose.material.icons.filled.ExpandMore
import androidx.compose.material.icons.filled.Info
import androidx.compose.material.icons.filled.Photo
import androidx.compose.material.icons.filled.Psychology
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Stop
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SmallFloatingActionButton
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import com.braid.android.R
import com.braid.android.data.protocol.ContentBlock
import com.braid.android.data.protocol.Effort
import com.braid.android.data.protocol.FileChangeKind
import com.braid.android.data.protocol.ModelInfo
import com.braid.android.data.protocol.NoticeLevel
import com.braid.android.data.protocol.PermissionKind
import com.braid.android.data.protocol.PlanEntry
import com.braid.android.data.protocol.PlanStatus
import com.braid.android.data.protocol.QuestionAnswer
import com.braid.android.data.protocol.QuestionReplyMode
import com.braid.android.data.protocol.StopReason
import com.braid.android.data.protocol.TaskRecord
import com.braid.android.data.protocol.TaskStatus
import com.braid.android.data.protocol.ToolOutput
import com.braid.android.data.protocol.ToolStatus
import com.braid.android.domain.SessionRecovery
import com.braid.android.domain.sessionRecovery
import com.braid.android.domain.ConversationDensity
import com.braid.android.domain.ConversationRow
import com.braid.android.domain.TranscriptItem
import com.braid.android.domain.TranscriptState
import com.braid.android.domain.buildConversationRows
import com.braid.android.ui.components.ActivityGroupRow
import com.braid.android.ui.components.CopyButton
import com.braid.android.ui.components.MarkdownText
import com.braid.android.ui.components.QuestionCard
import com.braid.android.ui.components.TaskStatusDot
import com.braid.android.ui.components.formatCompactTokens
import com.braid.android.ui.components.formatDuration
import com.braid.android.ui.components.taskStatusLabel
import com.braid.android.ui.theme.BraidTheme
import java.io.ByteArrayOutputStream
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ConversationScreen(
    task: TaskRecord?,
    transcript: TranscriptState,
    taskId: String,
    pendingPrompt: Boolean,
    onAnswer: (String, String, List<QuestionAnswer>, Boolean) -> Unit,
    loading: Boolean,
    density: ConversationDensity,
    availableModels: List<ModelInfo>,
    supportsImages: Boolean,
    isSending: Boolean,
    submittingApprovals: Set<String>,
    errorMessage: String?,
    onBack: () -> Unit,
    onRefresh: () -> Unit,
    wide: Boolean = false,
    onOpenDiff: (String?) -> Unit,
    onCancel: () -> Unit,
    onRetry: () -> Unit,
    onSendPrompt: (List<ContentBlock>, onSent: () -> Unit) -> Unit,
    onRespondApproval: (requestId: String, optionId: String) -> Unit,
    onUpdateModelAndEffort: (model: String?, effort: Effort?) -> Unit,
) {
    val colors = BraidTheme.colors
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val listState = rememberLazyListState()

    var composerText by rememberSaveable(taskId) { mutableStateOf("") }
    var attachedImage by remember { mutableStateOf<ContentBlock.Image?>(null) }
    var showModelEffortSheet by remember { mutableStateOf(false) }

    val imagePicker = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.PickVisualMedia(),
    ) { uri: Uri? ->
        if (uri != null) {
            scope.launch {
                attachedImage = encodeImageAttachment(context, uri)
            }
        }
    }

    val recovery = task?.sessionRecovery(transcript) ?: SessionRecovery.NONE
    val sleeping = recovery == SessionRecovery.AUTO_RESUME
    val active = task?.status in setOf(TaskStatus.Running, TaskStatus.Starting, TaskStatus.AwaitingApproval)
    val rows = remember(transcript.items, density) { buildConversationRows(transcript.items, density) }
    val blockImage = pendingPrompt || transcript.items.any {
        it is TranscriptItem.QuestionCard && it.isPending && it.mode == QuestionReplyMode.PromptReply
    }
    val isNearBottom by remember { derivedStateOf { !listState.canScrollForward } }
    var stickyToBottom by rememberSaveable { mutableStateOf(true) }
    var seen by rememberSaveable { mutableStateOf(0) }
    LaunchedEffect(listState.isScrollInProgress, isNearBottom) {
        if (listState.isScrollInProgress || isNearBottom) stickyToBottom = isNearBottom
    }
    LaunchedEffect(transcript.lastSeq, rows.size, stickyToBottom) {
        if (stickyToBottom && rows.isNotEmpty()) {
            seen = transcript.items.size
            if (!listState.isScrollInProgress) listState.scrollToItem(rows.size)
        }
    }

    val modelsList = remember(availableModels, transcript.availableModels) {
        availableModels.ifEmpty { transcript.availableModels }
    }

    if (showModelEffortSheet && task != null) {
        ModelEffortBottomSheet(
            currentModel = transcript.currentModel ?: task.model,
            currentEffort = task.effort,
            models = modelsList,
            onDismiss = { showModelEffortSheet = false },
            onApply = { model, effort ->
                showModelEffortSheet = false
                onUpdateModelAndEffort(model, effort)
            },
        )
    }

    Scaffold(
        containerColor = colors.bgApp,
        topBar = {
            TopAppBar(
                colors = TopAppBarDefaults.topAppBarColors(
                    containerColor = colors.bgApp,
                    titleContentColor = colors.textPrimary,
                ),
                navigationIcon = {
                    if (!wide) IconButton(onClick = onBack) {
                        Icon(
                            imageVector = Icons.AutoMirrored.Filled.ArrowBack,
                            contentDescription = stringResource(R.string.action_back),
                            tint = colors.textPrimary,
                        )
                    }
                },
                title = {
                    Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        Text(
                            text = task?.title ?: stringResource(R.string.conversation_title),
                            fontSize = 15.sp,
                            fontWeight = FontWeight.SemiBold,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        if (task != null) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                TaskStatusDot(status = task.status, sleeping = sleeping)
                                Text(
                                    text = buildString {
                                        append(if (sleeping) stringResource(R.string.task_status_sleeping) else taskStatusLabel(task.status))
                                        val m = transcript.currentModel ?: task.model
                                        if (!m.isNullOrBlank()) append(" · $m")
                                    },
                                    color = colors.textSecondary,
                                    fontSize = 11.sp,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                        }
                    }
                },
                actions = {
                    IconButton(onClick = onRefresh) {
                        Icon(Icons.Default.Refresh, stringResource(R.string.tasks_refresh), tint = colors.textSecondary)
                    }
                    // Diff entry with changed files count
                    Row(
                        modifier = Modifier
                            .clip(RoundedCornerShape(8.dp))
                            .clickable { onOpenDiff(null) }
                            .padding(horizontal = 8.dp, vertical = 6.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        Icon(
                            imageVector = Icons.Default.Difference,
                            contentDescription = stringResource(R.string.conversation_diff),
                            tint = colors.textSecondary,
                            modifier = Modifier.size(18.dp),
                        )
                        val filesCount = task?.diffStats?.files ?: 0
                        if (filesCount > 0) {
                            Text(
                                text = filesCount.toString(),
                                color = colors.accent,
                                fontSize = 12.sp,
                                fontFamily = FontFamily.Monospace,
                                fontWeight = FontWeight.SemiBold,
                            )
                        }
                    }

                },
            )
        },
        bottomBar = {
            ComposerBar(
                text = composerText,
                sleeping = sleeping,
                onTextChange = { composerText = it },
                supportsImages = supportsImages && !blockImage && !loading,
                blockImage = blockImage,
                image = attachedImage,
                controls = {
                    Row(Modifier.fillMaxWidth().padding(horizontal = 10.dp),
                        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        val label = transcript.currentModel ?: task?.model ?: stringResource(R.string.new_task_model)
                        androidx.compose.material3.AssistChip(
                            onClick = { showModelEffortSheet = true },
                            modifier = Modifier.weight(1f, fill = false),
                            label = { Text(label + (task?.effort?.let { " · $it" } ?: ""), maxLines = 1, overflow = TextOverflow.Ellipsis) },
                        )
                        when {
                            task?.status == TaskStatus.Running || task?.status == TaskStatus.Starting ->
                                Button(onCancel, colors = ButtonDefaults.buttonColors(containerColor = colors.statusError)) {
                                    Icon(Icons.Default.Stop, null, Modifier.size(16.dp))
                                    Text(stringResource(R.string.conversation_cancel))
                                }
                            recovery == SessionRecovery.RECONNECT && !loading ->
                                OutlinedButton(onRetry, enabled = !isSending) { Text(stringResource(R.string.conversation_reconnect)) }
                            recovery == SessionRecovery.RETRY ->
                                OutlinedButton(onRetry, enabled = !isSending) { Text(stringResource(R.string.conversation_retry)) }
                            else -> Unit
                        }
                    }
                },
                onAttachImageClick = {
                    imagePicker.launch(
                        PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly),
                    )
                },
                onClearImage = { attachedImage = null },
                isSending = isSending || (loading && transcript.items.isEmpty()),
                onSend = {
                    val blocks = buildList {
                        attachedImage?.let { add(it) }
                        if (composerText.isNotBlank()) {
                            add(ContentBlock.Text(composerText.trim()))
                        }
                    }
                    if (blocks.isNotEmpty() && !(blockImage && attachedImage != null)) {
                        onSendPrompt(blocks) {
                            composerText = ""
                            attachedImage = null
                            stickyToBottom = true
                        }
                    }
                },
            )
        },
    ) { innerPadding ->
        Box(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding),
        ) {
            Column(modifier = Modifier.fillMaxSize()) {
                // Context usage bar
                transcript.contextUsage?.takeIf { it.contextWindow > 0 }?.let { ctx ->
                    val ratio = (ctx.usedTokens.toFloat() / ctx.contextWindow.toFloat()).coerceIn(0f, 1f)
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .background(colors.bgPanel)
                            .padding(horizontal = 16.dp, vertical = 6.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        LinearProgressIndicator(
                            progress = { ratio },
                            modifier = Modifier
                                .weight(1f)
                                .clip(RoundedCornerShape(4.dp)),
                            color = if (ratio > 0.85f) colors.statusApproval else colors.accent,
                            trackColor = colors.bgSubtle,
                        )
                        Text(
                            text = "${formatCompactTokens(ctx.usedTokens)} / ${formatCompactTokens(ctx.contextWindow)}",
                            color = colors.textTertiary,
                            fontSize = 11.sp,
                            fontFamily = FontFamily.Monospace,
                        )
                    }
                    HorizontalDivider(color = colors.border)
                }

                // Active Plan card
                if (transcript.activePlan.isNotEmpty()) {
                    PlanProgressCard(entries = transcript.activePlan)
                }

                if (!errorMessage.isNullOrBlank()) {
                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 16.dp, vertical = 6.dp)
                            .clip(RoundedCornerShape(8.dp))
                            .background(colors.statusError.copy(alpha = 0.14f))
                            .padding(10.dp),
                    ) {
                        Text(text = errorMessage, color = colors.statusError, fontSize = 12.sp)
                    }
                }

                if (transcript.items.isEmpty()) {
                    Box(
                        modifier = Modifier
                            .fillMaxSize()
                            .padding(32.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        if (loading) CircularProgressIndicator() else Text(
                            text = stringResource(R.string.conversation_empty),
                            color = colors.textSecondary,
                            fontSize = 14.sp,
                        )
                    }
                } else {
                    LazyColumn(
                        state = listState,
                        modifier = Modifier.fillMaxSize(),
                        contentPadding = PaddingValues(horizontal = 16.dp, vertical = 12.dp),
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        items(rows, key = { it.key }) { row ->
                            val render: @Composable (TranscriptItem) -> Unit = { item ->
                                when (item) {
                                    is TranscriptItem.UserTurn -> UserTurnBubble(item)
                                    is TranscriptItem.AssistantMessage -> AssistantMessageCard(item, active)
                                    is TranscriptItem.QuestionCard -> QuestionCard(item, "$taskId/${item.requestId}" in submittingApprovals) { answers, dismissed ->
                                        onAnswer(taskId, item.requestId, answers, dismissed)
                                    }
                                    is TranscriptItem.TurnFooter -> TurnFooter(item)
                                    is TranscriptItem.ReasoningBlock -> ReasoningCollapsibleCard(item, active)
                                    is TranscriptItem.ToolCallItem -> ToolCallCollapsibleCard(item)
                                    is TranscriptItem.FileChangeItem -> FileChangeCard(item) { onOpenDiff(item.path) }
                                    is TranscriptItem.PermissionCard -> InlinePermissionCard(
                                        card = item,
                                        isSubmitting = submittingApprovals.contains(item.requestId),
                                        onRespond = { optionId -> onRespondApproval(item.requestId, optionId) },
                                    )

                                    is TranscriptItem.ErrorBanner -> ErrorBannerCard(item)
                                    is TranscriptItem.NoticeBanner -> NoticeBannerCard(item)
                                }
                            }
                            when (row) {
                                is ConversationRow.SingleItem -> render(row.item)
                                is ConversationRow.ActivityGroup -> ActivityGroupRow(row.items, active, onOpenDiff, details = render)
                            }
                        }
                        item(key = "bottom-anchor") { Spacer(Modifier.height(4.dp)) }
                    }
                }
            }

            // Floating "Jump to bottom" button when user scrolled up
            if (!stickyToBottom && !isNearBottom && transcript.items.isNotEmpty()) {
                SmallFloatingActionButton(
                    onClick = {
                        stickyToBottom = true
                        scope.launch { listState.animateScrollToItem(rows.size) }
                    },
                    containerColor = colors.bgElevated,
                    contentColor = colors.textPrimary,
                    shape = CircleShape,
                    modifier = Modifier
                        .align(Alignment.BottomEnd)
                        .padding(16.dp)
                        .border(1.dp, colors.borderStrong, CircleShape),
                ) {
                    val unread = transcript.items.size - seen
                    androidx.compose.material3.BadgedBox(badge = {
                        if (unread > 0) androidx.compose.material3.Badge { Text(unread.toString()) }
                    }) {
                        Icon(Icons.Default.ArrowDownward, stringResource(R.string.conversation_jump_bottom))
                    }
                }
            }
        }
    }
}

@Composable
private fun PlanProgressCard(entries: List<PlanEntry>) {
    val colors = BraidTheme.colors
    var expanded by remember { mutableStateOf(false) }
    val completed = entries.count { it.status == PlanStatus.Completed }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .background(colors.bgPanel)
            .clickable { expanded = !expanded }
            .padding(horizontal = 16.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Text(
                text = stringResource(R.string.conversation_plan_title, completed, entries.size),
                color = colors.textPrimary,
                fontSize = 12.sp,
                fontWeight = FontWeight.SemiBold,
            )
            Icon(
                imageVector = if (expanded) Icons.Default.ExpandLess else Icons.Default.ExpandMore,
                contentDescription = null,
                tint = colors.textSecondary,
                modifier = Modifier.size(18.dp),
            )
        }
        LinearProgressIndicator(
            progress = { if (entries.isEmpty()) 0f else completed.toFloat() / entries.size.toFloat() },
            modifier = Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(4.dp)),
            color = colors.statusDone,
            trackColor = colors.bgSubtle,
        )
        if (expanded) {
            entries.forEach { step ->
                val prefix = when (step.status) {
                    PlanStatus.Completed -> "✓"
                    PlanStatus.InProgress -> "●"
                    PlanStatus.Pending -> "○"
                }
                val tint = when (step.status) {
                    PlanStatus.Completed -> colors.statusDone
                    PlanStatus.InProgress -> colors.statusRunning
                    PlanStatus.Pending -> colors.textTertiary
                }
                Row(
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalAlignment = Alignment.Top,
                ) {
                    Text(prefix, color = tint, fontSize = 12.sp, fontFamily = FontFamily.Monospace)
                    Text(step.content, color = colors.textSecondary, fontSize = 12.sp)
                }
            }
        }
    }
    HorizontalDivider(color = colors.border)
}

@Composable
private fun UserTurnBubble(item: TranscriptItem.UserTurn) {
    val colors = BraidTheme.colors
    Column(
        modifier = Modifier.fillMaxWidth(),
        horizontalAlignment = Alignment.End,
    ) {
        Column(
            modifier = Modifier
                .clip(RoundedCornerShape(12.dp))
                .background(colors.bgElevated)
                .border(1.dp, colors.borderStrong, RoundedCornerShape(12.dp))
                .padding(horizontal = 14.dp, vertical = 10.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            item.content.forEach { block ->
                when (block) {
                    is ContentBlock.Text -> Text(
                        text = block.text,
                        color = colors.textPrimary,
                        fontSize = 14.sp,
                        lineHeight = 20.sp,
                    )

                    is ContentBlock.Image -> Picture(block, 140)

                    is ContentBlock.FileRef -> {
                        val suffix = block.range?.let { ":L${it.start}-${it.end}" }.orEmpty()
                        Text(
                            text = "@${block.path}$suffix",
                            color = colors.accent,
                            fontSize = 12.sp,
                            fontFamily = FontFamily.Monospace,
                        )
                    }

                    is ContentBlock.Unknown -> Unit
                }
            }
            MessageActions(item.ts, item.content.mapNotNull {
                when (it) {
                    is ContentBlock.Text -> it.text
                    is ContentBlock.FileRef -> "@${it.path}"
                    else -> null
                }
            }.joinToString("\n"))
        }
    }
}

@Composable
private fun AssistantMessageCard(item: TranscriptItem.AssistantMessage, active: Boolean) {
    val colors = BraidTheme.colors
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(vertical = 2.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        MarkdownText(markdown = item.text)
        MessageActions(item.ts, item.text)
        if (active && !item.done) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                CircularProgressIndicator(
                    modifier = Modifier.size(12.dp),
                    strokeWidth = 1.5.dp,
                    color = colors.accent,
                )
                Text(
                    text = stringResource(R.string.conversation_streaming),
                    color = colors.textTertiary,
                    fontSize = 11.sp,
                )
            }
        }
    }
}

@Composable
private fun ReasoningCollapsibleCard(item: TranscriptItem.ReasoningBlock, active: Boolean) {
    val colors = BraidTheme.colors
    var expanded by remember { mutableStateOf(true) }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(8.dp))
            .background(colors.bgPanel)
            .border(1.dp, colors.border, RoundedCornerShape(8.dp))
            .clickable { expanded = !expanded }
            .padding(10.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Icon(
                imageVector = Icons.Default.Psychology,
                contentDescription = null,
                tint = colors.textTertiary,
                modifier = Modifier.size(16.dp),
            )
            Text(
                text = if (item.done && item.durationMs != null) {
                    stringResource(R.string.conversation_thought_for, formatDuration(item.durationMs))
                } else if (!active || item.done) {
                    stringResource(R.string.step_think)
                } else {
                    stringResource(R.string.conversation_thinking)
                },
                color = colors.textSecondary,
                fontSize = 12.sp,
                fontWeight = FontWeight.Medium,
                modifier = Modifier.weight(1f),
            )
            Icon(
                imageVector = if (expanded) Icons.Default.ExpandLess else Icons.Default.ExpandMore,
                contentDescription = null,
                tint = colors.textTertiary,
                modifier = Modifier.size(16.dp),
            )
        }
        if (expanded && item.text.isNotBlank()) {
            Text(
                text = item.text,
                color = colors.textSecondary,
                fontSize = 12.sp,
                lineHeight = 18.sp,
            )
        }
    }
}

@Composable
private fun ToolCallCollapsibleCard(item: TranscriptItem.ToolCallItem) {
    val colors = BraidTheme.colors
    var expanded by remember { mutableStateOf(true) }
    val statusColor = when (item.status) {
        ToolStatus.Completed -> colors.statusDone
        ToolStatus.Failed -> colors.statusError
        ToolStatus.InProgress, ToolStatus.Pending -> colors.statusRunning
    }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(8.dp))
            .background(colors.bgPanel)
            .border(1.dp, colors.border, RoundedCornerShape(8.dp))
            .clickable { expanded = !expanded }
            .padding(10.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Icon(
                imageVector = Icons.Default.Build,
                contentDescription = null,
                tint = statusColor,
                modifier = Modifier.size(15.dp),
            )
            Text(
                text = item.title,
                color = colors.textPrimary,
                fontSize = 13.sp,
                fontFamily = FontFamily.Monospace,
                maxLines = if (expanded) Int.MAX_VALUE else 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            Text(
                text = when (item.status) {
                    ToolStatus.Pending -> stringResource(R.string.step_pending)
                    ToolStatus.InProgress -> stringResource(R.string.task_status_running)
                    ToolStatus.Completed -> stringResource(R.string.step_completed)
                    ToolStatus.Failed -> stringResource(R.string.task_status_failed)
                },
                color = statusColor,
                fontSize = 11.sp,
                fontFamily = FontFamily.Monospace,
            )
            Icon(
                imageVector = if (expanded) Icons.Default.ExpandLess else Icons.Default.ExpandMore,
                contentDescription = null,
                tint = colors.textTertiary,
                modifier = Modifier.size(16.dp),
            )
        }

        if (expanded) {
            if (item.locations.isNotEmpty()) {
                Text(
                    text = item.locations.joinToString(", ") { loc ->
                        if (loc.line != null) "${loc.path}:${loc.line}" else loc.path
                    },
                    color = colors.textTertiary,
                    fontSize = 11.sp,
                    fontFamily = FontFamily.Monospace,
                )
            }
            item.inputPreview?.let { CodeScrollBox(it) }
            when (val out = item.output) {
                is ToolOutput.Terminal -> {
                    CodeScrollBox(
                        text = buildString {
                            append(out.output)
                            out.exitCode?.let { append("\n[exit $it]") }
                        },
                    )
                }

                is ToolOutput.Text -> CodeScrollBox(text = out.text)
                is ToolOutput.Diff -> CodeScrollBox(text = "${out.path}\n${out.unifiedDiff}")
                is ToolOutput.Unknown, null -> Unit
            }
        }
    }
}

@Composable
private fun FileChangeCard(
    item: TranscriptItem.FileChangeItem,
    onOpenDiff: () -> Unit,
) {
    val colors = BraidTheme.colors
    val badge = when (item.change) {
        FileChangeKind.Added -> "A" to colors.statusDone
        FileChangeKind.Modified -> "M" to colors.statusApproval
        FileChangeKind.Deleted -> "D" to colors.statusError
        is FileChangeKind.Renamed -> "R" to colors.accent
    }
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(8.dp))
            .background(colors.bgSubtle)
            .border(1.dp, colors.border, RoundedCornerShape(8.dp))
            .clickable(onClick = onOpenDiff)
            .padding(horizontal = 10.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text(
            text = badge.first,
            color = badge.second,
            fontSize = 12.sp,
            fontWeight = FontWeight.Bold,
            fontFamily = FontFamily.Monospace,
        )
        Text(
            text = item.path,
            color = colors.textPrimary,
            fontSize = 12.sp,
            fontFamily = FontFamily.Monospace,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f),
        )
        Text(
            text = stringResource(R.string.conversation_diff),
            color = colors.accent,
            fontSize = 11.sp,
        )
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun InlinePermissionCard(
    card: TranscriptItem.PermissionCard,
    isSubmitting: Boolean,
    onRespond: (String) -> Unit,
) {
    val colors = BraidTheme.colors
    val borderColor = if (card.isPending) colors.statusApproval else colors.border

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(10.dp))
            .background(colors.bgPanel)
            .border(1.dp, borderColor, RoundedCornerShape(10.dp))
            .padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text(
            text = card.title,
            color = colors.textPrimary,
            fontSize = 14.sp,
            fontWeight = FontWeight.SemiBold,
        )
        if (!card.detail.isNullOrBlank()) {
            CodeScrollBox(text = card.detail)
        }

        if (card.isPending) {
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                card.options.forEach { opt ->
                    val isAllow = opt.kind == PermissionKind.AllowOnce || opt.kind == PermissionKind.AllowAlways
                    if (isAllow) {
                        Button(
                            onClick = { onRespond(opt.id) },
                            enabled = !isSubmitting,
                            colors = ButtonDefaults.buttonColors(
                                containerColor = if (opt.kind == PermissionKind.AllowOnce) colors.statusDone else colors.accent,
                                contentColor = colors.textOnAccent,
                            ),
                        ) {
                            if (isSubmitting) {
                                CircularProgressIndicator(
                                    modifier = Modifier.size(14.dp),
                                    strokeWidth = 2.dp,
                                    color = colors.textOnAccent,
                                )
                                Spacer(modifier = Modifier.width(6.dp))
                            }
                            Text(opt.label, fontSize = 12.sp)
                        }
                    } else {
                        OutlinedButton(
                            onClick = { onRespond(opt.id) },
                            enabled = !isSubmitting,
                        ) {
                            Text(opt.label, color = colors.statusError, fontSize = 12.sp)
                        }
                    }
                }
            }
        } else {
            val resolvedLabel = card.options.firstOrNull { it.id == card.resolvedOptionId }?.label
                ?: card.resolvedOptionId.orEmpty()
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Icon(
                    imageVector = Icons.Default.CheckCircle,
                    contentDescription = null,
                    tint = colors.statusDone,
                    modifier = Modifier.size(15.dp),
                )
                Text(
                    text = if (card.byPolicy) {
                        "${stringResource(R.string.conversation_resolved_by_policy)}: $resolvedLabel"
                    } else {
                        "${stringResource(R.string.conversation_resolved_label)}: $resolvedLabel"
                    },
                    color = colors.textSecondary,
                    fontSize = 12.sp,
                )
            }
        }
    }
}

@Composable
private fun ErrorBannerCard(item: TranscriptItem.ErrorBanner) {
    val colors = BraidTheme.colors
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(8.dp))
            .background(colors.statusError.copy(alpha = 0.14f))
            .border(1.dp, colors.statusError.copy(alpha = 0.4f), RoundedCornerShape(8.dp))
            .padding(10.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalAlignment = Alignment.Top,
    ) {
        Icon(
            imageVector = Icons.Default.ErrorOutline,
            contentDescription = null,
            tint = colors.statusError,
            modifier = Modifier.size(18.dp),
        )
        Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text(text = item.message, color = colors.textPrimary, fontSize = 13.sp)
            if (!item.raw.isNullOrBlank()) {
                Text(
                    text = item.raw,
                    color = colors.textSecondary,
                    fontSize = 11.sp,
                    fontFamily = FontFamily.Monospace,
                )
            }
        }
    }
}

@Composable
private fun NoticeBannerCard(item: TranscriptItem.NoticeBanner) {
    val colors = BraidTheme.colors
    val tint = when (item.level) {
        NoticeLevel.Info -> colors.accent
        NoticeLevel.Warning -> colors.statusApproval
        NoticeLevel.Error -> colors.statusError
    }
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(8.dp))
            .background(tint.copy(alpha = 0.12f))
            .padding(10.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(
            imageVector = Icons.Default.Info,
            contentDescription = null,
            tint = tint,
            modifier = Modifier.size(16.dp),
        )
        Text(text = item.message, color = colors.textSecondary, fontSize = 12.sp)
    }
}

@Composable
private fun CodeScrollBox(text: String) {
    val colors = BraidTheme.colors
    Box(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(6.dp))
            .background(colors.bgCode)
            .border(1.dp, colors.border, RoundedCornerShape(6.dp))
            .horizontalScroll(rememberScrollState())
            .padding(8.dp),
    ) {
        Text(
            text = text,
            color = colors.textCode,
            fontSize = 11.sp,
            lineHeight = 16.sp,
            fontFamily = FontFamily.Monospace,
        )
    }
}

@Composable
private fun ComposerBar(
    sleeping: Boolean,
    text: String,
    onTextChange: (String) -> Unit,
    supportsImages: Boolean,
    image: ContentBlock.Image?,
    controls: @Composable () -> Unit,
    blockImage: Boolean,
    onAttachImageClick: () -> Unit,
    onClearImage: () -> Unit,
    isSending: Boolean,
    onSend: () -> Unit,
) {
    val colors = BraidTheme.colors
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .background(colors.bgPanel)
            .imePadding()
            .navigationBarsPadding(),
    ) {
        HorizontalDivider(color = colors.border)
        if (blockImage) Text(stringResource(R.string.question_no_images), Modifier.padding(8.dp), color = colors.statusApproval)
        controls()
        val hasAttachedImage = image != null
        if (image != null) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 12.dp, vertical = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Picture(image, 64)
                IconButton(onClick = onClearImage, modifier = Modifier.size(24.dp)) {
                    Icon(
                        imageVector = Icons.Default.Close,
                        contentDescription = null,
                        tint = colors.textTertiary,
                        modifier = Modifier.size(16.dp),
                    )
                }
            }
        }
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 10.dp, vertical = 8.dp),
            verticalAlignment = Alignment.Bottom,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            if (supportsImages) {
                IconButton(onClick = onAttachImageClick, enabled = !isSending) {
                    Icon(
                        imageVector = Icons.Default.Photo,
                        contentDescription = stringResource(R.string.conversation_attach_image),
                        tint = colors.textSecondary,
                    )
                }
            }

            OutlinedTextField(
                value = text,
                onValueChange = onTextChange,
                placeholder = { Text(stringResource(if (sleeping) R.string.conversation_resume_hint else R.string.conversation_composer_hint), fontSize = 14.sp) },
                maxLines = 4,
                modifier = Modifier.weight(1f),
            )

            IconButton(
                onClick = onSend,
                enabled = !isSending && !(blockImage && hasAttachedImage) && (text.isNotBlank() || hasAttachedImage),
                modifier = Modifier
                    .size(44.dp)
                    .clip(CircleShape)
                    .background(
                        if (!isSending && !(blockImage && hasAttachedImage) && (text.isNotBlank() || hasAttachedImage)) colors.bgSend else colors.bgSubtle,
                    ),
            ) {
                if (isSending) {
                    CircularProgressIndicator(
                        modifier = Modifier.size(18.dp),
                        strokeWidth = 2.dp,
                        color = colors.textOnSend,
                    )
                } else {
                    Icon(
                        imageVector = Icons.AutoMirrored.Filled.Send,
                        contentDescription = stringResource(R.string.conversation_send),
                        tint = if (text.isNotBlank() || hasAttachedImage) colors.textOnSend else colors.textTertiary,
                        modifier = Modifier.size(18.dp),
                    )
                }
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ModelEffortBottomSheet(
    currentModel: String?,
    currentEffort: Effort?,
    models: List<ModelInfo>,
    onDismiss: () -> Unit,
    onApply: (String?, Effort?) -> Unit,
) {
    val colors = BraidTheme.colors
    var pickedModel by remember { mutableStateOf(currentModel) }
    var pickedEffort by remember { mutableStateOf(currentEffort) }

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        containerColor = colors.bgPanel,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 20.dp, vertical = 10.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            Text(
                text = stringResource(R.string.conversation_model_effort),
                color = colors.textPrimary,
                fontSize = 17.sp,
                fontWeight = FontWeight.SemiBold,
            )

            if (models.isNotEmpty()) {
                Text(
                    text = stringResource(R.string.new_task_model),
                    color = colors.textSecondary,
                    fontSize = 12.sp,
                )
                Row(
                    modifier = Modifier.horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    models.forEach { m ->
                        FilterChip(
                            selected = pickedModel == m.id,
                            onClick = { pickedModel = m.id },
                            label = { Text(m.displayName, fontSize = 12.sp) },
                        )
                    }
                }
            }

            Text(
                text = stringResource(R.string.new_task_effort),
                color = colors.textSecondary,
                fontSize = 12.sp,
            )
            Row(
                modifier = Modifier.horizontalScroll(rememberScrollState()),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                FilterChip(
                    selected = pickedEffort == null,
                    onClick = { pickedEffort = null },
                    label = { Text(stringResource(R.string.conversation_effort_default), fontSize = 12.sp) },
                )
                Effort.entries.forEach { ef ->
                    FilterChip(
                        selected = pickedEffort == ef,
                        onClick = { pickedEffort = ef },
                        label = { Text(ef.name, fontSize = 12.sp) },
                    )
                }
            }

            Button(
                onClick = { onApply(pickedModel, pickedEffort) },
                modifier = Modifier.fillMaxWidth(),
                colors = ButtonDefaults.buttonColors(
                    containerColor = colors.accent,
                    contentColor = colors.textOnAccent,
                ),
            ) {
                Text(stringResource(R.string.conversation_apply_settings))
            }
            Spacer(modifier = Modifier.size(16.dp))
        }
    }
}

private suspend fun encodeImageAttachment(context: Context, uri: Uri): ContentBlock.Image? =
    withContext(Dispatchers.IO) {
        runCatching {
            val opts = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            context.contentResolver.openInputStream(uri)?.use { BitmapFactory.decodeStream(it, null, opts) }
            sample(opts, 2048)
            val decoded = context.contentResolver.openInputStream(uri)?.use { BitmapFactory.decodeStream(it, null, opts) }
                ?: return@withContext null
            val maxDim = 1600
            val scaled = if (decoded.width > maxDim || decoded.height > maxDim) {
                val scale = maxDim.toFloat() / maxOf(decoded.width, decoded.height)
                Bitmap.createScaledBitmap(
                    decoded,
                    (decoded.width * scale).toInt().coerceAtLeast(1),
                    (decoded.height * scale).toInt().coerceAtLeast(1),
                    true,
                )
            } else {
                decoded
            }
            val out = ByteArrayOutputStream()
            scaled.compress(Bitmap.CompressFormat.JPEG, 82, out)
            val b64 = Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP)
            ContentBlock.Image(mimeType = "image/jpeg", dataBase64 = b64)
        }.getOrNull()
    }

@Composable
private fun TurnFooter(item: TranscriptItem.TurnFooter) {
    val reason = when (item.stopReason) {
        StopReason.EndTurn -> R.string.turn_end
        StopReason.Cancelled -> R.string.turn_cancel
        StopReason.MaxTokens -> R.string.turn_limit
        StopReason.Refusal -> R.string.turn_refused
        StopReason.Error -> R.string.turn_error
    }
    Text(
        stringResource(R.string.turn_time, stringResource(reason), item.durationMs / 1000.0) +
            (item.usage?.let { stringResource(R.string.turn_usage, it.input, it.output) } ?: ""),
        color = BraidTheme.colors.textSecondary, fontSize = 12.sp,
    )
}

@Composable
private fun MessageActions(ts: Long, text: String) {
    Row(verticalAlignment = Alignment.CenterVertically) {
        Text(java.text.DateFormat.getTimeInstance(java.text.DateFormat.SHORT).format(java.util.Date(ts)),
            color = BraidTheme.colors.textTertiary, fontSize = 11.sp)
        if (text.isNotBlank()) CopyButton(text)
    }
}

private fun sample(opts: BitmapFactory.Options, limit: Int) {
    opts.inSampleSize = 1
    while (maxOf(opts.outWidth, opts.outHeight) / opts.inSampleSize > limit) opts.inSampleSize *= 2
    opts.inJustDecodeBounds = false
}

@Composable
private fun Picture(block: ContentBlock.Image, size: Int) {
    var full by remember(block.dataBase64) { mutableStateOf(false) }
    val decoded by produceState<Result<Bitmap>?>(null, block.dataBase64, full) {
        val limit = if (full) 2048 else 512
        value = withContext(Dispatchers.Default) {
            runCatching {
                require(block.dataBase64.length <= 24 * 1024 * 1024)
                val bytes = Base64.decode(block.dataBase64, Base64.DEFAULT)
                val opts = BitmapFactory.Options().apply { inJustDecodeBounds = true }
                BitmapFactory.decodeByteArray(bytes, 0, bytes.size, opts)
                sample(opts, limit)
                checkNotNull(BitmapFactory.decodeByteArray(bytes, 0, bytes.size, opts))
            }
        }
    }
    val picture = decoded?.getOrNull()?.asImageBitmap()
    if (picture != null) {
        Image(picture, stringResource(R.string.conversation_attach_image),
            Modifier.size(size.dp).clip(RoundedCornerShape(10.dp)).clickable { full = true })
    } else if (decoded == null) Spacer(Modifier.size(size.dp))
    else Text(stringResource(R.string.picture_error), color = BraidTheme.colors.textSecondary)
    if (full) Dialog({ full = false }, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        val dark = com.braid.android.ui.theme.DarkBraidColors
        Box(Modifier.fillMaxSize().background(dark.bgApp).clickable { full = false }) {
            if (picture != null) Image(picture, null, Modifier.fillMaxSize())
            IconButton({ full = false }, Modifier.align(Alignment.TopEnd)) {
                Icon(Icons.Default.Close, stringResource(R.string.action_close), tint = dark.textPrimary)
            }
        }
    }
}
