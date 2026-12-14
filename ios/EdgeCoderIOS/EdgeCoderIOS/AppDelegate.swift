import UIKit
import BackgroundTasks

// MARK: - Background task identifiers
// Register these in Xcode → Signing & Capabilities → Background Tasks
// (or the entitlements file). BGProcessingTask is used for long-running
// compute bursts; BGAppRefreshTask wakes the app briefly to heartbeat.
private let bgProcessingTaskId = "io.edgecoder.ios.runtime"
private let bgRefreshTaskId    = "io.edgecoder.ios.heartbeat"
/// Keeps the process around for BLE mesh inference while charging (CoreBluetooth's background modes
/// keep the radio itself alive).
private let bgBLEMeshTaskId    = "io.edgecoder.ble-mesh"

final class AppDelegate: NSObject, UIApplicationDelegate {

    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
        registerBackgroundTasks()
        return true
    }

    // MARK: - Background task registration

    private func registerBackgroundTasks() {
        // Long-running processing task: keeps the runtime loop alive while
        // backgrounded. iOS may grant up to several minutes of runtime.
        BGTaskScheduler.shared.register(
            forTaskWithIdentifier: bgProcessingTaskId,
            using: nil
        ) { task in
            self.handleProcessingTask(task as! BGProcessingTask)
        }

        // Short refresh task: heartbeat-only wake when processing task isn't running.
        BGTaskScheduler.shared.register(
            forTaskWithIdentifier: bgRefreshTaskId,
            using: nil
        ) { task in
            self.handleRefreshTask(task as! BGAppRefreshTask)
        }

        BGTaskScheduler.shared.register(
            forTaskWithIdentifier: bgBLEMeshTaskId,
            using: nil
        ) { task in
            guard let processingTask = task as? BGProcessingTask else { return }
            processingTask.expirationHandler = {
                processingTask.setTaskCompleted(success: false)
            }
            Task {
                // Schedule the next one before completing.
                Self.scheduleBLEMeshTask()
                processingTask.setTaskCompleted(success: true)
            }
        }
    }

    // MARK: - Background task handlers

    private func handleProcessingTask(_ task: BGProcessingTask) {
        // Re-schedule immediately so we chain tasks after iOS terminates this one.
        Self.scheduleProcessingTask()
        Self.scheduleRefreshTask()

        // Keep the process alive until iOS cancels the background task; the runtime loop
        // (SwarmRuntimeController) sends the heartbeats.
        let runtimeTask = Task {
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 15_000_000_000)
            }
        }

        task.expirationHandler = {
            runtimeTask.cancel()
        }

        // The task completes when the loop above exits (on cancellation).
        Task {
            _ = await runtimeTask.result
            task.setTaskCompleted(success: true)
        }
    }

    private func handleRefreshTask(_ task: BGAppRefreshTask) {
        Self.scheduleRefreshTask()

        // Heartbeats are sent by the runtime loop; this wake only re-schedules.
        task.setTaskCompleted(success: true)
    }

    // MARK: - Schedule background tasks

    /// Called when the app goes to the background.
    static func scheduleBackgroundTasks() {
        scheduleBLEMeshTask()
        scheduleProcessingTask()
        scheduleRefreshTask()
    }

    static func scheduleBLEMeshTask() {
        let request = BGProcessingTaskRequest(identifier: bgBLEMeshTaskId)
        request.requiresNetworkConnectivity = false
        request.requiresExternalPower = true
        request.earliestBeginDate = Date(timeIntervalSinceNow: 60) // 1 minute
        do {
            try BGTaskScheduler.shared.submit(request)
        } catch {
            print("[App] failed to schedule background BLE task: \(error)")
        }
    }

    static func scheduleProcessingTask() {
        let request = BGProcessingTaskRequest(identifier: bgProcessingTaskId)
        request.requiresNetworkConnectivity = false  // also runs in BT Local mode
        request.requiresExternalPower = true
        request.earliestBeginDate = Date(timeIntervalSinceNow: 1)
        try? BGTaskScheduler.shared.submit(request)
    }

    static func scheduleRefreshTask() {
        let request = BGAppRefreshTaskRequest(identifier: bgRefreshTaskId)
        request.earliestBeginDate = Date(timeIntervalSinceNow: 15 * 60) // 15 min
        try? BGTaskScheduler.shared.submit(request)
    }
}
