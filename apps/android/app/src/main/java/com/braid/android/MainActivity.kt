package com.braid.android

import android.content.Intent
import android.os.Build
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.viewModels
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import com.braid.android.service.BraidNotificationManager
import com.braid.android.ui.BraidApp
import com.braid.android.ui.BraidViewModel

class MainActivity : ComponentActivity() {

    private val viewModel: BraidViewModel by viewModels {
        val app = application as BraidApplication
        BraidViewModel.Factory(
            repository = app.repository,
            defaultDeviceName = Build.MODEL.orEmpty().ifBlank { "Android" },
            appVersion = BuildConfig.VERSION_NAME,
        )
    }

    private var deepLinkPairingUri by mutableStateOf<String?>(null)
    private var launchTaskId by mutableStateOf<String?>(null)
    private var launchOpenApprovals by mutableStateOf(false)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        consumeIntent(intent)

        setContent {
            BraidApp(
                viewModel = viewModel,
                initialPairingUri = deepLinkPairingUri,
                initialTaskId = launchTaskId,
                initialOpenApprovals = launchOpenApprovals,
            )
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        consumeIntent(intent)
    }

    override fun onStart() {
        super.onStart()
        (application as BraidApplication).repository.onAppForeground()
    }

    private fun consumeIntent(intent: Intent?) {
        if (intent == null) return
        val dataUri = intent.dataString
        if (dataUri != null && dataUri.startsWith("braid://pair", ignoreCase = true)) {
            deepLinkPairingUri = dataUri
        }
        val taskId = intent.getStringExtra(BraidNotificationManager.EXTRA_TASK_ID)
        val openApprovals = intent.getBooleanExtra(BraidNotificationManager.EXTRA_OPEN_APPROVALS, false)
        if (!taskId.isNullOrBlank()) {
            launchTaskId = taskId
        }
        if (openApprovals) {
            launchOpenApprovals = true
        }
    }
}
