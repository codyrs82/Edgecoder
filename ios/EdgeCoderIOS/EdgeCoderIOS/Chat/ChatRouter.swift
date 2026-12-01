import Foundation

// MARK: - Latency Tracker (EMA)

private final class LatencyTracker {
    private var ema: Double = 0
    private var samples = 0
    private let alpha = 0.2

    func record(ms: Int) {
        let value = Double(ms)
        if samples == 0 {
            ema = value
        } else {
            ema = alpha * value + (1 - alpha) * ema
        }
        samples += 1
    }

    var p95EstimateMs: Int {
        samples < 3 ? 0 : Int(ema * 1.8)
    }

    var sampleCount: Int { samples }
}

// MARK: - ChatRouter

@MainActor
final class ChatRouter: ObservableObject {
    @Published var lastRoute: RouteDecision?
    @Published var lastLatencyMs: Int = 0

    private let latency = LatencyTracker()
    private var activeConcurrent = 0
    private let concurrencyCap = 1 // iOS devices: single concurrent inference
    private let latencyThresholdMs = 15_000 // More lenient for mobile

    let modelManager: LocalModelManager
    let swarmRuntime: SwarmRuntimeController
    let bleMeshManager: BLEMeshManager

    init(
        modelManager: LocalModelManager,
        swarmRuntime: SwarmRuntimeController,
        bleMeshManager: BLEMeshManager
    ) {
        self.modelManager = modelManager
        self.swarmRuntime = swarmRuntime
        self.bleMeshManager = bleMeshManager
    }

    // MARK: - Route Chat (non-streaming)

    func routeChat(messages: [ChatMessage], requestedModel: String? = nil) async -> ChatRouteResult {
        let started = CFAbsoluteTimeGetCurrent()
        let lastUserContent = messages.last(where: { $0.role == .user })?.content ?? ""

        // 1. Local llama.cpp — if model is loaded and within capacity
        if modelManager.state == .ready && activeConcurrent < concurrencyCap {
            // Skip local if user requested a different model
            let localModelMatches = requestedModel == nil || requestedModel == modelManager.selectedModel
            if localModelMatches {
                let p95 = latency.p95EstimateMs
                if p95 == 0 || p95 <= latencyThresholdMs {
                    activeConcurrent += 1
                    let t0 = CFAbsoluteTimeGetCurrent()
                    let result = await modelManager.generate(prompt: lastUserContent, maxTokens: 512)
                    let elapsed = Int((CFAbsoluteTimeGetCurrent() - t0) * 1000)
                    latency.record(ms: elapsed)
                    activeConcurrent = max(0, activeConcurrent - 1)

                    if result.ok {
                        let routeResult = ChatRouteResult(
                            route: .local,
                            text: result.output,
                            model: modelManager.selectedModel,
                            latencyMs: elapsed,
                            creditsSpent: nil,
                            swarmTaskId: nil
                        )
                        lastRoute = .local
                        lastLatencyMs = elapsed
                        return routeResult
                    }
                }
            }
        }

        // 2. Coordinator/swarm — a network model call (/inference/submit, SwarmChatProtocol)
        if swarmRuntime.isSwarmReady {
            do {
                // The app's help first (EdgeCoderAppHelp), so questions about the app are answered from it.
                let history = [SwarmChatProtocol.Message(role: "system", content: EdgeCoderAppHelp.block)] + messages
                    .filter { !$0.content.isEmpty }
                    .map { SwarmChatProtocol.Message(role: $0.role.rawValue, content: $0.content) }
                let swarmResult = try await swarmRuntime.submitChatTask(messages: history, requestedModel: requestedModel)
                let elapsed = Int((CFAbsoluteTimeGetCurrent() - started) * 1000)
                let paramSize: Double
                if let catalog = modelManager.availableCatalog.first(where: { $0.modelId == requestedModel }) {
                    paramSize = catalog.paramSize
                } else {
                    paramSize = 1.0
                }
                let routeResult = ChatRouteResult(
                    route: .swarm,
                    text: swarmResult.output,
                    model: "swarm",
                    latencyMs: elapsed,
                    creditsSpent: swarmResult.creditsSpent.map { Int($0.rounded(.up)) } ?? Int(max(0.5, paramSize)),
                    swarmTaskId: swarmResult.taskId
                )
                lastRoute = .swarm
                lastLatencyMs = elapsed
                return routeResult
            } catch {
                print("[ChatRouter] swarm failed: \(error.localizedDescription)")
            }
        }

        // 3. The network can't be reached and this phone can't run it: a nearby device the user
        // allowed, over Bluetooth, sealed, free (as on a Mac, bluetooth-failover.ts).
        if let viaBluetooth = await runOverBluetooth(messages: messages, requestedModel: requestedModel, started: started) {
            return viaBluetooth
        }

        // 4. Offline stub
        let elapsed = Int((CFAbsoluteTimeGetCurrent() - started) * 1000)
        lastRoute = .offlineStub
        lastLatencyMs = elapsed
        return ChatRouteResult(
            route: .offlineStub,
            text: "No model is reachable right now \u{2014} none is loaded on this iPhone and the EdgeCoder network can't be reached. Download a model in Settings or connect to the internet.",
            model: "offline-stub",
            latencyMs: elapsed,
            creditsSpent: nil,
            swarmTaskId: nil
        )
    }

