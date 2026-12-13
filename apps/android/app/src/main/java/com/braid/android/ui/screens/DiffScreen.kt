package com.braid.android.ui.screens

import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.fillMaxHeight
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
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Tab
import androidx.compose.material3.TabRow
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.braid.android.R
import com.braid.android.data.protocol.FileChangeKind
import com.braid.android.data.protocol.FileDiffSummary
import com.braid.android.ui.DiffUiState
import com.braid.android.ui.theme.BraidTheme

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun DiffScreen(
    state: DiffUiState,
    wide: Boolean,
    onSelectFile: (String) -> Unit,
    onBack: () -> Unit,
) {
    val colors = BraidTheme.colors
    var selectedTab by remember { mutableIntStateOf(0) }

    Scaffold(
        containerColor = colors.bgApp,
        topBar = {
            TopAppBar(
                colors = TopAppBarDefaults.topAppBarColors(
                    containerColor = colors.bgApp,
                    titleContentColor = colors.textPrimary,
                ),
                navigationIcon = {
                    IconButton(onClick = onBack) {
                        Icon(
                            imageVector = Icons.AutoMirrored.Filled.ArrowBack,
                            contentDescription = stringResource(R.string.action_back),
                            tint = colors.textPrimary,
                        )
                    }
                },
                title = {
                    Text(
                        text = "${stringResource(R.string.diff_title)} (${state.files.size})",
                        fontSize = 17.sp,
                        fontWeight = FontWeight.SemiBold,
                    )
                },
            )
        },
    ) { innerPadding ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding),
        ) {
            if (state.isLoadingList) {
                Box(modifier = Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                    CircularProgressIndicator(color = colors.accent)
                }
            } else if (state.files.isEmpty()) {
                Box(
                    modifier = Modifier
                        .fillMaxSize()
                        .padding(32.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    Text(
                        text = state.error ?: stringResource(R.string.diff_empty),
                        color = colors.textSecondary,
                        fontSize = 14.sp,
                    )
                }
            } else {
                Row(Modifier.fillMaxSize()) {
                    if (wide) LazyColumn(Modifier.fillMaxHeight().fillMaxWidth(0.31f).padding(6.dp)) {
                        items(state.files, key = { it.path }) { file ->
                            FilterChip(
                                selected = file.path == state.selectedPath,
                                onClick = { onSelectFile(file.path) },
                                label = { Text(file.path, fontSize = 12.sp) },
                            )
                        }
                    }
                    Column(Modifier.weight(1f)) {
                        // Horizontal file strip for quick switching
                        if (!wide) Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .horizontalScroll(rememberScrollState())
                                .padding(horizontal = 12.dp, vertical = 6.dp),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            state.files.forEach { summary ->
                                val shortName = summary.path.substringAfterLast('/')
                                FilterChip(
                                    selected = summary.path == state.selectedPath,
                                    onClick = { onSelectFile(summary.path) },
                                    label = {
                                        Text(
                                            text = "$shortName +${summary.additions}/-${summary.deletions}",
                                            fontSize = 12.sp,
                                            fontFamily = FontFamily.Monospace,
                                        )
                                    },
                                )
                            }
                        }

                        // Compact summary header for current file
                        val currentSummary = state.files.firstOrNull { it.path == state.selectedPath }
                        if (currentSummary != null) {
                            FileSummaryHeader(summary = currentSummary)
                        }

                        TabRow(
                            selectedTabIndex = selectedTab,
                            containerColor = colors.bgPanel,
                            contentColor = colors.accent,
                        ) {
                            Tab(
                                selected = selectedTab == 0,
                                onClick = { selectedTab = 0 },
                                text = { Text(stringResource(R.string.diff_tab_diff), fontSize = 13.sp) },
                            )
                            Tab(
                                selected = selectedTab == 1,
                                onClick = { selectedTab = 1 },
                                text = { Text(stringResource(R.string.diff_tab_file), fontSize = 13.sp) },
                            )
                        }
                        HorizontalDivider(color = colors.border)

                        if (state.isLoadingFile) {
                            Box(modifier = Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                                CircularProgressIndicator(modifier = Modifier.size(28.dp), color = colors.accent)
                            }
                        } else if (selectedTab == 0) {
                            val diff = state.selectedDiff
                            if (diff == null) {
                                Box(modifier = Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                                    Text(
                                        text = state.error ?: stringResource(R.string.diff_empty),
                                        color = colors.textSecondary,
                                    )
                                }
                            } else if (diff.binary) {
                                Box(
                                    modifier = Modifier
                                        .fillMaxSize()
                                        .padding(24.dp),
                                    contentAlignment = Alignment.Center,
                                ) {
                                    Text(
                                        text = stringResource(R.string.diff_binary_file),
                                        color = colors.textSecondary,
                                    )
                                }
                            } else {
                                UnifiedDiffView(unifiedDiff = diff.unified)
                            }
                        } else {
                            val fileRead = state.selectedFileRead
                            val content = fileRead?.text
                            if (fileRead == null || fileRead.binary || content == null) {
                                Box(
                                    modifier = Modifier
                                        .fillMaxSize()
                                        .padding(24.dp),
                                    contentAlignment = Alignment.Center,
                                ) {
                                    Text(
                                        text = stringResource(R.string.diff_binary_file),
                                        color = colors.textSecondary,
                                    )
                                }
                            } else {
                                Box(
                                    modifier = Modifier
                                        .fillMaxSize()
                                        .background(colors.bgCode)
                                        .verticalScroll(rememberScrollState())
                                        .horizontalScroll(rememberScrollState())
                                        .padding(12.dp),
                                ) {
                                    Text(
                                        text = content,
                                        color = colors.textCode,
                                        fontSize = 12.sp,
                                        lineHeight = 18.sp,
                                        fontFamily = FontFamily.Monospace,
                                    )
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun FileSummaryHeader(summary: FileDiffSummary) {
    val colors = BraidTheme.colors
    val (tag, tint) = when (summary.change) {
        FileChangeKind.Added -> "ADDED" to colors.statusDone
        FileChangeKind.Modified -> "MODIFIED" to colors.statusApproval
        FileChangeKind.Deleted -> "DELETED" to colors.statusError
        is FileChangeKind.Renamed -> "RENAMED" to colors.accent
    }
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .background(colors.bgPanel)
            .padding(horizontal = 16.dp, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text(
                text = tag,
                color = tint,
                fontSize = 10.sp,
                fontWeight = FontWeight.Bold,
                fontFamily = FontFamily.Monospace,
            )
            Text(
                text = summary.path,
                color = colors.textPrimary,
                fontSize = 12.sp,
                fontFamily = FontFamily.Monospace,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            Text(
                text = "+${summary.additions}",
                color = colors.statusDone,
                fontSize = 12.sp,
                fontFamily = FontFamily.Monospace,
            )
            Text(
                text = "-${summary.deletions}",
                color = colors.statusError,
                fontSize = 12.sp,
                fontFamily = FontFamily.Monospace,
            )
        }
        if (summary.change is FileChangeKind.Renamed) {
            Text(
                text = "from ${summary.change.from}",
                color = colors.textTertiary,
                fontSize = 11.sp,
                fontFamily = FontFamily.Monospace,
            )
        }
    }
}

@Composable
private fun UnifiedDiffView(unifiedDiff: String) {
    val colors = BraidTheme.colors
    val lines = remember(unifiedDiff) { numberedDiff(unifiedDiff) }
    val scroll = rememberScrollState()
    LazyColumn(
        modifier = Modifier.fillMaxSize().background(colors.bgCode).horizontalScroll(scroll),
        contentPadding = PaddingValues(vertical = 8.dp),
    ) {
        items(lines) { entry ->
            val line = entry.text
            val (bg, fg) = when {
                line.startsWith("@@") -> colors.accent.copy(alpha = 0.14f) to colors.accent
                line.startsWith("+") && !line.startsWith("+++") -> colors.diffAddBg to colors.statusDone
                line.startsWith("-") && !line.startsWith("---") -> colors.diffDelBg to colors.statusError
                line.startsWith("+++") || line.startsWith("---") -> colors.bgSubtle to colors.textSecondary
                else -> Color.Transparent to colors.textCode
            }
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(bg)
                    .padding(horizontal = 12.dp, vertical = 2.dp),
            ) {
                Text(
                    text = entry.old?.toString().orEmpty().padStart(6) + " " +
                        entry.new?.toString().orEmpty().padStart(6) + " │ " + line,
                    color = fg,
                    fontSize = 12.sp,
                    lineHeight = 18.sp,
                    fontFamily = FontFamily.Monospace,
                    softWrap = false,
                )
            }
        }
    }
}

internal data class DiffLine(val old: Int?, val new: Int?, val text: String)

internal fun numberedDiff(diff: String): List<DiffLine> {
    val header = Regex("""^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@""")
    var old = 0
    var new = 0
    var hunk = false
    return diff.lines().map { line ->
        val match = header.find(line)
        when {
            match != null -> {
                old = match.groupValues[1].toIntOrNull() ?: 0
                new = match.groupValues[2].toIntOrNull() ?: 0
                hunk = true
                DiffLine(null, null, line)
            }
            hunk && line.startsWith("+") -> DiffLine(null, new++, line)
            hunk && line.startsWith("-") -> DiffLine(old++, null, line)
            hunk && line.startsWith(" ") -> DiffLine(old++, new++, line)
            else -> {
                if (line.startsWith("diff ")) hunk = false
                DiffLine(null, null, line)
            }
        }
    }
}
