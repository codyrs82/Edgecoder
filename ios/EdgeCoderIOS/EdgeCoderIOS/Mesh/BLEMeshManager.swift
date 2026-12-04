// BLEMeshManager.swift
// EdgeCoderIOS
//
// CoreBluetooth-based mesh manager that handles scanning for nearby
// BLE peers, advertising this device's capabilities, and maintaining
// a live list of discovered peers with automatic stale-peer eviction.
// Supports bidirectional BLE task routing:
//   - Receives task requests via GATT writes, runs local inference, returns results via notify.
//   - Sends task requests to discovered peers (e.g. Mac) by writing to their GATT task char.
//   - #63: after a completed task, the requester sends the final credit transaction back over the
//     same characteristics (`type: "cosign"`); the provider checks it and signs the canonical v3
//     bytes (BLETxV3), the requester adds its signature, and only then is it written to OfflineLedger.
//   - Sealed requests (BLESeal), as on a Mac: this device answers one without a mesh token only from a
//     device the user allowed here (BLEOfflineConsent, pinned key), and, while offline, sends its own
//     prompts only to allowed nearby devices, sealed to the key pinned for each. Free: no co-sign.

import CoreBluetooth
import CryptoKit
import Foundation

struct BLEPeer {
    let agentId: String
    let model: String
    let modelParamSize: Double
    let memoryMB: Int
    let batteryPct: Int
    let currentLoad: Int
    let deviceType: String
    var rssi: Int
    var lastSeenAt: Date
    /// The seal key it publishes (base64, BLESeal), pinned when the user allows it.
    var sealKey: String? = nil
    /// The pairing-code exchange it speaks (BLEPair.version); nil: allowed without a code.
    var pair: Int? = nil
}

/// Closure type for handling incoming BLE task requests.
/// Takes a prompt string, returns (ok, output, durationMs).
typealias BLETaskHandler = @Sendable (String) async -> (ok: Bool, output: String, durationMs: Int)

/// A task this device served over BLE, kept so it can co-sign the requester's transaction (#63).
private struct ServedBLETask {
    let requesterId: String
    let taskHash: String
    let cpuMillis: Int64
    let servedAt: Date
    var signedTxId: String?
    var signedBytes: Data?
    var signature: String?
}

@MainActor
final class BLEMeshManager: NSObject, ObservableObject {
    static let shared = BLEMeshManager()

    @Published var isScanning = false
    @Published var isAdvertising = false
    @Published var discoveredPeers: [BLEPeer] = []
    @Published var isOffline = false
    @Published var bleTasksReceived = 0
    @Published var bleTasksCompleted = 0
    @Published var bleTasksSent = 0
    @Published var lastBLETaskResult: String = ""
    /// Credits (in millis) of the transactions this device co-signed as the provider this session.
    /// A display counter only; the credits settle when the requester syncs its offline ledger.
    @Published var bleCreditMillisCosigned: Int64 = 0

    private(set) var currentAgentId: String?
    /// Reward account the coordinator resolves for this agent (from /register); signed into BLE txs.
    var currentAccountId: String?
    /// The Keychain agent key (KeychainEd25519): signs this device's side of BLE credit transactions.
    var signingKey: Curve25519.Signing.PrivateKey?
    /// This device's seal key for sealed requests, derived from the agent key (stable across launches).
    private var sealKey: Curve25519.KeyAgreement.PrivateKey? { signingKey.map(BLESeal.sealKey(from:)) }
    /// Pairing codes (BLEPair): pairings other devices asked for, answered whether or not serving.
    private var pairResponder: BLEPairResponder?
    private var pairResponderKey: Data?
    /// Pairings with a code another device asked for ("Allow <name>? Code 123 456" in Settings).
    @Published private(set) var incomingPairs: [BLEPairSession] = []
    /// Pairings started here whose code checked out, until allowed or cancelled.
    private var outgoingPairs: [String: BLEPairSession] = [:]
    private var outgoingPairHits: [String: [Date]] = [:]
    /// Sealed requests already answered (requestId|epk -> when it goes stale), so one can't be replayed.
    private var sealedSeen: [String: Date] = [:]
    private static let sealedMaxSkew: TimeInterval = 120
    /// Sealed requests per requester per minute (ble-sealed-responder.ts: 6 a minute).
    private var sealedHits: [String: [Date]] = [:]
    private static let sealedPerRequester = 6
    private static let sealedWindow: TimeInterval = 60
    /// The devices the user allowed ("Use my nearby devices over Bluetooth when offline"), read on
    /// every use so a change in Settings applies at once.
    var consentStore = BLEOfflineConsentStore.shared
    /// Sealed sends skipped for a missing or different key, logged once per device and key.
    private var sealedSkipLogged = Set<String>()
    /// Tasks served recently, by requestId, for the co-sign step.
    private var servedTasks: [String: ServedBLETask] = [:]
    private static let servedTaskTTL: TimeInterval = 15 * 60
    private var currentModel: String = ""
    private var currentModelParamSize: Double = 0

    private var centralManager: CBCentralManager?
    private var peripheralManager: CBPeripheralManager?
    private var connectedPeripherals: [CBPeripheral] = []

    /// Stored reference to the task response characteristic for sending notify updates
    private var taskResponseCharacteristic: CBMutableCharacteristic?

    /// Handler called when a remote peer writes a task request over BLE
    nonisolated(unsafe) var taskHandler: BLETaskHandler?
    /// Serving nearby machines: advertising this device and running the prompts they send. On the
    /// iPhone it runs only while charging or full (SwarmRuntimeController follows the battery state,
    /// HostingPowerPolicy). Scanning and sending this device's own requests (sendTask) do not depend on it.
    @Published private(set) var isServing = false
    /// Any nearby device can write a task request (no pairing or requester authentication yet, see
    /// #63), so at most one runs at a time, each central waits between requests, and prompts are capped.
    private var bleTaskInFlight = false
    private var lastBleTaskAt: [UUID: Date] = [:]
    private static let bleTaskMinInterval: TimeInterval = 5
    private static let bleTaskMaxPromptBytes = 16 * 1024

    // MARK: - Outbound Task Sending State

    /// Peripheral references keyed by agentId for reconnecting to send tasks
    private var peripheralsByAgentId: [String: CBPeripheral] = [:]

    /// Pending outbound exchange: continuation waiting for the reassembled response notify (nil on failure)
    private var outboundTaskContinuation: CheckedContinuation<Data?, Never>?
    private var outboundTaskRequestId: String?
    /// Distinguishes exchanges so a stale timeout cannot cancel a later one
    private var outboundExchangeId: UUID?
    /// JSON written to the peer's task-request characteristic for the current exchange
    private var outboundPayload: Data?
    /// Why the last exchange failed (connect/write errors, timeout)
    private var outboundError: String = ""

    /// Peripheral currently being used for an outbound task (to find its task chars)
    private var outboundPeripheral: CBPeripheral?

    override init() {
        super.init()
    }

    deinit {
        NotificationCenter.default.removeObserver(self)
    }

    // MARK: - Lifecycle