    // MARK: - Bluetooth failover (allowed nearby devices only)

    /// Said on a reply that ran over Bluetooth because the network couldn't be reached (BLUETOOTH_FAILOVER_WHY).
    static let bluetoothFailoverWhy = "ran over Bluetooth on your nearby device while the network was unavailable"

    /// The allowed nearby devices to try, in order: the requested model first, then the biggest model,
    /// then the strongest signal. Never an embedding model or one under 1B (bluetoothCandidates).
    func bluetoothCandidates(requestedModel: String?) -> [(peer: BLEPeer, name: String)] {
        bleMeshManager.allowedPeers
            .filter { !$0.peer.model.isEmpty && $0.peer.model.range(of: "embed", options: .caseInsensitive) == nil && $0.peer.modelParamSize >= 1 }
            .sorted { a, b in
                let ra = a.peer.model == requestedModel ? 1 : 0, rb = b.peer.model == requestedModel ? 1 : 0
                if ra != rb { return ra > rb }
                if a.peer.modelParamSize != b.peer.modelParamSize { return a.peer.modelParamSize > b.peer.modelParamSize }
                return a.peer.rssi > b.peer.rssi
            }
    }

    /// Run the conversation on a nearby device the user allowed (Settings: "Use my nearby devices
    /// over Bluetooth when offline"), sealed to its pinned key; nil when none is nearby or none could.
    /// Scans for a few seconds when nothing allowed is in range yet. Nothing is paid or charged.
    func runOverBluetooth(messages: [ChatMessage], requestedModel: String?, started: CFAbsoluteTime = CFAbsoluteTimeGetCurrent()) async -> ChatRouteResult? {
        let consent = BLEOfflineConsentStore.shared.load()
        guard consent.enabled, !consent.devices.isEmpty else { return nil }
        defer { swarmRuntime.stopBluetoothScanningIfIdle() }
        // The radio may be off (hosting stopped): start it (a no-op when it runs) and give an allowed
        // device a few seconds to show up.
        swarmRuntime.startBluetoothScanning()
        for _ in 0..<10 where bluetoothCandidates(requestedModel: requestedModel).isEmpty {
            try? await Task.sleep(nanoseconds: 500_000_000)
        }
        let prompt = BLEOfflinePrompt.build([("system", EdgeCoderAppHelp.block)] + messages.filter { !$0.content.isEmpty }.map { ($0.role.rawValue, $0.content) })
        for c in bluetoothCandidates(requestedModel: requestedModel) {
            let r = await bleMeshManager.sendSealedTask(toAgentId: c.peer.agentId, prompt: prompt)
            guard r.ok else {
                print("[ChatRouter] \(c.name) couldn't run it over Bluetooth: \(r.error ?? "failed")")
                continue
            }
            let elapsed = Int((CFAbsoluteTimeGetCurrent() - started) * 1000)
            lastRoute = .blePeer
            lastLatencyMs = elapsed
            return ChatRouteResult(route: .blePeer, text: r.output, model: c.peer.model, latencyMs: elapsed, creditsSpent: nil, swarmTaskId: nil,
                                   routeLabel: "Over Bluetooth: \(c.name)")
        }
        return nil
    }

