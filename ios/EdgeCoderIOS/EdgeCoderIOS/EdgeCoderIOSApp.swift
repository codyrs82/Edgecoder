import SwiftUI
import BackgroundTasks

@main
struct EdgeCoderIOSApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate
    @StateObject private var sessionStore = SessionStore()
    @StateObject private var swarmRuntime = SwarmRuntimeController.shared
    @StateObject private var conversationStore: ConversationStore
    /// Chat sync with your account (the desktop's Chat and Code history; chats made here go up).
    @StateObject private var conversationSync: ConversationSync
    /// Files shared to EdgeCoder from other apps (the share extension), from the portal's share inbox.
    @StateObject private var shareInbox: ShareInbox
    @StateObject private var chatRouter = ChatRouter(
        modelManager: SwarmRuntimeController.shared.modelManager,
        swarmRuntime: SwarmRuntimeController.shared,
        bleMeshManager: SwarmRuntimeController.shared.bleMeshManager
    )
    @StateObject private var purchasePolicy = PurchasePolicy.shared
    @StateObject private var networkStatus = NetworkStatusStore()
    @Environment(\.scenePhase) private var scenePhase
    @AppStorage(AppearancePreference.storageKey) private var appearance = AppearancePreference.defaultValue.rawValue

    init() {
        let store = ConversationStore()
        _conversationStore = StateObject(wrappedValue: store)
        // Screenshot fixtures never read or write the account's chats.
        let sync = ConversationSync(store: store, enabled: !DrawerFixture.isEnabled && !ChatFixture.isEnabled)
        // End-to-end encrypted chats (docs/chat-e2e.md): opened on pull, behind the dev switch (off by default).
        if ChatE2EFeature.isAvailable {
            sync.e2eOpener = { userId, conversationId, head, messages in
                let kids = Set(messages.compactMap { $0.e2e?.chatKid } + [head.e2eTitle?.kid, head.e2eMeta?.kid].compactMap { $0 })
                await ChatE2EClient.shared.ensureLoaded(userId: userId, kids: kids)
                return ChatE2EClient.shared.open(conversationId: conversationId, head: head, messages: messages)
            }
            // …and sealed on push; a phone without the current key sends nothing (sync.e2eLocked).
            sync.e2eSealer = ChatE2EClient.shared
            ChatE2EClient.shared.onChange = { [weak sync] in Task { await sync?.flush() } }
        }
        _conversationSync = StateObject(wrappedValue: sync)
        _shareInbox = StateObject(wrappedValue: ShareInbox())
        // Full access and commands to a Mac: the portal's step-up, asked for and retried in APIClient.
        StepUpCoordinator.install()
        // Register background tasks for BLE mesh and inference
        BGTaskScheduler.shared.register(
            forTaskWithIdentifier: "io.edgecoder.ble-mesh",
            using: nil
        ) { task in
            guard let processingTask = task as? BGProcessingTask else { return }
            processingTask.expirationHandler = {
                processingTask.setTaskCompleted(success: false)
            }
            // Keep BLE alive — CoreBluetooth handles this natively with background modes,
            // but this task ensures the process stays active for inference
            Task {
                // Schedule the next background task before completing
                EdgeCoderIOSApp.scheduleBackgroundBLETask()
                processingTask.setTaskCompleted(success: true)
            }
        }
    }

    var body: some Scene {
        WindowGroup {
            RootTabView()
                .environmentObject(sessionStore)
                .environmentObject(swarmRuntime)
                .environmentObject(conversationStore)
                .environmentObject(conversationSync)
                .environmentObject(shareInbox)
                .onOpenURL { url in
                    // edgecoder://share: look for files shared to EdgeCoder now.
                    if url.scheme == ShareHandoff.openURL.scheme, url.host == ShareHandoff.openURL.host { shareInbox.check() }
                }
                .environmentObject(chatRouter)
                .environmentObject(purchasePolicy)
                .environmentObject(networkStatus)
                .preferredColorScheme(AppearancePreference.from(appearance).colorScheme)
                .onReceive(
                    NotificationCenter.default.publisher(
                        for: UIApplication.didEnterBackgroundNotification
                    )
                ) { _ in
                    // Schedule background tasks whenever the app backgrounds
                    AppDelegate.scheduleBackgroundTasksIfNeeded()
                }
        }
        .onChange(of: scenePhase) { _, newPhase in
            switch newPhase {
            case .background:
                // Auto-save active conversations when backgrounding
                EdgeCoderIOSApp.scheduleBackgroundBLETask()
                print("[App] entered background — BLE background modes active, task scheduled")
            case .active:
                print("[App] entered foreground")
                // Files shared to EdgeCoder while it wasn't open.
                shareInbox.check()
            default:
                break
            }
        }
    }

    static func scheduleBackgroundBLETask() {
        let request = BGProcessingTaskRequest(identifier: "io.edgecoder.ble-mesh")
        request.requiresNetworkConnectivity = false
        request.requiresExternalPower = true
        request.earliestBeginDate = Date(timeIntervalSinceNow: 60) // 1 minute
        do {
            try BGTaskScheduler.shared.submit(request)
        } catch {
            print("[App] failed to schedule background BLE task: \(error)")
        }
    }
}
