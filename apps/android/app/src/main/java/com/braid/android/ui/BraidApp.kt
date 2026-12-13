package com.braid.android.ui

import androidx.compose.foundation.layout.*
import androidx.compose.material.icons.filled.Add
import androidx.compose.material3.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.unit.dp
import android.Manifest
import android.os.Build
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.List
import androidx.compose.material.icons.filled.CheckCircle
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material3.Badge
import androidx.compose.material3.BadgedBox
import androidx.compose.material3.Icon
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.navigation.NavType
import androidx.navigation.compose.NavHost
import androidx.navigation.compose.composable
import androidx.navigation.compose.currentBackStackEntryAsState
import androidx.navigation.compose.rememberNavController
import androidx.navigation.navArgument
import com.braid.android.R
import com.braid.android.domain.ConnectionState
import com.braid.android.domain.TranscriptState
import com.braid.android.service.GatewayKeepAliveService
import com.braid.android.ui.screens.ApprovalsScreen
import com.braid.android.ui.screens.ConversationScreen
import com.braid.android.ui.screens.DiffScreen
import com.braid.android.ui.screens.NewTaskSheet
import com.braid.android.ui.screens.PairingScreen
import com.braid.android.ui.screens.SettingsScreen
import com.braid.android.ui.screens.TaskListScreen
import com.braid.android.ui.theme.BraidTheme

private object Routes {
    const val PAIRING = "pairing"
    const val TASKS = "tasks"
    const val APPROVALS = "approvals"
    const val SETTINGS = "settings"
    const val CONVERSATION = "conversation/{taskId}"
    const val DIFF = "diff/{taskId}"

    fun conversation(taskId: String) = "conversation/$taskId"
    fun diff(taskId: String) = "diff/$taskId"
}