    // MARK: - Route Chat (streaming with progress)

    /// Streaming result that yields token strings. Call `progress()` to get current stats.
    struct StreamingSession {
        let tokens: AsyncThrowingStream<String, Error>
        let getProgress: () -> StreamProgress
    }

    func routeChatStreaming(messages: [ChatMessage], requestedModel: String? = nil) -> StreamingSession {
        let lastUserContent = messages.last(where: { $0.role == .user })?.content ?? ""
        let startTime = CFAbsoluteTimeGetCurrent()
        var tokenCount = 0
        var routeDecision: RouteDecision = .offlineStub
        var routeLabel = "offline"
        var modelName = ""

        let routeLabels: [RouteDecision: String] = [
            .local: "local model",
            .blePeer: "nearby device",
            .swarm: "swarm network",
            .offlineStub: "offline",
        ]

        // Determine route before streaming
        if modelManager.state == .ready {
            let localModelMatches = requestedModel == nil || requestedModel == modelManager.selectedModel
            if localModelMatches {
                routeDecision = .local
                routeLabel = routeLabels[.local] ?? "local"
                modelName = modelManager.selectedModel
            }
        }
        if routeDecision == .offlineStub && swarmRuntime.isSwarmReady {
            routeDecision = .swarm
            routeLabel = routeLabels[.swarm] ?? "swarm"
            modelName = "swarm"
        }

        let progress: () -> StreamProgress = {
            let paramSize: Double
            if routeDecision == .local {
                paramSize = self.modelManager.selectedModelParamSize
            } else if let catalog = self.modelManager.availableCatalog.first(where: { $0.modelId == requestedModel }) {
                paramSize = catalog.paramSize
            } else {
                paramSize = 1.0
            }
            return StreamProgress(
                tokenCount: tokenCount,
                elapsedMs: Int((CFAbsoluteTimeGetCurrent() - startTime) * 1000),
                route: routeDecision,
                routeLabel: routeLabel,
                model: modelName,
                creditsSpent: routeDecision == .swarm ? max(0.5, paramSize) : nil
            )
        }

        // Streaming via local model
        if routeDecision == .local {
            let innerStream = modelManager.generateStreaming(prompt: lastUserContent, maxTokens: 512)
            let wrappedStream = AsyncThrowingStream<String, Error> { continuation in
                Task {
                    do {
                        for try await chunk in innerStream {
                            tokenCount += 1
                            continuation.yield(chunk)
                        }
                        continuation.finish()
                    } catch {
                        continuation.finish(throwing: error)
                    }
                }
            }
            return StreamingSession(tokens: wrappedStream, getProgress: progress)
        }

        // Fall back to non-streaming wrapped as stream
        let fallbackStream = AsyncThrowingStream<String, Error> { continuation in
            Task { @MainActor [self] in
                let result = await self.routeChat(messages: messages, requestedModel: requestedModel)
                routeDecision = result.route
                routeLabel = result.routeLabel ?? routeLabels[result.route] ?? result.route.rawValue
                modelName = result.model
                // Simulate token-by-token for the progress counter
                let words = result.text.split(separator: " ")
                for word in words {
                    tokenCount += 1
                    continuation.yield(String(word) + " ")
                }
                continuation.finish()
            }
        }
        return StreamingSession(tokens: fallbackStream, getProgress: progress)
    }

    // MARK: - Status

    var status: [String: Any] {
        [
            "activeConcurrent": activeConcurrent,
            "concurrencyCap": concurrencyCap,
            "localLatencyP95Ms": latency.p95EstimateMs,
            "latencyThresholdMs": latencyThresholdMs,
            "latencySamples": latency.sampleCount,
            "modelLoaded": modelManager.state == .ready,
            "activeModel": modelManager.selectedModel,
            "blePeers": bleMeshManager.discoveredPeers.count,
            "bleAllowedPeers": bleMeshManager.allowedPeers.count,
            "swarmEnabled": swarmRuntime.isSwarmReady
        ]
    }
}
