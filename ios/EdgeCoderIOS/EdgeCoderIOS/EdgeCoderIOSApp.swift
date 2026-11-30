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
        _conversationSync = StateObject(wrappedValue: ConversationSync(store: store, enabled: !DrawerFixture.isEnabled && !ChatFixture.isEnabled))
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
