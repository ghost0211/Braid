package com.braid.android.ui.screens

import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.braid.android.R
import com.braid.android.data.protocol.ApprovalPolicy
import com.braid.android.data.protocol.Effort
import com.braid.android.data.protocol.ProviderInfo
import com.braid.android.data.protocol.ProviderStatus
import com.braid.android.data.protocol.Workspace
import com.braid.android.ui.NewTaskMetadataState
import com.braid.android.ui.theme.BraidTheme

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun NewTaskSheet(
    workspaces: List<Workspace>,
    providers: List<ProviderInfo>,
    meta: NewTaskMetadataState,
    onLoadModels: (String) -> Unit,
    onLoadBranches: (String) -> Unit,
    onDismiss: () -> Unit,
    onSubmit: (
        workspaceId: String,
        provider: String,
        model: String?,
        effort: Effort?,
        approvalPolicy: ApprovalPolicy,
        useWorktree: Boolean,
        baseBranch: String?,
        prompt: String,
    ) -> Unit,
) {
    val colors = BraidTheme.colors
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)

    var selectedWorkspaceId by remember(workspaces) {
        mutableStateOf(workspaces.firstOrNull()?.id.orEmpty())
    }
    val selectedWorkspace = remember(workspaces, selectedWorkspaceId) {
        workspaces.firstOrNull { it.id == selectedWorkspaceId }
    }

    val readyProviders = remember(providers, selectedWorkspace) {
        val matching = providers.filter { providerMatchesHost(it.id, selectedWorkspace?.sshHostId) }
        matching.filter { it.status == ProviderStatus.Ready }.ifEmpty { matching }
    }

    var selectedProviderId by remember(readyProviders, selectedWorkspace) {
        mutableStateOf(
            selectedWorkspace?.defaultProvider?.takeIf { id -> readyProviders.any { it.id == id } }
                ?: readyProviders.firstOrNull()?.id.orEmpty(),
        )
    }
    var selectedModelId by remember(selectedWorkspaceId, selectedProviderId) {
        mutableStateOf(selectedWorkspace?.defaultModel?.takeIf { selectedProviderId == selectedWorkspace.defaultProvider })
    }
    var selectedEffort by remember(selectedWorkspaceId) { mutableStateOf<Effort?>(selectedWorkspace?.defaultEffort ?: Effort.Medium) }
    var selectedPolicy by remember(selectedWorkspaceId) {
        mutableStateOf(selectedWorkspace?.defaultApprovalPolicy ?: ApprovalPolicy.Ask)
    }
    var useWorktree by remember(selectedWorkspaceId) { mutableStateOf(selectedWorkspace?.defaultUseWorktree ?: false) }
    var selectedBaseBranch by remember(selectedWorkspaceId) { mutableStateOf<String?>(null) }
    var prompt by remember { mutableStateOf("") }

    LaunchedEffect(selectedWorkspaceId, selectedProviderId) {
        if (selectedProviderId.isNotBlank()) {
            onLoadModels(selectedProviderId)
        }
    }

    LaunchedEffect(selectedWorkspaceId) {
        if (selectedWorkspaceId.isNotBlank() && selectedWorkspace?.isGit == true) {
            onLoadBranches(selectedWorkspaceId)
        }
    }

    val models = meta.models.takeIf { meta.modelProvider == selectedProviderId }.orEmpty()
    val branchList = meta.branches.takeIf { meta.branchWorkspace == selectedWorkspaceId }
    LaunchedEffect(models, selectedWorkspaceId, selectedProviderId) {
        if (models.isNotEmpty() && models.none { it.id == selectedModelId }) {
            selectedModelId = models.firstOrNull { it.isDefault }?.id ?: models.first().id
        }
    }

    LaunchedEffect(branchList, selectedWorkspaceId) {
        val current = branchList?.current
        if (!current.isNullOrBlank() && selectedBaseBranch == null) {
            selectedBaseBranch = current
        }
    }

    val activeModel = remember(models, selectedModelId) {
        models.firstOrNull { it.id == selectedModelId }
    }
    val availableEfforts = remember(activeModel) {
        activeModel?.efforts?.ifEmpty { Effort.entries } ?: Effort.entries
    }

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = sheetState,
        containerColor = colors.bgPanel,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 20.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            Text(
                text = stringResource(R.string.new_task_title),
                color = colors.textPrimary,
                fontSize = 18.sp,
                fontWeight = FontWeight.SemiBold,
            )

            // Workspace selector
            SectionLabel(stringResource(R.string.new_task_workspace))
            Row(
                modifier = Modifier.horizontalScroll(rememberScrollState()),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                workspaces.forEach { ws ->
                    FilterChip(
                        selected = ws.id == selectedWorkspaceId,
                        leadingIcon = { HostIcon(ws.sshHostId != null) },
                        onClick = {
                            selectedWorkspaceId = ws.id
                        },
                        label = {
                            val scratch = ws.name == "__scratch__" || ws.id == "__scratch__"
                            val title = if (scratch) stringResource(R.string.scratch_label) else ws.name
                            val host = hostName(ProjectGroup(ws.id, ws.sshHostId), ws, providers)
                            Text(if (host == null) title else "$title · $host", fontSize = 12.sp)
                        },
                    )
                }
            }

            // Provider selector
            SectionLabel(stringResource(R.string.new_task_provider))
            Row(
                modifier = Modifier.horizontalScroll(rememberScrollState()),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                readyProviders.forEach { p ->
                    FilterChip(
                        selected = p.id == selectedProviderId,
                        onClick = {
                            selectedProviderId = p.id
                            selectedModelId = null
                        },
                        label = { Text(p.displayName, fontSize = 12.sp) },
                    )
                }
            }

            // Model selector
            if (models.isNotEmpty()) {
                SectionLabel(stringResource(R.string.new_task_model))
                Row(
                    modifier = Modifier.horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    models.forEach { m ->
                        FilterChip(
                            selected = m.id == selectedModelId,
                            onClick = { selectedModelId = m.id },
                            label = { Text(m.displayName, fontSize = 12.sp) },
                        )
                    }
                }
            }

            // Reasoning effort
            SectionLabel(stringResource(R.string.new_task_effort))
            Row(
                modifier = Modifier.horizontalScroll(rememberScrollState()),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                availableEfforts.forEach { effort ->
                    FilterChip(
                        selected = selectedEffort == effort,
                        onClick = { selectedEffort = effort },
                        label = { Text(effort.name, fontSize = 12.sp) },
                    )
                }
            }

            // Approval Policy
            SectionLabel(stringResource(R.string.new_task_approval_policy))
            Row(
                modifier = Modifier.horizontalScroll(rememberScrollState()),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                listOf(
                    ApprovalPolicy.Ask to stringResource(R.string.policy_ask),
                    ApprovalPolicy.AutoEdit to stringResource(R.string.policy_auto_edit),
                    ApprovalPolicy.FullAuto to stringResource(R.string.policy_full_auto),
                ).forEach { (policy, label) ->
                    FilterChip(
                        selected = selectedPolicy == policy,
                        onClick = { selectedPolicy = policy },
                        label = { Text(label, fontSize = 12.sp) },
                    )
                }
            }

            // Git Worktree toggle + base branch
            if (selectedWorkspace?.isGit == true) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        text = stringResource(R.string.new_task_use_worktree),
                        color = colors.textPrimary,
                        fontSize = 14.sp,
                    )
                    Switch(
                        checked = useWorktree,
                        onCheckedChange = { useWorktree = it },
                    )
                }

                val branches = branchList?.branches.orEmpty()
                if (useWorktree && branches.isNotEmpty()) {
                    SectionLabel(stringResource(R.string.new_task_base_branch))
                    Row(
                        modifier = Modifier.horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        branches.forEach { branch ->
                            FilterChip(
                                selected = selectedBaseBranch == branch,
                                onClick = { selectedBaseBranch = branch },
                                label = { Text(branch, fontSize = 12.sp) },
                            )
                        }
                    }
                }
            }

            // Prompt
            OutlinedTextField(
                value = prompt,
                onValueChange = { prompt = it },
                label = { Text(stringResource(R.string.new_task_prompt_label)) },
                placeholder = { Text(stringResource(R.string.new_task_prompt_hint)) },
                minLines = 3,
                maxLines = 6,
                modifier = Modifier.fillMaxWidth(),
            )

            if (!meta.error.isNullOrBlank()) {
                Text(
                    text = meta.error,
                    color = colors.statusError,
                    fontSize = 12.sp,
                )
            }

            Button(
                onClick = {
                    onSubmit(
                        selectedWorkspaceId,
                        selectedProviderId,
                        selectedModelId,
                        selectedEffort,
                        selectedPolicy,
                        useWorktree,
                        selectedBaseBranch.takeIf { useWorktree },
                        prompt,
                    )
                },
                enabled = !meta.isSubmitting &&
                    selectedWorkspaceId.isNotBlank() &&
                    selectedProviderId.isNotBlank() &&
                    prompt.isNotBlank(),
                modifier = Modifier.fillMaxWidth(),
                colors = ButtonDefaults.buttonColors(
                    containerColor = colors.accent,
                    contentColor = colors.textOnAccent,
                ),
            ) {
                if (meta.isSubmitting) {
                    CircularProgressIndicator(
                        modifier = Modifier.size(18.dp),
                        strokeWidth = 2.dp,
                        color = colors.textOnAccent,
                    )
                } else {
                    Text(stringResource(R.string.new_task_create))
                }
            }

            Spacer(modifier = Modifier.height(20.dp))
        }
    }
}

@Composable
private fun SectionLabel(text: String) {
    Text(
        text = text,
        color = BraidTheme.colors.textSecondary,
        fontSize = 12.sp,
        fontWeight = FontWeight.Medium,
    )
}

internal fun providerMatchesHost(id: String, host: String?): Boolean =
    if (host == null) !id.startsWith("ssh:") else id.startsWith("ssh:$host:")