@Composable
fun BraidApp(
    viewModel: BraidViewModel,
    initialPairingUri: String? = null,
    initialTaskId: String? = null,
    initialOpenApprovals: Boolean = false,
) {
    val context = LocalContext.current
    val navController = rememberNavController()

    val preferences by viewModel.preferences.collectAsStateWithLifecycle()
    val sessionConfig by viewModel.sessionConfig.collectAsStateWithLifecycle()
    val connectionState by viewModel.connectionState.collectAsStateWithLifecycle()
    val tasks by viewModel.tasks.collectAsStateWithLifecycle()
    val filteredTasks by viewModel.filteredTasks.collectAsStateWithLifecycle()
    val workspaces by viewModel.workspaces.collectAsStateWithLifecycle()
    val providers by viewModel.providers.collectAsStateWithLifecycle()
    val pendingApprovals by viewModel.pendingApprovals.collectAsStateWithLifecycle()
    val loading by viewModel.repository.loadingTaskIds.collectAsStateWithLifecycle()
    val questions by viewModel.repository.pendingQuestions.collectAsStateWithLifecycle()
    val inboxSize = com.braid.android.domain.inboxCount(pendingApprovals.size, questions.size)
    val transcripts by viewModel.transcripts.collectAsStateWithLifecycle()
    val selectedFilter by viewModel.selectedFilter.collectAsStateWithLifecycle()
    val searchQuery by viewModel.searchQuery.collectAsStateWithLifecycle()
    val pairingState by viewModel.pairingState.collectAsStateWithLifecycle()
    val submittingApprovals by viewModel.submittingApprovals.collectAsStateWithLifecycle()
    val sendingTaskIds by viewModel.sendingPromptTaskIds.collectAsStateWithLifecycle()
    val conversationError by viewModel.conversationError.collectAsStateWithLifecycle()
    val diffState by viewModel.diffState.collectAsStateWithLifecycle()
    val diagnosticsState by viewModel.diagnosticsState.collectAsStateWithLifecycle()
    val newTaskMeta by viewModel.newTaskMeta.collectAsStateWithLifecycle()
    val isRefreshing by viewModel.isRefreshing.collectAsStateWithLifecycle()
    val lastSyncError by viewModel.lastSyncError.collectAsStateWithLifecycle()
    val modelsCache by viewModel.providerModelsCache.collectAsStateWithLifecycle()

    var showNewTaskSheet by remember { mutableStateOf(false) }

    val notificationPermissionLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.RequestPermission(),
    ) { /* User decision respected silently */ }

    // Sync optional foreground service with preference
    LaunchedEffect(preferences.keepAliveEnabled, viewModel.repository.isAuthenticatedOrMock) {
        if (preferences.keepAliveEnabled && viewModel.repository.isAuthenticatedOrMock) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
            }
            GatewayKeepAliveService.start(context)
        } else {
            GatewayKeepAliveService.stop(context)
        }
    }

    // Handle deep link braid://pair?...
    LaunchedEffect(initialPairingUri) {
        if (!initialPairingUri.isNullOrBlank()) {
            viewModel.applyPairingUri(initialPairingUri)
            navController.navigate(Routes.PAIRING) { launchSingleTop = true }
        }
    }

    // Handle notification tap
    LaunchedEffect(initialTaskId, initialOpenApprovals) {
        if (viewModel.repository.isAuthenticatedOrMock) {
            if (initialOpenApprovals) {
                navController.navigate(Routes.APPROVALS) { launchSingleTop = true }
            } else if (!initialTaskId.isNullOrBlank()) {
                navController.navigate(Routes.conversation(initialTaskId)) { launchSingleTop = true }
            }
        }
    }

    // Redirect to Pairing screen when device is revoked (401 / WS 4401)
    LaunchedEffect(connectionState) {
        if (connectionState is ConnectionState.AuthRevoked) {
            navController.navigate(Routes.PAIRING) {
                popUpTo(0) { inclusive = true }
                launchSingleTop = true
            }
        }
    }

    val startDestination = remember {
        if (viewModel.repository.isAuthenticatedOrMock) Routes.TASKS else Routes.PAIRING
    }

    BraidTheme(themePreference = preferences.theme) {
        val colors = BraidTheme.colors
        val backStackEntry by navController.currentBackStackEntryAsState()
        val currentRoute = backStackEntry?.destination?.route
        val showBottomBar = currentRoute in setOf(Routes.TASKS, Routes.APPROVALS, Routes.SETTINGS)

        if (showNewTaskSheet) {
            NewTaskSheet(
                workspaces = workspaces,
                providers = providers,
                meta = newTaskMeta,
                onLoadModels = viewModel::loadModelsForProvider,
                onLoadBranches = viewModel::loadBranchesForWorkspace,
                onDismiss = { showNewTaskSheet = false },
                onSubmit = { wsId, provider, model, effort, policy, useWt, baseBranch, prompt ->
                    viewModel.createTask(
                        workspaceId = wsId,
                        provider = provider,
                        model = model,
                        effort = effort,
                        approvalPolicy = policy,
                        useWorktree = useWt,
                        baseBranch = baseBranch,
                        promptText = prompt,
                    ) { created ->
                        showNewTaskSheet = false
                        navController.navigate(Routes.conversation(created.id))
                    }
                },
            )
        }

        BoxWithConstraints(Modifier.fillMaxSize()) {
            val wide = maxWidth >= 720.dp
            val selectedId = backStackEntry?.arguments?.getString("taskId")
            val taskRoute = currentRoute in setOf(Routes.TASKS, Routes.CONVERSATION, Routes.DIFF)
            val hits by viewModel.hits.collectAsStateWithLifecycle()
            val taskList: @Composable () -> Unit = {
                TaskListScreen(
                    tasks = filteredTasks,
                    selectedId = selectedId,
                    wide = wide,
                    onPatch = viewModel::patchTask,
                    onDelete = { id ->
                        viewModel.deleteTask(id) {
                            if (navController.currentBackStackEntry?.arguments?.getString("taskId") == id) {
                                navController.popBackStack(Routes.TASKS, false)
                            }
                        }
                    },
                    hits = hits,
                    workspaces = workspaces,
                    connectionState = connectionState,
                    selectedFilter = selectedFilter,
                    searchQuery = searchQuery,
                    isRefreshing = isRefreshing,
                    lastError = lastSyncError,
                    onSelectFilter = viewModel::selectFilter,
                    onSearchQueryChange = viewModel::updateSearchQuery,
                    onRefresh = viewModel::refreshAll,
                    onOpenTask = { taskId ->
                        if (taskId != selectedId || currentRoute == Routes.DIFF) {
                            navController.navigate(Routes.conversation(taskId)) {
                                popUpTo(Routes.TASKS)
                                launchSingleTop = true
                            }
                        }
                    },
                    onNewTaskClick = { showNewTaskSheet = true },
                    onStatusPillClick = {
                        navController.navigate(Routes.SETTINGS) { launchSingleTop = true }
                    },
                )
            }
            val destinations: @Composable (DestinationContent) -> Unit = { Destination ->
                Destination(
                    taskRoute,
                    {
                        if (!wide || !taskRoute) navController.navigate(Routes.TASKS) {
                            popUpTo(Routes.TASKS) { inclusive = false }
                            launchSingleTop = true
                        }
                    },
                    { Icon(Icons.AutoMirrored.Filled.List, contentDescription = null) },
                    { Text(stringResource(R.string.nav_tasks)) },
                )
                Destination(
                    currentRoute == Routes.APPROVALS,
                    {
                        navController.navigate(Routes.APPROVALS) {
                            popUpTo(Routes.TASKS) { inclusive = false }
                            launchSingleTop = true
                        }
                    },
                    {
                        BadgedBox(
                            badge = {
                                if (inboxSize > 0) {
                                    Badge(
                                        containerColor = colors.statusApproval,
                                        contentColor = colors.textOnAccent,
                                    ) {
                                        Text(inboxSize.toString())
                                    }
                                }
                            },
                        ) {
                            Icon(Icons.Default.CheckCircle, contentDescription = null)
                        }
                    },
                    { Text(stringResource(R.string.nav_approvals)) },
                )
                Destination(
                    currentRoute == Routes.SETTINGS,
                    {
                        navController.navigate(Routes.SETTINGS) {
                            popUpTo(Routes.TASKS) { inclusive = false }
                            launchSingleTop = true
                        }
                    },
                    { Icon(Icons.Default.Settings, contentDescription = null) },
                    { Text(stringResource(R.string.nav_settings)) },
                )
            }
            Scaffold(
                containerColor = colors.bgApp,
                bottomBar = {
                    if (showBottomBar && !wide) NavigationBar(containerColor = colors.bgPanel) {
                        destinations { selected, onClick, icon, label ->
                            NavigationBarItem(selected, onClick, icon, label = label)
                        }
                    }
                },
            ) { innerPadding ->
                Row(Modifier.fillMaxSize().padding(bottom = innerPadding.calculateBottomPadding())) {
                    if (wide && currentRoute != Routes.PAIRING) {
                        NavigationRail(containerColor = colors.bgPanel, header = {
                            FilledIconButton({ showNewTaskSheet = true }) {
                                Icon(Icons.Default.Add, stringResource(R.string.tasks_new))
                            }
                        }) {
                            destinations { selected, onClick, icon, label ->
                                NavigationRailItem(selected, onClick, icon, label = label)
                            }
                        }
                        if (taskRoute) {
                            Box(Modifier.width(340.dp).fillMaxHeight()) { taskList() }
                            VerticalDivider(color = colors.border)
                        }
                    }
                    NavHost(
                        navController = navController,
                        startDestination = startDestination,
                    ) {
                        composable(Routes.PAIRING) {
                            PairingScreen(
                                state = pairingState,
                                onUrlChange = viewModel::updatePairingUrl,
                                onCodeChange = viewModel::updatePairingCode,
                                onDeviceNameChange = viewModel::updatePairingDeviceName,
                                onApplyPairingUri = viewModel::applyPairingUri,
                                onCheckHost = viewModel::checkHostHealth,
                                onSubmitPairing = {
                                    viewModel.submitPairing {
                                        navController.navigate(Routes.TASKS) {
                                            popUpTo(Routes.PAIRING) { inclusive = true }
                                        }
                                    }
                                },
                                onLaunchMockDemo = {
                                    viewModel.launchMockDemo {
                                        navController.navigate(Routes.TASKS) {
                                            popUpTo(Routes.PAIRING) { inclusive = true }
                                        }
                                    }
                                },
                            )
                        }

                        composable(Routes.TASKS) {
                            if (!wide) taskList() else Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                                Text(stringResource(R.string.choose_task), color = colors.textSecondary)
                            }
                        }

                        composable(Routes.APPROVALS) {
                            ApprovalsScreen(
                                approvals = pendingApprovals,
                                questions = questions,
                                error = conversationError,
                                onAnswer = viewModel::respondQuestion,
                                submittingIds = submittingApprovals,
                                onRespond = viewModel::respondApproval,
                                onOpenTask = { taskId ->
                                    navController.navigate(Routes.conversation(taskId))
                                },
                                onRefresh = viewModel::refreshAll,
                            )
                        }

                        composable(Routes.SETTINGS) {
                            SettingsScreen(
                                preferences = preferences,
                                sessionConfig = sessionConfig,
                                connectionState = connectionState,
                                diagnostics = diagnosticsState,
                                onDensity = viewModel.repository::updateDensity,
                                onSelectTheme = viewModel::setTheme,
                                onToggleKeepAlive = viewModel::setKeepAlive,
                                onToggleNotifications = { enabled ->
                                    if (enabled && Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                                        notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
                                    }
                                    viewModel.setNotificationsEnabled(enabled)
                                },
                                onSwitchToMock = { viewModel.launchMockDemo() },
                                onSwitchToRemote = {
                                    viewModel.switchToRemoteMode {
                                        navController.navigate(Routes.PAIRING)
                                    }
                                },
                                onOpenPairing = { navController.navigate(Routes.PAIRING) },
                                onRunDiagnostics = viewModel::runConnectionDiagnostics,
                                onUnpair = {
                                    GatewayKeepAliveService.stop(context)
                                    viewModel.unpair {
                                        navController.navigate(Routes.PAIRING) {
                                            popUpTo(0) { inclusive = true }
                                        }
                                    }
                                },
                            )
                        }

                        composable(
                            route = Routes.CONVERSATION,
                            arguments = listOf(navArgument("taskId") { type = NavType.StringType }),
                        ) { entry ->
                            val taskId = entry.arguments?.getString("taskId").orEmpty()
                            val task = tasks.firstOrNull { it.id == taskId }
                            val transcript = transcripts[taskId] ?: TranscriptState()
                            val providerInfo = providers.firstOrNull { it.id == task?.provider }
                            val availableModels = task?.provider?.let { modelsCache[it] }.orEmpty()

                            LaunchedEffect(taskId) {
                                if (taskId.isNotBlank()) viewModel.openTask(taskId)
                            }

                            ConversationScreen(
                                task = task,
                                transcript = transcript,
                                wide = wide,
                                onRefresh = viewModel::refreshAll,
                                taskId = taskId,
                                onAnswer = viewModel::respondQuestion,
                                pendingPrompt = questions.any { it.taskId == taskId && it.mode == com.braid.android.data.protocol.QuestionReplyMode.PromptReply },
                                density = preferences.density,
                                loading = taskId in loading || (taskId !in transcripts && conversationError == null),
                                availableModels = availableModels,
                                supportsImages = providerInfo?.capabilities?.images ?: true,
                                isSending = sendingTaskIds.contains(taskId),
                                submittingApprovals = submittingApprovals,
                                errorMessage = conversationError,
                                onBack = {
                                    viewModel.closeTask()
                                    navController.popBackStack()
                                },
                                onOpenDiff = { path ->
                                    viewModel.loadTaskDiff(taskId, path)
                                    navController.navigate(Routes.diff(taskId))
                                },
                                onCancel = { viewModel.cancelTask(taskId) },
                                onRetry = { viewModel.retryTask(taskId) },
                                onSendPrompt = { blocks, onSent -> viewModel.sendPrompt(taskId, blocks, onSent) },
                                onRespondApproval = { reqId, optId -> viewModel.respondApproval(taskId, reqId, optId) },
                                onUpdateModelAndEffort = { model, effort ->
                                    viewModel.updateTaskModelAndEffort(taskId, model, effort)
                                },
                            )
                        }

                        composable(
                            route = Routes.DIFF,
                            arguments = listOf(navArgument("taskId") { type = NavType.StringType }),
                        ) { entry ->
                            val taskId = entry.arguments?.getString("taskId").orEmpty()
                            LaunchedEffect(taskId) {
                                if (taskId.isNotBlank() && diffState.taskId != taskId) {
                                    viewModel.loadTaskDiff(taskId)
                                }
                            }
                            DiffScreen(
                                state = diffState,
                                wide = wide,
                                onSelectFile = { path -> viewModel.selectDiffFile(taskId, path) },
                                onBack = { navController.popBackStack() },
                            )
                        }
                    }
                }
            }
        }
    }
}

private typealias DestinationContent = @Composable (
    selected: Boolean, onClick: () -> Unit, icon: @Composable () -> Unit, label: @Composable () -> Unit,
) -> Unit
