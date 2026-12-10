package com.braid.android

import android.app.Application
import com.braid.android.data.storage.AndroidGatewayStorage
import com.braid.android.domain.GatewayRepository
import com.braid.android.service.BraidNotificationManager
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch

class BraidApplication : Application() {

    val appScope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    lateinit var storage: AndroidGatewayStorage
        private set

    lateinit var repository: GatewayRepository
        private set

    lateinit var notificationManager: BraidNotificationManager
        private set

    override fun onCreate() {
        super.onCreate()
        storage = AndroidGatewayStorage(this)
        repository = GatewayRepository(storage = storage, scope = appScope)
        notificationManager = BraidNotificationManager(this).also { it.ensureChannels() }

        appScope.launch {
            repository.notifications.collect { notif ->
                if (repository.preferences.value.notificationsEnabled) {
                    notificationManager.showGatewayNotification(notif)
                }
            }
        }
    }
}