    /// Whether start() has run (and stop() hasn't since).
    var isStarted: Bool { centralManager != nil }

    func start() {
        guard centralManager == nil else { return }
        let bleQueue = DispatchQueue(label: "io.edgecoder.ble", qos: .utility)
        centralManager = CBCentralManager(delegate: self, queue: bleQueue)
        peripheralManager = CBPeripheralManager(delegate: self, queue: bleQueue)

        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleModelSwapStarted),
            name: .modelSwapStarted,
            object: nil
        )
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleModelDidChange(_:)),
            name: .modelDidChange,
            object: nil
        )
    }

    func stop() {
        isServing = false
        stopScanning()
        stopAdvertising()
        for peripheral in connectedPeripherals {
            centralManager?.cancelPeripheralConnection(peripheral)
        }
        connectedPeripherals.removeAll()
        // Peripherals belong to the central being dropped; a later start() finds them again.
        peripheralsByAgentId.removeAll()
        discoveredPeers.removeAll()
        centralManager = nil
        peripheralManager = nil
    }

    // MARK: - Central (Scanning)

    func startScanning() {
        guard let central = centralManager, central.state == .poweredOn else {
            isScanning = true
            return
        }
        central.scanForPeripherals(withServices: [BLEMeshConstants.serviceUUID], options: [
            CBCentralManagerScanOptionAllowDuplicatesKey: true
        ])
        isScanning = true
    }

    func stopScanning() {
        centralManager?.stopScan()
        isScanning = false
    }

    // MARK: - Serving nearby machines

    /// Start serving: advertise this device and run nearby machines' prompts with `handler`.
    func startServing(agentId: String, model: String, modelParamSize: Double, handler: @escaping BLETaskHandler) {
        taskHandler = handler
        isServing = true
        startAdvertising(agentId: agentId, model: model, modelParamSize: modelParamSize)
    }

    /// Stop serving: stop advertising and refuse new prompts (the requester gets a "failed" reply at
    /// once). The GATT service stays up until hosting stops or serving resumes, so a prompt already
    /// running still sends its reply and its credit co-sign (#63) can complete.
    func stopServing() {
        isServing = false
        peripheralManager?.stopAdvertising()
        isAdvertising = false
    }

    // MARK: - Peripheral (Advertising)

    func startAdvertising(agentId: String, model: String, modelParamSize: Double) {
        currentAgentId = agentId
        currentModel = model
        currentModelParamSize = modelParamSize
        guard let peripheral = peripheralManager, peripheral.state == .poweredOn else {
            isAdvertising = true
            return
        }
        setupAndAdvertise(peripheral: peripheral, agentId: agentId, model: model, modelParamSize: modelParamSize)
    }

    private func setupAndAdvertise(peripheral: CBPeripheralManager, agentId: String, model: String, modelParamSize: Double) {
        peripheral.removeAllServices()

        let service = CBMutableService(type: BLEMeshConstants.serviceUUID, primary: true)

        var identity: [String: Any] = [
            "agentId": agentId,
            "model": model,
            "modelParamSize": modelParamSize
        ]
        // The seal key a Mac pins when its user allows this device; it then seals prompts to it
        // (BLESeal in OfflineLedger.swift, src/mesh/ble/ble-seal.ts).
        if let key = sealKey {
            identity["sealKey"] = key.publicKey.rawRepresentation.base64EncodedString()
            // It speaks the pairing-code exchange (BLEPair, src/mesh/ble/ble-pair.ts).
            identity["pair"] = BLEPair.version
        }
        let identityData = try? JSONSerialization.data(withJSONObject: identity)

        let identityChar = CBMutableCharacteristic(
            type: BLEMeshConstants.peerIdentityUUID,
            properties: [.read],
            value: identityData,
            permissions: [.readable]
        )

        let capabilitiesChar = CBMutableCharacteristic(
            type: BLEMeshConstants.capabilitiesUUID,
            properties: [.read, .notify],
            value: nil,
            permissions: [.readable]
        )

        let taskRequestChar = CBMutableCharacteristic(
            type: BLEMeshConstants.taskRequestUUID,
            properties: [.write, .writeWithoutResponse],
            value: nil,
            permissions: [.writeable]
        )

        let taskRespChar = CBMutableCharacteristic(
            type: BLEMeshConstants.taskResponseUUID,
            properties: [.notify],
            value: nil,
            permissions: [.readable]
        )
        taskResponseCharacteristic = taskRespChar

        service.characteristics = [identityChar, capabilitiesChar, taskRequestChar, taskRespChar]
        peripheral.add(service)
        peripheral.startAdvertising([
            CBAdvertisementDataServiceUUIDsKey: [BLEMeshConstants.serviceUUID],
            CBAdvertisementDataLocalNameKey: "EC-\(agentId.prefix(8))"
        ])
        isAdvertising = true
    }

    func stopAdvertising() {
        peripheralManager?.stopAdvertising()
        peripheralManager?.removeAllServices()
        isAdvertising = false
    }

    // MARK: - Model Change Handlers

    @objc private func handleModelSwapStarted() {
        stopAdvertising()
    }

    @objc private func handleModelDidChange(_ notification: Notification) {
        guard let userInfo = notification.userInfo,
              let modelId = userInfo["modelId"] as? String,
              let paramSize = userInfo["paramSize"] as? Double else { return }
        stopAdvertising()
        // Not serving (on battery): remember the model for when serving resumes, but stay silent.
        currentModel = modelId
        currentModelParamSize = paramSize
        if isServing, let agentId = currentAgentId {
            startAdvertising(agentId: agentId, model: modelId, modelParamSize: paramSize)
        }
    }

    // MARK: - Peer Management

    func evictStalePeers() {
        let cutoff = Date().addingTimeInterval(-BLEMeshConstants.evictionIntervalSeconds)
        discoveredPeers.removeAll { $0.lastSeenAt < cutoff }
    }

    private func parsePeerIdentity(data: Data, rssi: Int, peripheral: CBPeripheral?) {
        guard let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let agentId = json["agentId"] as? String else { return }

        let model = json["model"] as? String ?? ""
        let modelParamSize = json["modelParamSize"] as? Double ?? 0
        // Its seal key (BLESeal), checked against the key pinned when it was allowed.
        let sealKey = (json["sealKey"] as? String).flatMap { BLEOfflineConsent.isSealKey($0) ? $0 : nil }
        let pair = (json["pair"] as? Int).flatMap { $0 > 0 && $0 < 100 ? $0 : nil }

        // Store peripheral reference for outbound task sending
        if let p = peripheral {
            peripheralsByAgentId[agentId] = p
        }

        if let idx = discoveredPeers.firstIndex(where: { $0.agentId == agentId }) {
            discoveredPeers[idx].rssi = rssi
            discoveredPeers[idx].lastSeenAt = Date()
            discoveredPeers[idx].sealKey = sealKey
            discoveredPeers[idx].pair = pair
        } else {
            discoveredPeers.append(BLEPeer(
                agentId: agentId,
                model: model,
                modelParamSize: modelParamSize,
                memoryMB: 0,
                batteryPct: 0,
                currentLoad: 0,
                deviceType: "laptop",
                rssi: rssi,
                lastSeenAt: Date(),
                sealKey: sealKey,
                pair: pair
            ))
            print("[BLE] discovered peer: \(agentId) (model: \(model), rssi: \(rssi))")
        }
    }

    // MARK: - Inbound BLE Task Handling (receive from Mac)

    private func handleIncomingTaskRequest(data: Data, central: CBCentral) {
        guard let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            print("[BLE] malformed task request data")
            return
        }
        if json["type"] as? String == "cosign" {
            handleCosignRequest(json, central: central)
            return
        }
        if json["type"] as? String == "sealed_task" {
            handleSealedTaskRequest(json, central: central)
            return
        }
        guard let requestId = json["requestId"] as? String,
              let task = json["task"] as? String,
              let requesterId = json["requesterId"] as? String else {
            print("[BLE] malformed task request data")
            return
        }

        // The prompt is not logged: it is the requester's data.
        print("[BLE] received task request \(requestId) from \(requesterId) (\(task.utf8.count) bytes)")

        // F2 (security audit 2026-12-03): a plain request proves nothing about who sent it (its
        // requesterId is only a claim), so it runs nothing here. Allowed devices send sealed requests
        // that prove the key pinned for them (handleSealedTaskRequest).
        guard consentStore.load().admitsUnsealedTask(requesterId: requesterId) else {
            print("[BLE] task request \(requestId) refused: not sealed by an allowed device")
            let providerId = currentAgentId ?? "unknown"
            let refusal: [String: Any] = [
                "requestId": requestId,
                "providerId": providerId,
                "providerAccountId": currentAccountId ?? providerId,
                "status": "failed",
                "output": "not_allowed",
                "cpuSeconds": 0,
                "providerSignature": ""
            ]
            if let data = try? JSONSerialization.data(withJSONObject: refusal) {
                sendNotify(data, to: central, label: "task \(requestId)")
            }
            return
        }

        // Unplugged since the requester found us: say so at once instead of letting it wait out a timeout.
        guard isServing else {
            print("[BLE] task request \(requestId) refused: not serving (on battery)")
            let providerId = currentAgentId ?? "unknown"
            let refusal: [String: Any] = [
                "requestId": requestId,
                "providerId": providerId,
                "providerAccountId": currentAccountId ?? providerId,
                "status": "failed",
                "output": HostingPowerPolicy.notChargingReply,
                "cpuSeconds": 0,
                "providerSignature": ""
            ]
            if let data = try? JSONSerialization.data(withJSONObject: refusal) {
                sendNotify(data, to: central, label: "task \(requestId)")
            }
            return
        }
        guard let handler = taskHandler else {
            print("[BLE] no task handler registered")
            return
        }
        guard task.utf8.count <= Self.bleTaskMaxPromptBytes else {
            print("[BLE] task request \(requestId) refused: prompt too large")
            return
        }
        guard !bleTaskInFlight else {
            print("[BLE] task request \(requestId) refused: another BLE task is running")
            return
        }
        let centralId = central.identifier
        let now = Date()
        if let last = lastBleTaskAt[centralId], now.timeIntervalSince(last) < Self.bleTaskMinInterval {
            print("[BLE] task request \(requestId) refused: too soon after the previous one")
            return
        }
        lastBleTaskAt[centralId] = now
        bleTaskInFlight = true

        bleTasksReceived += 1

        Task {
            defer { bleTaskInFlight = false }
            let result = await handler(task)
            let cpuMillis = Int64(max(0, result.durationMs))
            let providerId = currentAgentId ?? "unknown"

            if result.ok {
                // #63: remember what we served so we can co-sign the requester's final transaction.
                pruneServedTasks()
                servedTasks[requestId] = ServedBLETask(
                    requesterId: requesterId,
                    taskHash: BLETxV3.sha256Hex(task),
                    cpuMillis: cpuMillis,
                    servedAt: Date()
                )
            }

            let response: [String: Any] = [
                "requestId": requestId,
                "providerId": providerId,
                "providerAccountId": currentAccountId ?? providerId,
                "status": result.ok ? "completed" : "failed",
                "output": result.output,
                "cpuSeconds": Double(cpuMillis) / 1000.0,
                "providerSignature": ""
            ]

            guard let responseData = try? JSONSerialization.data(withJSONObject: response) else {
                print("[BLE] failed to serialize task response")
                return
            }
            sendNotify(responseData, to: central, label: "task \(requestId)")

            await MainActor.run {
                if result.ok { bleTasksCompleted += 1 }
            }
        }
    }

    /// A sealed request (BLESeal): only this device can read the prompt, and the answer is sealed back
    /// so the requester knows this device wrote it. Admitted, as on a Mac (ble-sealed-responder.ts),
    /// only when the requester proves the seal key the user pinned for it here (BLEOfflineConsent),
    /// fresh (2 minutes, never seen), and within 6 a minute per requester. On an iPhone also only while
    /// serving (charging), one at a time, 5 s apart per central, 16 KiB prompts. Refusals before
    /// opening are plain and carry nothing of the prompt; nothing is co-signed or paid.
    private func handleSealedTaskRequest(_ json: [String: Any], central: CBCentral) {
        let requestId = (json["requestId"] as? String) ?? ""
        let providerId = currentAgentId ?? "unknown"
        func refuse(_ reason: String) {
            print("[BLE] sealed request \(requestId.prefix(64)) refused: \(reason)")
            let refusal: [String: Any] = ["requestId": requestId, "providerId": providerId, "status": "failed", "output": reason, "cpuSeconds": 0, "providerSignature": ""]
            if let data = try? JSONSerialization.data(withJSONObject: refusal) { sendNotify(data, to: central, label: "sealed \(requestId)") }
        }
        guard let own = sealKey else { return refuse("unavailable") }
        let opened: BLESeal.OpenedRequest
        do {
            opened = try BLESeal.openRequest(json, own: own)
        } catch BLESeal.SealError.keyMismatch {
            return refuse("key_mismatch")
        } catch BLESeal.SealError.malformed {
            return refuse("seal_malformed")
        } catch {
            return refuse("seal_invalid")
        }
        let now = Date()
        sealedSeen = sealedSeen.filter { $0.value > now }
        guard abs(now.timeIntervalSince1970 * 1000 - opened.issuedAtMs) <= Self.sealedMaxSkew * 1000 else { return refuse("proof_expired") }
        let seenKey = "\(opened.requestId)|\(json["epk"] as? String ?? "")"
        guard sealedSeen[seenKey] == nil else { return refuse("request_replayed") }
        // A pairing step (BLEPair): answered from any device, since pairing is how one gets allowed;
        // it runs nothing, only shows a code the user then confirms here or not.
        if let step = BLEPair.parseTask(opened.task) {
            sealedSeen[seenKey] = now.addingTimeInterval(Self.sealedMaxSkew)
            let responder = pairResponderFor(own)
            let r = responder.handle(requesterId: opened.requesterId, senderKey: opened.senderKey, step: step)
            incomingPairs = responder.sessions
            if let sealed = try? BLESeal.sealReply(replyKey: opened.replyKey, requestId: opened.requestId, providerId: providerId, plaintext: BLESeal.replyPlaintext(ok: r.ok, output: r.output, cpuSeconds: 0)),
               let data = try? JSONSerialization.data(withJSONObject: sealed) {
                sendNotify(data, to: central, label: "pair \(opened.requestId)")
            }
            return
        }
        guard isServing else { return refuse(HostingPowerPolicy.notChargingReply) }
        guard let handler = taskHandler else { return refuse("unavailable") }
        guard consentStore.load().admitsSealed(requesterId: opened.requesterId, senderKey: opened.senderKey) else { return refuse("not_allowed") }
        let recent = (sealedHits[opened.requesterId] ?? []).filter { now.timeIntervalSince($0) < Self.sealedWindow }
        guard recent.count < Self.sealedPerRequester else {
            sealedHits[opened.requesterId] = recent
            return refuse("rate_limited")
        }
        guard !bleTaskInFlight else { return refuse("busy") }
        let centralId = central.identifier
        if let last = lastBleTaskAt[centralId], now.timeIntervalSince(last) < Self.bleTaskMinInterval { return refuse("rate_limited") }
        sealedSeen[seenKey] = now.addingTimeInterval(Self.sealedMaxSkew)
        sealedHits = sealedHits.filter { $0.value.contains { now.timeIntervalSince($0) < Self.sealedWindow } }
        sealedHits[opened.requesterId] = recent + [now]
        lastBleTaskAt[centralId] = now
        let reply = { (ok: Bool, output: String, cpuSeconds: Double) in
            if let sealed = try? BLESeal.sealReply(replyKey: opened.replyKey, requestId: opened.requestId, providerId: providerId, plaintext: BLESeal.replyPlaintext(ok: ok, output: output, cpuSeconds: cpuSeconds)),
               let data = try? JSONSerialization.data(withJSONObject: sealed) {
                self.sendNotify(data, to: central, label: "sealed \(opened.requestId)")
            }
        }
        guard opened.task.utf8.count <= Self.bleTaskMaxPromptBytes else { return reply(false, "task_too_large", 0) }
        bleTaskInFlight = true
        bleTasksReceived += 1
        // The prompt is not logged: it is the requester's data.
        print("[BLE] sealed task \(opened.requestId) from \(opened.requesterId) (\(opened.task.utf8.count) bytes)")
        Task {
            defer { bleTaskInFlight = false }
            let result = await handler(opened.task)
            reply(result.ok, result.output, Double(max(0, result.durationMs)) / 1000.0)
            if result.ok { bleTasksCompleted += 1 }
        }
    }

    /// Notify `data` to `central` on the task-response characteristic. Chunked: the first notify is a
    /// 4-byte big-endian length prefix + data, later notifies are continuation data.
    private func sendNotify(_ responseData: Data, to central: CBCentral, label: String) {
        guard let char = taskResponseCharacteristic, let pm = peripheralManager else {
            print("[BLE] no task response characteristic or peripheral manager")
            return
        }
        let totalLength = UInt32(responseData.count)
        let mtu = central.maximumUpdateValueLength
        let chunkDataSize = max(mtu - 4, 20) // leave room for 4-byte header in first chunk

        var header = Data(count: 4)
        header[0] = UInt8((totalLength >> 24) & 0xFF)
        header[1] = UInt8((totalLength >> 16) & 0xFF)
        header[2] = UInt8((totalLength >> 8) & 0xFF)
        header[3] = UInt8(totalLength & 0xFF)

        let firstEnd = min(chunkDataSize, responseData.count)
        var firstPacket = header
        firstPacket.append(responseData[0..<firstEnd])

        var sent = pm.updateValue(firstPacket, for: char, onSubscribedCentrals: [central])
        let totalChunks = max(1, (responseData.count + chunkDataSize - 1) / chunkDataSize)
        print("[BLE] \(label) response chunk 1/\(totalChunks) (\(firstPacket.count) bytes, total: \(responseData.count), queued: \(sent))")

        var offset = firstEnd
        var chunkIdx = 2
        while offset < responseData.count {
            let end = min(offset + mtu, responseData.count)
            let chunk = responseData[offset..<end]
            sent = pm.updateValue(chunk, for: char, onSubscribedCentrals: [central])
            if !sent {
                // Queue is full — wait briefly and retry
                Thread.sleep(forTimeInterval: 0.05)
                sent = pm.updateValue(chunk, for: char, onSubscribedCentrals: [central])
            }
            print("[BLE] \(label) response chunk \(chunkIdx)/\(totalChunks) (\(chunk.count) bytes, queued: \(sent))")
            offset = end
            chunkIdx += 1
        }
    }

    // MARK: - Co-sign (#63)

    private func pruneServedTasks() {
        let cutoff = Date().addingTimeInterval(-Self.servedTaskTTL)
        servedTasks = servedTasks.filter { $0.value.servedAt >= cutoff }
    }

    /// Exact non-negative integer from a JSON number (NSNumber), or nil.
    private static func jsonInt64(_ value: Any?) -> Int64? {
        guard let number = value as? NSNumber else { return nil }
        let d = number.doubleValue
        guard d.isFinite, d >= 0, d.rounded() == d, d <= 9_007_199_254_740_991 else { return nil }
        return number.int64Value
    }

    /// Provider side: check the requester's final transaction against the task we served, and sign it.
    private func handleCosignRequest(_ json: [String: Any], central: CBCentral) {
        let requestId = json["requestId"] as? String ?? ""
        let tx = json["tx"] as? [String: Any] ?? [:]
        let txId = tx["txId"] as? String ?? ""

        func reply(_ status: String, signature: String = "", reason: String? = nil) {
            var body: [String: Any] = [
                "type": "cosign_result",
                "requestId": requestId,
                "txId": txId,
                "status": status,
                "providerSignature": signature
            ]
            if let reason { body["reason"] = reason }
            print("[BLE] co-sign \(requestId): \(status)\(reason.map { " (\($0))" } ?? "")")
            if let data = try? JSONSerialization.data(withJSONObject: body) {
                sendNotify(data, to: central, label: "co-sign \(requestId)")
            }
        }

        pruneServedTasks()
        guard let key = signingKey, let agentId = currentAgentId else { return reply("rejected", reason: "no_signing_key") }
        guard var served = servedTasks[requestId] else { return reply("rejected", reason: "unknown_request") }
        guard let requesterId = tx["requesterId"] as? String,
              let requesterAccountId = tx["requesterAccountId"] as? String,
              let providerId = tx["providerId"] as? String,
              let providerAccountId = tx["providerAccountId"] as? String,
              let taskHash = tx["taskHash"] as? String,
              let cpuMillis = Self.jsonInt64(tx["cpuMillis"]),
              let creditMillis = Self.jsonInt64(tx["creditMillis"]) else {
            return reply("rejected", reason: "invalid_field")
        }
        guard providerId == agentId else { return reply("rejected", reason: "provider_mismatch") }
        guard providerAccountId == (currentAccountId ?? agentId) else { return reply("rejected", reason: "provider_account_mismatch") }
        guard requesterId == served.requesterId else { return reply("rejected", reason: "requester_mismatch") }
        guard taskHash == served.taskHash else { return reply("rejected", reason: "task_hash_mismatch") }
        guard cpuMillis == served.cpuMillis else { return reply("rejected", reason: "cpu_mismatch") }
        let expected = BLETxV3.creditMillis(cpuMillis: served.cpuMillis, modelParamSize: currentModelParamSize)
        guard abs(creditMillis - expected) <= BLETxV3.creditToleranceMillis(expected) else {
            return reply("rejected", reason: "credits_out_of_tolerance")
        }
        let fields = BLETxV3Fields(
            txId: txId, requesterId: requesterId, requesterAccountId: requesterAccountId,
            providerId: providerId, providerAccountId: providerAccountId, taskHash: taskHash,
            cpuMillis: cpuMillis, creditMillis: creditMillis
        )
        guard let bytes = try? BLETxV3.canonicalBytes(fields) else { return reply("rejected", reason: "invalid_field") }
        // One task is co-signed for one transaction only; asking again for the same one is idempotent.
        if let signedTxId = served.signedTxId {
            guard signedTxId == txId, served.signedBytes == bytes, let signature = served.signature else {
                return reply("rejected", reason: "already_cosigned")
            }
            return reply("signed", signature: signature)
        }
        guard let signature = try? BLETxV3.sign(fields, with: key) else { return reply("rejected", reason: "sign_failed") }
        served.signedTxId = txId
        served.signedBytes = bytes
        served.signature = signature
        servedTasks[requestId] = served
        bleCreditMillisCosigned += creditMillis
        reply("signed", signature: signature)
    }

    // MARK: - Outbound BLE Task Sending (send to Mac)

    /// Send a task to a discovered BLE peer. Connects, writes task request,
    /// subscribes to task response, waits for notify with result. A completed task is then settled
    /// with the co-sign step (#63).
    func sendTask(toAgentId agentId: String, prompt: String, tag: String = "") async -> (ok: Bool, output: String) {
        guard let peripheral = peripheralsByAgentId[agentId] else {
            print("[BLE] sendTask: no peripheral for \(agentId)")
            return (false, "No peripheral found for \(agentId)")
        }
        guard centralManager != nil else {
            return (false, "No central manager")
        }

        let requestId = "ble-ios-\(tag)-\(Int(Date().timeIntervalSince1970 * 1000))"
        print("[BLE-TEST] sendTask: connecting to \(agentId) for task \(requestId)...")
        bleTasksSent += 1

        let request: [String: Any] = [
            "requestId": requestId,
            "requesterId": currentAgentId ?? "unknown",
            "task": prompt,
            "language": "python",
            "requesterSignature": ""
        ]
        guard let payload = try? JSONSerialization.data(withJSONObject: request) else {
            return (false, "Failed to serialize task request")
        }

        let result: (ok: Bool, output: String)
        var responseJSON: [String: Any]?
        if let data = await exchange(with: peripheral, payload: payload, requestId: requestId, timeoutSeconds: 90) {
            if let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                responseJSON = json
                let status = json["status"] as? String ?? "failed"
                result = (status == "completed", json["output"] as? String ?? "")
                print("[BLE] outbound task response: status=\(status), output=\(result.output.prefix(100))...")
            } else {
                print("[BLE] malformed task response (\(data.count) bytes)")
                result = (false, "Malformed BLE task response")
            }
        } else {
            result = (false, outboundError.isEmpty ? "BLE task failed" : outboundError)
        }

        lastBLETaskResult = result.output
        print("[BLE-TEST] task result from \(agentId): ok=\(result.ok), output=\(result.output.prefix(200))")
        if result.ok, let json = responseJSON {
            await settleCredits(peerAgentId: agentId, peripheral: peripheral, requestId: requestId, prompt: prompt, response: json)
        }
        return result
    }

    // MARK: - Sealed sends to allowed devices (ble-offline-link.ts)

    /// Set who this device is for its own sealed requests when hosting hasn't (hosting sets both too).
    func setRequesterIdentity(agentId: String, signingKey: Curve25519.Signing.PrivateKey) {
        if currentAgentId == nil { currentAgentId = agentId }
        if self.signingKey == nil { self.signingKey = signingKey }
    }

    /// Nearby devices a prompt may go to now: allowed, sending on, and advertising the key pinned
    /// for them, with the name the user gave them. None when the setting is off.
    var allowedPeers: [(peer: BLEPeer, name: String)] {
        let c = consentStore.load()
        return discoveredPeers.compactMap { p in
            guard c.usable(agentId: p.agentId, advertisedSealKey: p.sealKey) else { return nil }
            return (p, c.devices.first(where: { $0.agentId == p.agentId })?.name ?? BLEOfflineConsent.defaultDeviceName(p.agentId))
        }
    }

    /// Run `prompt` on an allowed nearby device, sealed to the key pinned for it, as a Mac does
    /// (bleOfflineLink.run). Nothing is sent to a device that isn't allowed, or that advertises no
    /// key or a different one; only a reply that opens with the reply key counts. Free: no co-sign.
    func sendSealedTask(toAgentId agentId: String, prompt: String) async -> (ok: Bool, output: String, error: String?) {
        let c = consentStore.load()
        guard c.allows(agentId), let pinned = c.pinnedSealKey(agentId), let responderKey = Data(base64Encoded: pinned) else {
            return (false, "", "not_allowed")
        }
        guard let peer = discoveredPeers.first(where: { $0.agentId == agentId }), let peripheral = peripheralsByAgentId[agentId] else {
            return (false, "", "not nearby")
        }
        guard let advertised = peer.sealKey else {
            if sealedSkipLogged.insert("nokey|\(agentId)").inserted {
                print("[BLE] skipping \(agentId): it doesn't publish a seal key (needs a newer EdgeCoder version); nothing was sent")
            }
            return (false, "", "key_mismatch")
        }
        guard advertised == pinned else {
            if sealedSkipLogged.insert("mismatch|\(agentId)|\(advertised)").inserted {
                print("[BLE] skipping \(agentId): it advertises a different key than the one pinned when it was allowed; nothing was sent")
            }
            return (false, "", "key_mismatch")
        }
        guard let me = currentAgentId, let own = sealKey else { return (false, "", "no agent key") }
        let requestId = "ble-offline-\(UUID().uuidString.lowercased())"
        let sealed: BLESeal.SealedRequest
        do {
            sealed = try BLESeal.sealRequest(responderKey: responderKey, sender: own, requestId: requestId, requesterId: me,
                                             plaintext: BLESeal.requestPlaintext(task: prompt, issuedAtMs: Int64(Date().timeIntervalSince1970 * 1000)))
        } catch {
            return (false, "", "not_allowed")
        }
        guard let payload = try? JSONSerialization.data(withJSONObject: sealed.message) else { return (false, "", "failed") }
        bleTasksSent += 1
        guard let data = await exchange(with: peripheral, payload: payload, requestId: requestId, timeoutSeconds: 90) else {
            return (false, "", outboundError.isEmpty ? "failed" : outboundError)
        }
        let json = (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
        guard let reply = BLESeal.openReply(json, replyKey: sealed.replyKey, requestId: requestId) else {
            // A plain refusal (not charging, not allowed there, an older version) or a reply that
            // doesn't open with the reply key: not from the pinned device, or nothing to use.
            let reason = json["output"] as? String
            return (false, "", reason.map { $0.count < 120 ? $0 : "no sealed reply" } ?? "no sealed reply")
        }
        lastBLETaskResult = reply.ok ? "" : reply.output
        return reply.ok ? (true, reply.output, nil) : (false, "", String(reply.output.prefix(200)))
    }

    private func pairResponderFor(_ own: Curve25519.KeyAgreement.PrivateKey) -> BLEPairResponder {
        let pub = own.publicKey.rawRepresentation
        if let r = pairResponder, pairResponderKey == pub { return r }
        let r = BLEPairResponder(ownPublicKey: pub)
        pairResponder = r
        pairResponderKey = pub
        return r
    }

    enum PairOutcome: Equatable {
        case code(BLEPairSession)
        /// It doesn't speak the exchange (an older version): it can be allowed, without a code.
        case unsupported
        /// Its nonce didn't match its commitment: aborted, nothing allowed.
        case mismatch
        case failed(String)
    }

    /// Allow's first step (BLEPair): run commit / reveal with a nearby device, sealed to the key it
    /// advertises, and show the code only when its commitment checks out.
    func pair(withAgentId agentId: String, myName: String?) async -> PairOutcome {
        guard let peer = discoveredPeers.first(where: { $0.agentId == agentId }), let peripheral = peripheralsByAgentId[agentId] else { return .failed("not nearby") }
        guard let advertised = peer.sealKey, let peerKey = Data(base64Encoded: advertised), peer.pair == BLEPair.version else { return .unsupported }
        guard let me = currentAgentId, let own = sealKey else { return .failed("no agent key") }
        let started = Date()
        let recent = (outgoingPairHits[agentId] ?? []).filter { started.timeIntervalSince($0) < 60 }
        guard recent.count < 3 else { return .failed("rate_limited") }
        outgoingPairHits[agentId] = recent + [started]
        let pairId = BLEPair.randomBytes(16).map { String(format: "%02x", $0) }.joined()
        func step(_ s: BLEPair.Step, _ n: Int) async -> [String: Any]? {
            let requestId = "ble-pair-\(pairId)-\(n)"
            guard let sealed = try? BLESeal.sealRequest(responderKey: peerKey, sender: own, requestId: requestId, requesterId: me,
                                                        plaintext: BLESeal.requestPlaintext(task: BLEPair.task(s), issuedAtMs: Int64(Date().timeIntervalSince1970 * 1000))),
                  let payload = try? JSONSerialization.data(withJSONObject: sealed.message),
                  let data = await exchange(with: peripheral, payload: payload, requestId: requestId, timeoutSeconds: 20),
                  let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
                  let reply = BLESeal.openReply(json, replyKey: sealed.replyKey, requestId: requestId), reply.ok,
                  let body = (try? JSONSerialization.jsonObject(with: Data(reply.output.utf8))) as? [String: Any] else { return nil }
            return body
        }
        guard let c = await step(.commit(pairId: pairId, name: myName), 1), let cb = (c["cb"] as? String).flatMap({ Data(base64Encoded: $0) }) else {
            return .failed("no code from it")
        }
        let na = BLEPair.randomBytes(BLEPair.nonceBytes)
        guard let r = await step(.reveal(pairId: pairId, na: na), 2), let nb = (r["nb"] as? String).flatMap({ Data(base64Encoded: $0) }) else {
            return .failed("no code from it")
        }
        guard let code = BLEPair.finish(cb: cb, nb: nb, requesterKey: own.publicKey.rawRepresentation, responderKey: peerKey, na: na) else {
            print("[BLE] pairing with \(agentId) aborted: its nonce doesn't match its commitment")
            return .mismatch
        }
        guard Date().timeIntervalSince(started) < BLEPair.ttl else { return .failed("timed out") }
        let session = BLEPairSession(pairId: pairId, role: .outgoing, agentId: agentId, sealKey: advertised, name: nil, code: code, expiresAt: started.addingTimeInterval(BLEPair.ttl))
        outgoingPairs[pairId] = session
        return .code(session)
    }

    /// Allow (pin the key the exchange proved) or cancel a pairing, started here or asked by another
    /// device. Returns the saved list; nil when the pairing timed out.
    func confirmPair(_ pairId: String, accept: Bool, name: String?) -> BLEOfflineConsent? {
        let now = Date()
        let session = outgoingPairs[pairId] ?? incomingPairs.first(where: { $0.pairId == pairId })
        outgoingPairs[pairId] = nil
        pairResponder?.close(pairId)
        incomingPairs = pairResponder?.sessions ?? []
        guard let s = session, s.expiresAt > now else { return nil }
        var c = consentStore.load()
        guard accept else { return c }
        let typed = (name ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let chosen = !typed.isEmpty ? typed : (s.name ?? BLEOfflineConsent.defaultDeviceName(s.agentId))
        c.devices.removeAll { $0.agentId == s.agentId }
        c.devices.append(BLEOfflineDevice(agentId: s.agentId, name: chosen, sealKey: s.sealKey))
        return consentStore.save(c)
    }

    /// Drop timed-out pairings another device asked for.
    func refreshPairs() {
        incomingPairs = pairResponder?.sessions ?? []
        outgoingPairs = outgoingPairs.filter { $0.value.expiresAt > Date() }
    }

    /// Requester side of the co-sign step (#63): build the final transaction, have the provider sign
    /// it, add our signature, and record it in the offline ledger only when both signatures exist.
    private func settleCredits(peerAgentId: String, peripheral: CBPeripheral, requestId: String, prompt: String, response: [String: Any]) async {
        guard let key = signingKey, let me = currentAgentId else {
            print("[BLE] no signing key; not recording credits for \(requestId)")
            return
        }
        let cpuMillis = BLETxV3.millis((response["cpuSeconds"] as? NSNumber)?.doubleValue ?? -1)
        let paramSize = discoveredPeers.first(where: { $0.agentId == peerAgentId })?.modelParamSize ?? 0
        let creditMillis = BLETxV3.creditMillis(cpuMillis: cpuMillis, modelParamSize: paramSize)
        guard cpuMillis >= 0, creditMillis > 0 else { return }
        let providerId = response["providerId"] as? String ?? peerAgentId
        let providerAccountId = (response["providerAccountId"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? providerId
        let fields = BLETxV3Fields(
            txId: UUID().uuidString.lowercased(),
            requesterId: me,
            requesterAccountId: currentAccountId ?? me,
            providerId: providerId,
            providerAccountId: providerAccountId,
            taskHash: BLETxV3.sha256Hex(prompt),
            cpuMillis: cpuMillis,
            creditMillis: creditMillis
        )
        let requesterSignature: String
        do {
            requesterSignature = try BLETxV3.sign(fields, with: key)
        } catch {
            print("[BLE] cannot sign credits for \(requestId): \(error)")
            return
        }
        let cosign: [String: Any] = [
            "type": "cosign",
            "requestId": requestId,
            "tx": [
                "txId": fields.txId,
                "requesterId": fields.requesterId,
                "requesterAccountId": fields.requesterAccountId,
                "providerId": fields.providerId,
                "providerAccountId": fields.providerAccountId,
                "taskHash": fields.taskHash,
                "cpuMillis": NSNumber(value: fields.cpuMillis),
                "creditMillis": NSNumber(value: fields.creditMillis)
            ] as [String: Any]
        ]
        guard let payload = try? JSONSerialization.data(withJSONObject: cosign),
              let data = await exchange(with: peripheral, payload: payload, requestId: requestId, timeoutSeconds: 30),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            print("[BLE] co-sign exchange with \(peerAgentId) failed: \(outboundError)")
            return
        }
        guard json["type"] as? String == "cosign_result",
              json["status"] as? String == "signed",
              json["txId"] as? String == fields.txId,
              let providerSignature = json["providerSignature"] as? String, !providerSignature.isEmpty else {
            print("[BLE] provider \(peerAgentId) did not co-sign \(requestId): \(json["reason"] as? String ?? "rejected")")
            return
        }
        let recorded = OfflineLedger.shared.record(
            BLECreditTransactionRecord(fields: fields, requesterSignature: requesterSignature, providerSignature: providerSignature)
        )
        print("[BLE] co-signed tx \(fields.txId) (\(fields.creditMillis) credit millis) recorded: \(recorded)")
    }

    /// One request/response round trip with a peer: connect, discover the task characteristics,
    /// subscribe, write `payload`, and wait for the reassembled notify reply (nil on failure/timeout).
    private func exchange(with peripheral: CBPeripheral, payload: Data, requestId: String, timeoutSeconds: UInt64) async -> Data? {
        guard let central = centralManager else {
            outboundError = "No central manager"
            return nil
        }
        // One exchange at a time: fail any exchange still waiting.
        if let previous = outboundTaskContinuation {
            outboundTaskContinuation = nil
            previous.resume(returning: nil)
        }
        let exchangeId = UUID()
        outboundExchangeId = exchangeId
        outboundError = ""
        outboundPayload = payload
        outboundPeripheral = peripheral
        outboundTaskRequestId = requestId
        outboundResponseExpectedLength = -1
        outboundResponseChunks = []
        outboundResponseReceivedBytes = 0

        peripheral.delegate = self
        central.connect(peripheral, options: nil)

        return await withCheckedContinuation { (continuation: CheckedContinuation<Data?, Never>) in
            outboundTaskContinuation = continuation
            Task { @MainActor [weak self] in
                try? await Task.sleep(nanoseconds: timeoutSeconds * 1_000_000_000)
                guard let self, self.outboundExchangeId == exchangeId, let cont = self.outboundTaskContinuation else { return }
                self.outboundTaskContinuation = nil
                self.outboundTaskRequestId = nil
                self.outboundError = "BLE exchange timeout after \(timeoutSeconds)s"
                if let p = self.outboundPeripheral {
                    self.centralManager?.cancelPeripheralConnection(p)
                    self.outboundPeripheral = nil
                }
                cont.resume(returning: nil)
            }
        }
    }

    /// Fail the pending exchange (connect or write error).
    private func failOutbound(_ message: String) {
        outboundError = message
        if let cont = outboundTaskContinuation {
            outboundTaskContinuation = nil
            outboundTaskRequestId = nil
            cont.resume(returning: nil)
        }
    }

    /// Called when task chars are discovered on the outbound peer: subscribe + write
    private func writeOutboundTask(peripheral: CBPeripheral, taskReqChar: CBCharacteristic, taskRespChar: CBCharacteristic) {
        // Subscribe to response notify first
        peripheral.setNotifyValue(true, for: taskRespChar)

        guard outboundTaskRequestId != nil, let data = outboundPayload else { return }
        print("[BLE] writing to \(peripheral.name ?? "peer") (\(data.count) bytes)...")
        peripheral.writeValue(data, for: taskReqChar, type: .withResponse)
    }

    // MARK: - Outbound Response Reassembly (chunked BLE protocol)

    /// Expected total payload length from the 4-byte header
    private var outboundResponseExpectedLength: Int = -1
    /// Accumulated response data chunks
    private var outboundResponseChunks: [Data] = []
    /// Total bytes received so far
    private var outboundResponseReceivedBytes: Int = 0

    /// Handle task response notify from peer (outbound task completion).
    /// Supports chunked responses: first notify has 4-byte big-endian length prefix.
    private func handleOutboundTaskResponse(data: Data) {
        if outboundResponseExpectedLength < 0 {
            // First chunk: read 4-byte length header
            guard data.count >= 4 else {
                print("[BLE] outbound response too short for header (\(data.count) bytes)")
                return
            }
            let len = Int(data[0]) << 24 | Int(data[1]) << 16 | Int(data[2]) << 8 | Int(data[3])
            outboundResponseExpectedLength = len
            let payload = data.subdata(in: 4..<data.count)
            outboundResponseChunks.append(payload)
            outboundResponseReceivedBytes = payload.count
            print("[BLE] outbound response chunk 1: \(payload.count) bytes (expecting \(len) total)")
        } else {
            // Continuation chunk
            outboundResponseChunks.append(data)
            outboundResponseReceivedBytes += data.count
            print("[BLE] outbound response chunk +\(data.count) bytes (\(outboundResponseReceivedBytes)/\(outboundResponseExpectedLength))")
        }

        guard outboundResponseReceivedBytes >= outboundResponseExpectedLength else { return }

        // Full response received — reassemble and parse
        var fullData = Data()
        for chunk in outboundResponseChunks { fullData.append(chunk) }
        outboundResponseExpectedLength = -1
        outboundResponseChunks = []
        outboundResponseReceivedBytes = 0

        if let continuation = outboundTaskContinuation {
            outboundTaskContinuation = nil
            outboundTaskRequestId = nil
            continuation.resume(returning: fullData)
        }

        // Disconnect from the peer
        if let p = outboundPeripheral {
            centralManager?.cancelPeripheralConnection(p)
            outboundPeripheral = nil
        }
    }
}

// MARK: - CBCentralManagerDelegate

extension BLEMeshManager: CBCentralManagerDelegate {
    nonisolated func centralManagerDidUpdateState(_ central: CBCentralManager) {
        Task { @MainActor in
            switch central.state {
            case .poweredOn:
                if isScanning {
                    central.scanForPeripherals(withServices: [BLEMeshConstants.serviceUUID], options: [
                        CBCentralManagerScanOptionAllowDuplicatesKey: true
                    ])
                }
            case .poweredOff, .unauthorized, .unsupported:
                isScanning = false
                isAdvertising = false
            default:
                break
            }
        }
    }

    nonisolated func centralManager(_ central: CBCentralManager,
                                     didDiscover peripheral: CBPeripheral,
                                     advertisementData: [String: Any],
                                     rssi RSSI: NSNumber) {
        Task { @MainActor in
            guard !connectedPeripherals.contains(where: { $0.identifier == peripheral.identifier }) else { return }
            guard connectedPeripherals.count < BLEMeshConstants.maxConnections else { return }
            connectedPeripherals.append(peripheral)
            central.connect(peripheral, options: nil)
        }
    }

    nonisolated func centralManager(_ central: CBCentralManager,
                                     didConnect peripheral: CBPeripheral) {
        Task { @MainActor in
            peripheral.delegate = self

            // If this is an outbound task connection, discover all chars including task chars
            if peripheral.identifier == outboundPeripheral?.identifier {
                peripheral.discoverServices([BLEMeshConstants.serviceUUID])
            } else {
                peripheral.discoverServices([BLEMeshConstants.serviceUUID])
            }
        }
    }

    nonisolated func centralManager(_ central: CBCentralManager,
                                     didFailToConnect peripheral: CBPeripheral,
                                     error: Error?) {
        Task { @MainActor in
            connectedPeripherals.removeAll { $0.identifier == peripheral.identifier }
            if peripheral.identifier == outboundPeripheral?.identifier {
                failOutbound("BLE connect failed: \(error?.localizedDescription ?? "unknown")")
                outboundPeripheral = nil
            }
        }
    }

    nonisolated func centralManager(_ central: CBCentralManager,
                                     didDisconnectPeripheral peripheral: CBPeripheral,
                                     error: Error?) {
        Task { @MainActor in
            connectedPeripherals.removeAll { $0.identifier == peripheral.identifier }
        }
    }
}

// MARK: - CBPeripheralManagerDelegate

extension BLEMeshManager: CBPeripheralManagerDelegate {
    nonisolated func peripheralManagerDidUpdateState(_ peripheral: CBPeripheralManager) {
        Task { @MainActor in
            if peripheral.state == .poweredOn {
                if isAdvertising, let agentId = currentAgentId {
                    setupAndAdvertise(
                        peripheral: peripheral,
                        agentId: agentId,
                        model: currentModel,
                        modelParamSize: currentModelParamSize
                    )
                }
            }
        }
    }

    nonisolated func peripheralManager(_ peripheral: CBPeripheralManager,
                                        didAdd service: CBService,
                                        error: Error?) {
        if let error = error {
            print("[BLE] Failed to add service: \(error.localizedDescription)")
        }
    }

    nonisolated func peripheralManagerDidStartAdvertising(_ peripheral: CBPeripheralManager,
                                                           error: Error?) {
        Task { @MainActor in
            if let error = error {
                print("[BLE] Advertising failed: \(error.localizedDescription)")
                isAdvertising = false
            }
        }
    }

    nonisolated func peripheralManager(_ peripheral: CBPeripheralManager,
                                        didReceiveWrite requests: [CBATTRequest]) {
        for request in requests {
            if request.characteristic.uuid == BLEMeshConstants.taskRequestUUID,
               let data = request.value {
                peripheral.respond(to: request, withResult: .success)
                let central = request.central
                Task { @MainActor in
                    handleIncomingTaskRequest(data: data, central: central)
                }
            } else {
                peripheral.respond(to: request, withResult: .requestNotSupported)
            }
        }
    }

    nonisolated func peripheralManager(_ peripheral: CBPeripheralManager,
                                        central: CBCentral,
                                        didSubscribeTo characteristic: CBCharacteristic) {
        print("[BLE] central subscribed to \(characteristic.uuid)")
    }

    nonisolated func peripheralManager(_ peripheral: CBPeripheralManager,
                                        central: CBCentral,
                                        didUnsubscribeFrom characteristic: CBCharacteristic) {
        print("[BLE] central unsubscribed from \(characteristic.uuid)")
    }
}

// MARK: - CBPeripheralDelegate

extension BLEMeshManager: CBPeripheralDelegate {
    nonisolated func peripheral(_ peripheral: CBPeripheral,
                                 didDiscoverServices error: Error?) {
        guard let services = peripheral.services else { return }
        Task { @MainActor in
            let isOutbound = peripheral.identifier == outboundPeripheral?.identifier
            for service in services where service.uuid == BLEMeshConstants.serviceUUID {
                if isOutbound {
                    // Discover ALL characteristics including task request/response
                    peripheral.discoverCharacteristics(
                        [BLEMeshConstants.peerIdentityUUID,
                         BLEMeshConstants.capabilitiesUUID,
                         BLEMeshConstants.taskRequestUUID,
                         BLEMeshConstants.taskResponseUUID],
                        for: service
                    )
                } else {
                    // Normal discovery: identity + capabilities only
                    peripheral.discoverCharacteristics(
                        [BLEMeshConstants.peerIdentityUUID, BLEMeshConstants.capabilitiesUUID],
                        for: service
                    )
                }
            }
        }
    }

    nonisolated func peripheral(_ peripheral: CBPeripheral,
                                 didDiscoverCharacteristicsFor service: CBService,
                                 error: Error?) {
        guard let characteristics = service.characteristics else { return }
        Task { @MainActor in
            let isOutbound = peripheral.identifier == outboundPeripheral?.identifier
            var taskReqChar: CBCharacteristic?
            var taskRespChar: CBCharacteristic?

            for char in characteristics {
                if char.uuid == BLEMeshConstants.peerIdentityUUID {
                    peripheral.readValue(for: char)
                }
                if char.uuid == BLEMeshConstants.capabilitiesUUID {
                    peripheral.setNotifyValue(true, for: char)
                }
                if char.uuid == BLEMeshConstants.taskRequestUUID {
                    taskReqChar = char
                }
                if char.uuid == BLEMeshConstants.taskResponseUUID {
                    taskRespChar = char
                }
            }

            // If this is an outbound task connection and we found both task chars, write the task
            if isOutbound, let reqChar = taskReqChar, let respChar = taskRespChar {
                print("[BLE] found task chars on peer — writing outbound task...")
                writeOutboundTask(peripheral: peripheral, taskReqChar: reqChar, taskRespChar: respChar)
            }
        }
    }

    nonisolated func peripheral(_ peripheral: CBPeripheral,
                                 didUpdateValueFor characteristic: CBCharacteristic,
                                 error: Error?) {
        guard let data = characteristic.value else { return }
        Task { @MainActor in
            if characteristic.uuid == BLEMeshConstants.peerIdentityUUID {
                parsePeerIdentity(data: data, rssi: -60, peripheral: peripheral)
            } else if characteristic.uuid == BLEMeshConstants.taskResponseUUID {
                // This is the response to our outbound task
                handleOutboundTaskResponse(data: data)
            }
        }
    }

    nonisolated func peripheral(_ peripheral: CBPeripheral,
                                 didWriteValueFor characteristic: CBCharacteristic,
                                 error: Error?) {
        if let error = error {
            print("[BLE] write to characteristic failed: \(error.localizedDescription)")
            Task { @MainActor in
                failOutbound("BLE write failed: \(error.localizedDescription)")
            }
        } else {
            print("[BLE] task request written successfully, waiting for response...")
        }
    }
}
