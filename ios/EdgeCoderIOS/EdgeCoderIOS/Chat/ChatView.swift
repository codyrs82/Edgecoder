import SwiftUI

struct ChatView: View {
    @EnvironmentObject private var conversationStore: ConversationStore
    @EnvironmentObject private var chatRouter: ChatRouter
    @EnvironmentObject private var sessionStore: SessionStore

    /// Requests from the drawer and header (ChatTabView): open a chat, start a new one.
    @Binding var command: ChatCommand?
    /// The open chat's id, for the drawer's highlight.
    @Binding var activeConversationId: String?

    @State private var conversation = Conversation(source: .chat)
    @State private var inputText = ""
    @State private var isStreaming = false
    @State private var streamingContent = ""
    @State private var streamProgress: StreamProgress?
    @State private var showModelPicker = false
    @State private var streamStatus = ""
    @EnvironmentObject private var purchasePolicy: PurchasePolicy
    @EnvironmentObject private var networkStatus: NetworkStatusStore
    @Environment(\.openURL) private var openURL
    /// Settings > Chat "Search the web automatically" (on by default).
    @AppStorage(WebSearchPreference.storageKey) private var webAutoDefault = true

    @FocusState private var inputFocused: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    /// Whether the transcript follows the reply as it streams (see ReplyFollow).
    @State private var follow = ReplyFollow()
    @State private var scrollState = TranscriptScrollState()
    @State private var streamingHeight: CGFloat = 0

    var body: some View {
        VStack(spacing: 0) {
            // Messages
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(spacing: 0) {
                        if conversation.messages.isEmpty && !isStreaming {
                            emptyState
                        }

                        ForEach(conversation.messages) { msg in
                            MessageBubble(
                                message: msg,
                                buyAction: purchaseAction,
                                retryAction: msg.failure != nil || msg.cutShort == true ? { retry(msg) } : nil,
                                signedInLine: signedInLine
                            )
                            .id(msg.id)
                        }

                        if isStreaming {
                            MessageBubble(
                                message: ChatMessage(role: .assistant, content: streamingContent),
                                streaming: true,
                                progress: streamProgress,
                                statusText: streamStatus
                            )
                            .id("streaming")
                            .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { streamingHeight = $0 }
                        }
                        Color.clear.frame(height: 1).id(Self.bottomId)
                    }
                    .padding(.top, conversation.messages.isEmpty ? 12 : 76)
                    .padding(.bottom, 12)
                }
                .scrollDismissesKeyboard(.interactively)
                .transcriptScrollTracking($scrollState, follow: $follow)
                .onTapGesture {
                    inputFocused = false
                }
                .onChange(of: conversation.id) { _, _ in
                    // Another chat opened: start at its end.
                    follow = ReplyFollow()
                    DispatchQueue.main.async { proxy.scrollTo(Self.bottomId, anchor: .bottom) }
                }
                .onChange(of: conversation.messages.count) { old, new in
                    guard new > old, let last = conversation.messages.last else { return }
                    if last.role == .user {
                        // You sent a message: scroll once so it and the start of the reply are in view.
                        scrollToBottom(proxy, animated: true)
                    } else if follow.replyEnded() {
                        scrollToBottom(proxy, animated: false)
                    }
                }
                .onChange(of: streamingContent) { _, _ in
                    // Follow the text only while you're at the bottom and the reply's start stays on screen.
                    if follow.replyGrew(replyHeight: streamingHeight, visibleHeight: scrollState.visibleHeight, reserved: Self.reservedTop) {
                        scrollToBottom(proxy, animated: false)
                    }
                }
                .overlay(alignment: .bottomTrailing) {
                    if !scrollState.atBottom && !conversation.messages.isEmpty {
                        JumpToLatestButton {
                            follow.jumpedToLatest(replyArriving: isStreaming)
                            scrollToBottom(proxy, animated: true)
                        }
                        .padding(.trailing, 16)
                        .padding(.bottom, 8)
                    }
                }
                .animation(reduceMotion ? nil : .easeInOut(duration: 0.2), value: scrollState.atBottom)
            }

