package com.braid.android.ui.screens

import androidx.compose.material3.*
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Size
import com.braid.android.data.protocol.*
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Folder
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Search
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.FilterChipDefaults
import androidx.compose.material3.FloatingActionButton
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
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
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.braid.android.R
import com.braid.android.data.protocol.TaskRecord
import com.braid.android.data.protocol.Workspace
import com.braid.android.domain.ConnectionState
import com.braid.android.ui.TaskFilterTab
import com.braid.android.ui.components.ConnectionStatusPill
import com.braid.android.ui.components.DiffStatsChip
import com.braid.android.ui.components.ProviderChip
import com.braid.android.ui.components.TaskStatusDot
import com.braid.android.ui.components.formatRelativeTime
import com.braid.android.ui.theme.BraidTheme

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun TaskListScreen(
    tasks: List<TaskRecord>,
    workspaces: List<Workspace>,
    selectedId: String?,
    wide: Boolean,
    hits: List<SearchHit>,
    onPatch: (String, TaskPatch) -> Unit,
    onDelete: (String) -> Unit,
    connectionState: ConnectionState,
    selectedFilter: TaskFilterTab,
    searchQuery: String,
    isRefreshing: Boolean,
    lastError: String?,
    onSelectFilter: (TaskFilterTab) -> Unit,
    onSearchQueryChange: (String) -> Unit,
    onRefresh: () -> Unit,
    onOpenTask: (String) -> Unit,
    onNewTaskClick: () -> Unit,
    onStatusPillClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = BraidTheme.colors
    var searchExpanded by remember { mutableStateOf(searchQuery.isNotBlank()) }
    val workspaceById = remember(workspaces) { workspaces.associateBy { it.id } }
    var collapsed by remember { mutableStateOf(emptySet<String>()) }
    val grouped = remember(tasks, workspaceById) {
        tasks.sortedByDescending { it.pinned }.groupBy { it.workspaceId }.entries.toList()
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
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Text(
                            text = stringResource(R.string.tasks_title),
                            fontSize = 20.sp,
                            fontWeight = FontWeight.SemiBold,
                        )
                        ConnectionStatusPill(
                            state = connectionState,
                            onClick = onStatusPillClick,
                        )
                    }
                },
                actions = {
                    IconButton(onClick = {
                        searchExpanded = !searchExpanded
                        if (!searchExpanded) onSearchQueryChange("")
                    }) {
                        Icon(
                            imageVector = if (searchExpanded) Icons.Default.Close else Icons.Default.Search,
                            contentDescription = stringResource(R.string.tasks_search_hint),
                            tint = colors.textSecondary,
                        )
                    }
                    IconButton(onClick = onRefresh, enabled = !isRefreshing) {
                        if (isRefreshing) {
                            CircularProgressIndicator(
                                modifier = Modifier.size(18.dp),
                                strokeWidth = 2.dp,
                                color = colors.accent,
                            )
                        } else {
                            Icon(
                                imageVector = Icons.Default.Refresh,
                                contentDescription = stringResource(R.string.tasks_refresh),
                                tint = colors.textSecondary,
                            )
                        }
                    }
                },
            )
        },
        floatingActionButton = {
            if (!wide) FloatingActionButton(
                onClick = onNewTaskClick,
                containerColor = colors.accent,
                contentColor = colors.textOnAccent,
                shape = RoundedCornerShape(14.dp),
            ) {
                Icon(
                    imageVector = Icons.Default.Add,
                    contentDescription = stringResource(R.string.tasks_new),
                )
            }
        },
    ) { innerPadding ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding),
        ) {
            if (searchExpanded) {
                OutlinedTextField(
                    value = searchQuery,
                    onValueChange = onSearchQueryChange,
                    placeholder = { Text(stringResource(R.string.tasks_search_hint)) },
                    singleLine = true,
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp, vertical = 4.dp),
                )
            }

            // Filter tabs
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .horizontalScroll(rememberScrollState())
                    .padding(horizontal = 16.dp, vertical = 6.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                FilterChipItem(
                    label = stringResource(R.string.tasks_filter_all),
                    selected = selectedFilter == TaskFilterTab.ALL,
                    onClick = { onSelectFilter(TaskFilterTab.ALL) },
                )
                FilterChipItem(
                    label = stringResource(R.string.tasks_filter_running),
                    selected = selectedFilter == TaskFilterTab.RUNNING,
                    onClick = { onSelectFilter(TaskFilterTab.RUNNING) },
                )
                FilterChipItem(
                    label = stringResource(R.string.tasks_filter_approval),
                    selected = selectedFilter == TaskFilterTab.APPROVAL,
                    onClick = { onSelectFilter(TaskFilterTab.APPROVAL) },
                )
                FilterChipItem(
                    label = stringResource(R.string.tasks_filter_done),
                    selected = selectedFilter == TaskFilterTab.IDLE,
                    onClick = { onSelectFilter(TaskFilterTab.IDLE) },
                )
                FilterChipItem(
                    label = stringResource(R.string.tasks_filter_failed),
                    selected = selectedFilter == TaskFilterTab.FAILED,
                    onClick = { onSelectFilter(TaskFilterTab.FAILED) },
                )
            }

            if (!lastError.isNullOrBlank()) {
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp, vertical = 4.dp)
                        .clip(RoundedCornerShape(8.dp))
                        .background(colors.statusError.copy(alpha = 0.14f))
                        .padding(horizontal = 12.dp, vertical = 8.dp),
                ) {
                    Text(
                        text = lastError,
                        color = colors.statusError,
                        fontSize = 12.sp,
                    )
                }
            }

            PullToRefreshBox(isRefreshing, onRefresh, Modifier.fillMaxSize()) {
                LazyColumn(
                    modifier = Modifier.fillMaxSize(),
                    contentPadding = PaddingValues(start = 12.dp, end = 12.dp, top = 6.dp, bottom = 92.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    if (tasks.isEmpty() && hits.isEmpty()) item {
                        Text(stringResource(R.string.tasks_empty), Modifier.padding(24.dp), color = colors.textSecondary)
                    }
                    if (hits.isNotEmpty()) {
                        item { Text(stringResource(R.string.search_hits), color = colors.accent) }
                        items(hits) { hit ->
                            Column(Modifier.fillMaxWidth().clickable { onOpenTask(hit.taskId) }.padding(8.dp)) {
                                Text(hit.taskTitle, color = colors.textPrimary, maxLines = 1)
                                Text(hit.snippet, color = colors.textSecondary, maxLines = 3, fontSize = 12.sp)
                            }
                        }
                    }
                    for ((workspaceId, workspaceTasks) in grouped) {
                        val ws = workspaceById[workspaceId]
                        item(key = "ws-header-$workspaceId") {
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clickable {
                                        collapsed = if (workspaceId in collapsed) collapsed - workspaceId else collapsed + workspaceId
                                    }.padding(vertical = 8.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                Icon(
                                    imageVector = Icons.Default.Folder,
                                    contentDescription = null,
                                    tint = colors.textTertiary,
                                    modifier = Modifier.size(14.dp),
                                )
                                Text(
                                    text = (if (workspaceId in collapsed) "▸ " else "▾ ") +
                                        (if (workspaceId == "__scratch__" || ws?.name == "__scratch__") stringResource(R.string.scratch_label)
                                        else ws?.name ?: stringResource(R.string.tasks_title)) + " (${workspaceTasks.size})",
                                    modifier = Modifier.weight(1f),
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                    color = colors.textSecondary,
                                    fontSize = 12.sp,
                                    fontWeight = FontWeight.SemiBold,
                                )
                                if (ws?.sshHostId != null) {
                                    Text(
                                        text = sshLabel(ws.path) ?: stringResource(R.string.ssh_host),
                                        modifier = Modifier.clip(RoundedCornerShape(6.dp)).background(colors.bgElevated).padding(4.dp),
                                        color = colors.textTertiary,
                                        fontSize = 11.sp,
                                        fontFamily = FontFamily.Monospace,
                                    )
                                }
                            }
                        }

                        if (workspaceId !in collapsed) items(workspaceTasks, key = { it.id }) { task ->
                            TaskCard(
                                task = task,
                                selected = task.id == selectedId,
                                onPatch = { onPatch(task.id, it) },
                                onDelete = { onDelete(task.id) },
                                onClick = { onOpenTask(task.id) },
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun FilterChipItem(
    label: String,
    selected: Boolean,
    onClick: () -> Unit,
) {
    val colors = BraidTheme.colors
    FilterChip(
        selected = selected,
        onClick = onClick,
        label = { Text(label, fontSize = 12.sp) },
        colors = FilterChipDefaults.filterChipColors(
            containerColor = colors.bgPanel,
            labelColor = colors.textSecondary,
            selectedContainerColor = colors.accent.copy(alpha = 0.18f),
            selectedLabelColor = colors.accent,
        ),
        border = FilterChipDefaults.filterChipBorder(
            enabled = true,
            selected = selected,
            borderColor = colors.border,
            selectedBorderColor = colors.accent.copy(alpha = 0.45f),
        ),
    )
}

@Composable
private fun TaskCard(
    task: TaskRecord,
    selected: Boolean,
    onPatch: (TaskPatch) -> Unit,
    onDelete: () -> Unit,
    onClick: () -> Unit,
) {
    val colors = BraidTheme.colors
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(10.dp))
            .background(if (selected) colors.accent.copy(alpha = 0.12f) else colors.bgPanel)
            .drawBehind { if (selected) drawRect(colors.accent, size = Size(3.dp.toPx(), size.height)) }
            .border(1.dp, colors.border, RoundedCornerShape(10.dp))
            .clickable(onClick = onClick)
            .padding(14.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        // Title row + unread dot + relative time
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            TaskActions(task, onPatch, onDelete)
            TaskStatusDot(status = task.status)
            Text(
                text = (if (task.pinned) "★ " else "") + task.title,
                color = colors.textPrimary,
                fontSize = 15.sp,
                fontWeight = FontWeight.Medium,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            if (task.unread) {
                Box(
                    modifier = Modifier
                        .size(7.dp)
                        .clip(CircleShape)
                        .background(colors.statusError),
                )
            }
            Text(
                text = formatRelativeTime(task.updatedAt),
                color = colors.textTertiary,
                fontSize = 11.sp,
                fontFamily = FontFamily.Monospace,
            )
        }

        if (!task.lastActivity.isNullOrBlank()) {
            Text(
                text = task.lastActivity,
                color = colors.textSecondary,
                fontSize = 13.sp,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
                lineHeight = 18.sp,
            )
        }

        // Metadata badges row
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Row(
                modifier = Modifier.weight(1f),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                ProviderChip(providerId = task.provider)

                task.model?.takeIf { it.isNotBlank() }?.let { model ->
                    Text(
                        text = model,
                        color = colors.textTertiary,
                        fontSize = 11.sp,
                        fontFamily = FontFamily.Monospace,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f, fill = false),
                    )
                }

                if (task.worktree != null) {
                    Text(
                        text = "wt:${task.worktree.branch}",
                        color = colors.textTertiary,
                        fontSize = 11.sp,
                        fontFamily = FontFamily.Monospace,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }

            DiffStatsChip(stats = task.diffStats)
        }
    }
}

internal fun sshLabel(path: String): String? {
    if (!path.startsWith("ssh://")) return null
    val host = runCatching { java.net.URI(path).host }.getOrNull() ?: return null
    return host.takeUnless { Regex("[A-Za-z0-9]{26}").containsMatchIn(it) }?.let { "SSH · $it" }
}

@Composable
private fun TaskActions(task: TaskRecord, patch: (TaskPatch) -> Unit, delete: () -> Unit) {
    var open by remember { mutableStateOf(false) }
    var dialog by remember { mutableStateOf<Int?>(null) }
    var title by remember(task.title) { mutableStateOf(task.title) }
    Box {
        IconButton({ open = true }, Modifier.size(30.dp)) {
            Icon(Icons.Default.MoreVert, stringResource(R.string.task_actions), tint = BraidTheme.colors.textSecondary)
        }
        DropdownMenu(open, { open = false }) {
            DropdownMenuItem({ Text(stringResource(if (task.pinned) R.string.task_unpin else R.string.task_pin)) },
                { open = false; patch(TaskPatch(pinned = !task.pinned)) })
            DropdownMenuItem({ Text(stringResource(R.string.task_rename)) },
                { open = false; title = task.title; dialog = R.string.task_rename })
            DropdownMenuItem({ Text(stringResource(R.string.task_archive)) },
                { open = false; patch(TaskPatch(archived = true)) })
            DropdownMenuItem({ Text(stringResource(R.string.task_delete), color = BraidTheme.colors.statusError) },
                { open = false; dialog = R.string.task_delete })
        }
    }
    dialog?.let { action ->
        val rename = action == R.string.task_rename
        AlertDialog(
            onDismissRequest = { dialog = null },
            title = { Text(stringResource(action)) },
            text = {
                if (rename) OutlinedTextField(title, { title = it }, singleLine = true)
                else Text(stringResource(R.string.task_confirm_delete, task.title))
            },
            confirmButton = {
                TextButton({
                    dialog = null
                    if (rename) patch(TaskPatch(title = title.trim())) else delete()
                }, enabled = !rename || title.isNotBlank()) { Text(stringResource(R.string.action_confirm)) }
            },
            dismissButton = { TextButton({ dialog = null }) { Text(stringResource(R.string.action_cancel)) } },
        )
    }
}