            // Input bar
            inputBar
        }
        .overlay(alignment: .top) {
            if !conversation.messages.isEmpty {
                ZStack(alignment: .top) {
                    // Messages fade out under the header and the pill instead of showing around it.
                    TopFade(height: 104)
                    FloatingTitlePill(title: conversation.title, subtitle: ModelChoice.label(conversation.selectedModel))
                        .padding(.top, 8)
                }
            }
        }
        .background(Theme.bgBase)
        .onAppear {
            restoreLastConversation()
            activeConversationId = conversation.id
        }
        .onChange(of: conversation.id) { _, id in
            activeConversationId = id
        }
        .onChange(of: command) { _, cmd in
            guard let cmd else { return }
            command = nil
            switch cmd {
            case .select(let id): loadConversation(id: id)
            case .newChat: newChat()
            }
        }
        .sheet(isPresented: $showModelPicker) {
            ModelPickerSheet(
                selectedModel: $conversation.selectedModel,
                isPresented: $showModelPicker,
                localModels: chatRouter.modelManager.installedModels,
                localActiveModel: chatRouter.modelManager.selectedModel,
                catalogModels: chatRouter.modelManager.availableCatalog,
                blePeers: chatRouter.bleMeshManager.allowedPeers.map(\.peer),
                isSignedIn: sessionStore.isAuthenticated
            )
        }
    }

    // MARK: - Model picker

    /// The model chip under the message box (was the header's centre button).
    private var modelButton: some View {
        Button {
            showModelPicker = true
        } label: {
            HStack(spacing: 4) {
                Image(systemName: "cpu").font(.caption2)
                Text(ModelChoice.label(conversation.selectedModel))
                    .font(.caption)
                    .lineLimit(1)
                Image(systemName: "chevron.up.chevron.down").font(.caption2)
            }
            .foregroundColor(Theme.textMuted)
        }
        .accessibilityLabel("Model: \(ModelChoice.label(conversation.selectedModel))")
        .accessibilityHint("Choose the model for this chat")
        .accessibilityIdentifier("modelPicker")
    }

    // MARK: - Empty State

    private var emptyState: some View {
        VStack(spacing: 12) {
            Spacer()
            Image(systemName: "bubble.left.and.bubble.right")
                .font(.system(size: 40))
                .foregroundColor(Theme.textMuted)
            Text("Start a conversation")
                .font(.headline)
                .foregroundColor(Theme.textSecondary)
            Text(sessionStore.isAuthenticated
                 ? "Your machines first (free), then the network."
                 : "Sign in to use your machines and the network.")
                .font(.caption)
                .foregroundColor(Theme.textMuted)
                .multilineTextAlignment(.center)
                .padding(.horizontal, 40)
            Spacer()
        }
        .frame(minHeight: 300)
    }

    // MARK: - Input Bar

    private var canSend: Bool {
        !inputText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !isStreaming
    }

    private var inputBar: some View {
        VStack(alignment: .leading, spacing: 6) {
            ComposerPill(
                text: $inputText,
                placeholder: "Message\u{2026}",
                focused: $inputFocused,
                canSend: canSend,
                onSend: { sendMessage() },
                plusMenu: { plusMenuItems }
            )
            HStack(spacing: 14) {
                modelButton
                if usesPortal { webMenu }
            }
            .padding(.leading, 14)
        }
        .padding(.horizontal, 12)
        .padding(.top, 6)
        .padding(.bottom, 8)
        .background(ComposerBackdrop())
    }

    /// The composer's "+" menu: the model, web search and a new chat.
    @ViewBuilder
    private var plusMenuItems: some View {
        Button {
            showModelPicker = true
        } label: {
            Label("Model: \(ModelChoice.label(conversation.selectedModel))", systemImage: "cpu")
        }
        if usesPortal {
            Button {
                conversation.webMode = WebSearchPreference.chatMode(on: !webOn, defaultOn: webAutoDefault)
            } label: {
                Label(webOn ? "Turn web search off" : "Turn web search on", systemImage: "globe")
            }
        }
        Button {
            newChat()
        } label: {
            Label("New chat", systemImage: "square.and.pencil")
        }
    }

    /// Web search for this chat (on unless turned off here or in Settings).
    private var webOn: Bool {
        WebSearchPreference.enabled(chatMode: conversation.webMode, defaultOn: webAutoDefault)
    }

    /// The quiet "Web: Auto" indicator under the message box, with Auto / Off for this chat
    /// (src/portal/pages/chat.ts #webMenu).
    private var webMenu: some View {
        Menu {
            Button {
                conversation.webMode = WebSearchPreference.chatMode(on: true, defaultOn: webAutoDefault)
            } label: {
                if webOn { Image(systemName: "checkmark") }
                Text("Auto")
                Text("Searches when a question needs fresh information, and cites sources.")
            }
            Button {
                conversation.webMode = WebSearchPreference.chatMode(on: false, defaultOn: webAutoDefault)
            } label: {
                if !webOn { Image(systemName: "checkmark") }
                Text("Off for this chat")
                Text("Answers from the model alone.")
            }
        } label: {
            HStack(spacing: 4) {
                Image(systemName: "globe").font(.caption2)
                Text(webOn ? "Web: Auto" : "Web: Off").font(.caption)
            }
            .foregroundColor(Theme.textMuted)
            .opacity(webOn ? 1 : 0.7)
        }
        .accessibilityLabel(webOn ? "Web: Auto" : "Web: Off")
        .accessibilityHint("Choose whether this chat searches the web")
    }

    // MARK: - Actions

    /// Signed in, and not a model on this phone or a nearby device: the web chat API (Auto: your
    /// own machines first, then the network), as the web and desktop chats do.
    private var usesPortal: Bool {
        guard sessionStore.isAuthenticated else { return false }
        guard let m = conversation.selectedModel else { return true }
        if chatRouter.modelManager.installedModels.contains(where: { $0.modelId == m }) { return false }
        if chatRouter.bleMeshManager.allowedPeers.contains(where: { $0.peer.model == m }) { return false }
        return true
    }

    private func sendMessage(retrying: String? = nil) {
        let text = (retrying ?? inputText).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, !isStreaming else { return }

        if retrying == nil { inputText = "" }
        let isRetry = retrying != nil && conversation.messages.last(where: { $0.role == .user })?.content == text
        if !isRetry { conversation.addMessage(role: .user, content: text) }

        isStreaming = true
        streamingContent = ""
        streamProgress = nil
        streamStatus = ""
        follow.replyStarted()

        Task {
            if ChatFixture.streamsDemo {
                await streamDemoReply()
            } else if usesPortal {
                await sendViaPortal(text, resend: isRetry)
            } else {
                await sendOnDevice()
            }
            conversationStore.save(conversation)
            conversationStore.saveLastId(conversation.id, source: .chat)
            streamingContent = ""
            streamProgress = nil
            streamStatus = ""
            isStreaming = false
        }
    }

    /// Local model, a nearby device, or the offline note (ChatRouter).
    private func sendOnDevice() async {
        let session = chatRouter.routeChatStreaming(
            messages: conversation.messages,
            requestedModel: conversation.selectedModel
        )
        streamProgress = session.getProgress()
        do {
            for try await chunk in session.tokens {
                streamingContent += chunk
                streamProgress = session.getProgress()
            }
            let p = session.getProgress()
            let footer = p.routeLabel.isEmpty ? nil : [p.model.isEmpty ? nil : p.model, p.routeLabel, p.route == .local || p.route == .blePeer ? "free" : nil].compactMap { $0 }.joined(separator: " \u{00B7} ")
            conversation.addMessage(role: .assistant, content: streamingContent, footer: footer)
        } catch {
            conversation.addMessage(role: .assistant, content: "", failure: ChatFailureInfo(message: error.localizedDescription, retryText: lastUserText))
        }
    }

    /// The web chat API: the reply streams in, then its footer (cSats spent and where it ran), or
    /// the shared failure line with Buy cSats / Retry (src/portal/pages/chat.ts).
    private func sendViaPortal(_ text: String, resend: Bool) async {
        let started = Date()
        var failure: ChatFailureInfo?
        var footer: String?
        var gotDone = false
        let web = webOn
        var doneWeb: PortalWebUsage?
        var webOff: (reason: String, message: String)?
        do {
            let convId: String
            if let id = conversation.portalConversationId {
                convId = id
            } else {
                convId = try await PortalChatClient.shared.createConversation(title: String(text.prefix(60)))
                conversation.portalConversationId = convId
            }
            let compute = ModelChoice.compute(for: conversation.selectedModel)
            let routeLabel: String
            switch compute {
            case .auto: routeLabel = "your machines, then the network"
            case .mine: routeLabel = "your machines"
            case .network: routeLabel = "network"
            }
            streamProgress = StreamProgress(route: .swarm, routeLabel: routeLabel)
            for try await event in PortalChatClient.shared.send(conversationId: convId, message: text, compute: compute, resend: resend, web: web) {
                switch event {
                case .content(let c):
                    streamingContent += c
                    streamStatus = ""
                case .status(let s):
                    // "Searching the web…", "Reading example.com…" may come between parts of an answer too.
                    streamStatus = s
                case .web(let w):
                    var p = streamProgress ?? StreamProgress()
                    p.webLine = w.footerLine
                    streamProgress = p
                case .webOff(let reason, let message):
                    webOff = (reason, message)
                case .warning(let w):
                    streamStatus = w
                case .error(let message, let code, let httpStatus):
                    // Once text has arrived, an error finishes the reply (the web chat's rule).
                    if streamingContent.isEmpty && failure == nil {
                        failure = ChatFailureInfo(message: message, code: code, httpStatus: httpStatus, retryText: text)
                    }
                case .done(let cSatsSpent, let computeLabel, let calls, let w):
                    gotDone = true
                    doneWeb = w
                    footer = ServedFormatter.servedLine(calls) ?? ChatFailures.replyFooter(cSatsSpent: cSatsSpent, compute: computeLabel)
                    if (cSatsSpent ?? 0) > 0 { NotificationCenter.default.post(name: .edgeCoderBalanceChanged, object: nil) }
                case .end:
                    break
                }
                var p = streamProgress ?? StreamProgress()
                p.tokenCount += event.isContent ? 1 : 0
                p.elapsedMs = Int(Date().timeIntervalSince(started) * 1000)
                streamProgress = p
            }
        } catch {
            if streamingContent.isEmpty {
                if (error as? APIClientError).map({ if case .serverError("not_authenticated") = $0 { return true } else { return false } }) == true {
                    await sessionStore.refreshSession()
                }
                failure = ChatFailureInfo(message: Self.connectionMessage(error), retryText: text)
                // The network can't be reached: a nearby device the user allowed runs it over
                // Bluetooth, sealed, free (Settings: "Use my nearby devices over Bluetooth when offline").
                if error is URLError, let viaBluetooth = await chatRouter.runOverBluetooth(messages: conversation.messages, requestedModel: nil) {
                    streamingContent = viaBluetooth.text
                    footer = [viaBluetooth.model, viaBluetooth.routeLabel, "free"].compactMap { $0 }.joined(separator: " \u{00B7} ")
                    gotDone = true
                    failure = nil
                }
            }
        }
        if let failure, streamingContent.isEmpty {
            conversation.addMessage(role: .assistant, content: "", failure: failure)
        } else if streamingContent.isEmpty {
            conversation.addMessage(role: .assistant, content: "", failure: ChatFailureInfo(message: gotDone ? "The model returned an empty reply." : "No reply came back.", retryText: text))
        } else {
            let cut = !gotDone && ChatFailures.looksTruncated(streamingContent)
            conversation.addMessage(role: .assistant, content: streamingContent, footer: footer, cutShort: cut ? true : nil)
            let last = conversation.messages.count - 1
            if let doneWeb {
                let sources = doneWeb.sources.filter { $0.link != nil }
                if !sources.isEmpty { conversation.messages[last].webSources = sources }
                let line = doneWeb.footerLine
                if !line.isEmpty { conversation.messages[last].webFooter = line }
            }
            // No cSats (or the hour's searches used): noted once per chat, quietly, under the reply.
            if web, let webOff, let note = WebSearchPreference.offNote(reason: webOff.reason, message: webOff.message),
               !(conversation.webNotedReasons ?? []).contains(webOff.reason) {
                conversation.messages[last].webNote = note
                conversation.webNotedReasons = (conversation.webNotedReasons ?? []) + [webOff.reason]
            }
        }
    }

    /// Debug screenshots (`-chatFixture -chatStream`): a long reply streamed word by word.
    private func streamDemoReply() async {
        for word in ChatFixture.demoReply.split(separator: " ", omittingEmptySubsequences: false) {
            try? await Task.sleep(nanoseconds: 40_000_000)
            streamingContent += (streamingContent.isEmpty ? "" : " ") + word
        }
        conversation.addMessage(role: .assistant, content: streamingContent, footer: "qwen2.5-coder-7b · your machines · free")
    }

    /// A dropped connection in the web chat's words ("Load failed" and friends map to it).
    static func connectionMessage(_ error: Error) -> String {
        if let u = error as? URLError {
            switch u.code {
            case .timedOut: return "No response from EdgeCoder for 120 seconds."
            case .notConnectedToInternet: return "You're offline."
            default: return "The network connection was lost."
            }
        }
        return error.localizedDescription
    }

    private var lastUserText: String? {
        conversation.messages.last(where: { $0.role == .user })?.content
    }

    private func retry(_ message: ChatMessage) {
        guard let text = message.failure?.retryText ?? lastUserText, !isStreaming else { return }
        conversation.messages.removeAll { $0.id == message.id }
        sendMessage(retrying: text)
    }

    /// Buy cSats under an out-of-cSats reply: only where the App Store rules allow (PurchasePolicy).
    private var purchaseAction: (() -> Void)? {
        if purchasePolicy.canLinkOut {
            let url = purchasePolicy.webBuyURL
            return { openURL(url) }
        }
        return nil
    }

    /// "Signed in as you@example.com · 12 cSats" under an out-of-cSats reply (which account is short).
    private var signedInLine: String? {
        guard let email = sessionStore.user?.email else { return nil }
        return "Signed in as \(email)" + (networkStatus.cSats.map { " \u{00B7} " + ChatFailures.formatCSats($0) } ?? "")
    }

    private func newChat() {
        if !conversation.messages.isEmpty {
            conversationStore.save(conversation)
        }
        conversation = Conversation(source: .chat)
        streamingContent = ""
        isStreaming = false
    }

    private func loadConversation(id: String) {
        if !conversation.messages.isEmpty {
            conversationStore.save(conversation)
        }
        if let loaded = conversationStore.load(id: id) {
            conversation = loaded
            streamingContent = ""
            isStreaming = false
        }
    }

    private func restoreLastConversation() {
        if ChatFixture.isEnabled {
            conversation = ChatFixture.conversation
            if ChatFixture.streamsDemo {
                DispatchQueue.main.asyncAfter(deadline: .now() + 1) {
                    inputText = ChatFixture.demoQuestion
                    sendMessage()
                }
            }
            return
        }
        if let lastId = conversationStore.lastId(source: .chat),
           let loaded = conversationStore.load(id: lastId) {
            conversation = loaded
        } else {
            let recent = conversationStore.list(source: .chat)
            if let first = recent.first,
               let loaded = conversationStore.load(id: first.id) {
                conversation = loaded
            }
        }
    }

    private static let bottomId = "transcript-bottom"
    /// The title pill and fade at the top, plus your message above the reply.
    private static let reservedTop: CGFloat = 120

    private func scrollToBottom(_ proxy: ScrollViewProxy, animated: Bool) {
        if animated && !reduceMotion {
            withAnimation(.easeOut(duration: 0.2)) { proxy.scrollTo(Self.bottomId, anchor: .bottom) }
        } else {
            proxy.scrollTo(Self.bottomId, anchor: .bottom)
        }
    }
}
