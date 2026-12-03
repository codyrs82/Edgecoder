import PhotosUI
import SwiftUI
import UniformTypeIdentifiers

struct ChatView: View {
    @EnvironmentObject private var conversationStore: ConversationStore
    @EnvironmentObject private var chatRouter: ChatRouter
    @EnvironmentObject private var sessionStore: SessionStore
    @EnvironmentObject private var conversationSync: ConversationSync
    @EnvironmentObject private var shareInbox: ShareInbox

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
    /// The reply's background tasks (the "N running tasks" link above the composer) and its sheet.
    @State private var replyTasks = BackgroundTasks.empty
    @State private var showTasks = false
    /// The reply being sent: a web task's stop stops it.
    @State private var replyTask: Task<Void, Never>?
    /// Files on the composer (Attach file, Photo library, Take photo, or shared from another app).
    @State private var attachments: [ChatAttachment] = []
    /// Files still being read (a PDF's or an image's text).
    @State private var reading = 0
    /// Why a file couldn't be attached, or a message with its files is too long.
    @State private var attachError: String?
    @State private var showFileImporter = false
    @State private var showPhotoPicker = false
    @State private var photoItems: [PhotosPickerItem] = []
    @State private var showCamera = false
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
                            if conversation.synced == true {
                                syncedLoadingState
                            } else {
                                emptyState
                            }
                        }

                        ForEach(Array(conversation.messages.enumerated()), id: \.element.id) { index, msg in
                            MessageBubble(
                                message: msg,
                                buyAction: purchaseAction,
                                retryAction: msg.failure != nil || msg.cutShort == true ? { retry(msg) } : nil,
                                signedInLine: signedInLine,
                                sourcesOpen: msg.role == .assistant && WebSourcesDisplay.startsOpen(conversation.messages, index: index)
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

            // Input bar (a desktop Code chat only shows its history here)
            if conversation.source == .editor {
                codeChatNote
            } else {
                if conversationSync.e2eLocked && ConversationSyncLogic.syncable(conversation) {
                    // End-to-end encryption is on and this iPhone can't encrypt yet: nothing goes up.
                    Text(ConversationSync.e2eLockedNote)
                        .font(.caption)
                        .foregroundColor(Theme.textMuted)
                        .frame(maxWidth: .infinity)
                        .padding(.horizontal, 16)
                        .padding(.top, 6)
                        .accessibilityIdentifier("e2eLockedNote")
                }
                inputBar
            }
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
        .onReceive(NotificationCenter.default.publisher(for: .edgeCoderConversationSynced)) { note in
            // A pull changed the open chat: show the merged copy (not mid-reply; it saves after).
            guard let id = note.object as? String, id == conversation.id, !isStreaming else { return }
            if let loaded = conversationStore.load(id: id) {
                conversation = loaded
            } else {
                // Deleted on another device.
                conversation = Conversation(source: .chat)
            }
        }
        .onChange(of: conversationSync.userId) { _, _ in
            // Another account (or signed out): never keep showing a chat that isn't theirs.
            guard !ChatFixture.isEnabled, !isStreaming else { return }
            if let owner = conversationStore.owners[conversation.id], owner != conversationSync.userId {
                conversation = Conversation(source: .chat)
            }
        }
        .onChange(of: command) { _, cmd in
            guard let cmd else { return }
            command = nil
            switch cmd {
            case .select(let id): loadConversation(id: id)
            case .newChat: newChat()
            }
        }
        .fileImporter(isPresented: $showFileImporter, allowedContentTypes: [.item], allowsMultipleSelection: true) { result in
            switch result {
            case .success(let urls): attachFiles(urls)
            case .failure(let error): attachError = error.localizedDescription
            }
        }
        .photosPicker(isPresented: $showPhotoPicker, selection: $photoItems, maxSelectionCount: ChatAttachmentFormat.maxAttachments, matching: .images)
        .onChange(of: photoItems) { _, items in
            guard !items.isEmpty else { return }
            photoItems = []
            attachPhotos(items)
        }
        .fullScreenCover(isPresented: $showCamera) {
            CameraPicker { image in attachCameraPhoto(image) }
                .ignoresSafeArea()
        }
        .onAppear { applySharedDraft() }
        .onChange(of: shareInbox.draft) { _, _ in applySharedDraft() }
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

    /// A synced chat whose messages are still on the portal: loading, couldn't load (Retry), or empty.
    private var syncedLoadingState: some View {
        let id = conversation.id
        let loading = conversationSync.fetching.contains(id)
        let failed = !loading && conversationSync.pullFailed.contains(id)
        return VStack(spacing: 10) {
            Spacer()
            if loading {
                ProgressView()
            }
            Text(loading ? "Loading from your account\u{2026}" : failed ? "Couldn't load this chat." : "No messages yet.")
                .font(.footnote)
                .foregroundColor(Theme.textMuted)
            if failed {
                Button("Retry") { Task { await conversationSync.pullOne(id) } }
                    .font(.footnote.weight(.semibold))
                    .accessibilityIdentifier("chatLoadRetry")
            }
            Spacer()
        }
        .frame(maxWidth: .infinity, minHeight: 300)
    }

    /// In place of the message box for a desktop Code chat: it runs tools on your computer.
    private var codeChatNote: some View {
        HStack(spacing: 8) {
            Image(systemName: "laptopcomputer")
                .font(.footnote)
                .accessibilityHidden(true)
            Text("Code chats continue on your computer.")
                .font(.footnote)
        }
        .foregroundColor(Theme.textMuted)
        .frame(maxWidth: .infinity)
        .padding(.horizontal, 16)
        .padding(.vertical, 14)
        .background(ComposerBackdrop())
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("codeChatNote")
    }

    // MARK: - Input Bar

    private var canSend: Bool {
        (!inputText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !attachments.isEmpty) && !isStreaming && reading == 0
    }

    private var inputBar: some View {
        VStack(alignment: .leading, spacing: 6) {
            if !attachments.isEmpty || reading > 0 {
                AttachmentChipsRow(attachments: attachments, reading: reading) { id in
                    attachments.removeAll { $0.id == id }
                    attachError = nil
                }
            }
            if let attachError {
                HStack(alignment: .top, spacing: 6) {
                    Image(systemName: "exclamationmark.circle")
                        .accessibilityHidden(true)
                    Text(attachError)
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 0)
                    Button {
                        self.attachError = nil
                    } label: {
                        Image(systemName: "xmark")
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Dismiss")
                }
                .font(.caption)
                .foregroundColor(Theme.red)
                .padding(.horizontal, 6)
                .accessibilityIdentifier("attachError")
            }
            BackgroundTasksLink(tasks: replyTasks) { showTasks = true }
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
        .sheet(isPresented: $showTasks) {
            // A web call can't stop alone: its stop stops the reply (what arrived so far stays).
            BackgroundTasksSheet(tasks: replyTasks, onStop: { _ in replyTask?.cancel() })
                .presentationDetents([.medium, .large])
        }
    }

    /// The composer's "+" menu: files and photos, the model and web search (a new chat is the
    /// header's compose button).
    @ViewBuilder
    private var plusMenuItems: some View {
        Button {
            showFileImporter = true
        } label: {
            Label("Attach file", systemImage: "paperclip")
        }
        Button {
            showPhotoPicker = true
        } label: {
            Label("Photo library", systemImage: "photo.on.rectangle")
        }
        if CameraPicker.isAvailable {
            Button {
                showCamera = true
            } label: {
                Label("Take photo", systemImage: "camera")
            }
        }
        Divider()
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
    }

    // MARK: - Attachments

    /// Room for more files on this message, else the note why not.
    private func roomForFiles() -> Int {
        let room = ChatAttachmentFormat.maxAttachments - attachments.count - reading
        if room <= 0 { attachError = Self.tooManyFiles }
        return max(0, room)
    }

    private static let tooManyFiles = "A message can have up to \(ChatAttachmentFormat.maxAttachments) files."

    private func attachFiles(_ urls: [URL]) {
        let room = roomForFiles()
        for url in urls.prefix(room) {
            read { await ChatAttachmentReader.read(url: url) }
        }
        if urls.count > room, room > 0 { attachError = Self.tooManyFiles }
    }

    private func attachPhotos(_ items: [PhotosPickerItem]) {
        let room = roomForFiles()
        for (i, item) in items.prefix(room).enumerated() {
            let name = "Photo\(items.count > 1 ? " \(i + 1)" : "").\(item.supportedContentTypes.first?.preferredFilenameExtension ?? "jpg")"
            read {
                guard let data = try? await item.loadTransferable(type: Data.self) else {
                    return .failure(.init(message: "That photo couldn't be loaded."))
                }
                return await ChatAttachmentReader.read(imageData: data, name: name)
            }
        }
    }

    private func attachCameraPhoto(_ image: UIImage) {
        guard roomForFiles() > 0, let data = image.jpegData(compressionQuality: 0.85) else { return }
        read { await ChatAttachmentReader.read(imageData: data, name: "Photo.jpg") }
    }

    /// Reads one file off the main thread and puts it on the composer (or says why it can't).
    private func read(_ work: @escaping @Sendable () async -> Result<ChatAttachment, ChatAttachmentReader.Failure>) {
        reading += 1
        attachError = nil
        Task {
            let result = await Task.detached(priority: .userInitiated) { await work() }.value
            reading -= 1
            switch result {
            case .success(let a): attachments.append(a)
            case .failure(let e): attachError = e.message
            }
        }
    }

    /// A share from another app (ShareInbox): its chat opens with the files on the composer, ready
    /// for you to send.
    private func applySharedDraft() {
        guard let draft = shareInbox.draft, !isStreaming else { return }
        shareInbox.draft = nil
        if let id = draft.chatId, conversationStore.load(id: id) != nil {
            if id != conversation.id { loadConversation(id: id) }
        } else {
            newChat()
        }
        attachments = Array(draft.attachments.prefix(ChatAttachmentFormat.maxAttachments))
        if !draft.note.isEmpty { inputText = draft.note }
        attachError = draft.errors.isEmpty ? nil : draft.errors.joined(separator: "\n")
        inputFocused = true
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
                Text("Searches when a question needs fresh information.")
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
        let typed = (retrying ?? inputText).trimmingCharacters(in: .whitespacesAndNewlines)
        let files = retrying == nil ? attachments : []
        guard !typed.isEmpty || !files.isEmpty, !isStreaming, reading == 0 else { return }
        // The files go inside the message, as the desktop sends them (ChatAttachmentFormat).
        let text = ChatAttachmentFormat.compose(typed: typed, attachments: files)
        if let tooLong = ChatAttachmentFormat.sizeError(text) {
            attachError = tooLong
            return
        }

        if retrying == nil {
            inputText = ""
            attachments = []
            attachError = nil
        }
        let isRetry = retrying != nil && conversation.messages.last(where: { $0.role == .user })?.content == text
        if !isRetry { conversation.addMessage(role: .user, content: text) }

        isStreaming = true
        streamingContent = ""
        streamProgress = nil
        streamStatus = ""
        replyTasks = .empty
        follow.replyStarted()

        // The chat this reply is for: another chat opened meanwhile is never written to.
        let owner = conversation.id
        replyTask = Task {
            if ChatFixture.streamsDemo {
                await streamDemoReply()
            } else if usesPortal {
                await sendViaPortal(text, resend: isRetry, owner: owner)
            } else {
                await sendOnDevice(owner: owner)
            }
            // You opened another chat meanwhile: that one is left as it is (a synced chat's reply
            // reaches its own chat through your account).
            guard conversation.id == owner else { return }
            conversationStore.save(conversation)
            conversationStore.saveLastId(conversation.id, source: .chat)
            streamingContent = ""
            streamProgress = nil
            streamStatus = ""
            replyTasks = .empty
            isStreaming = false
            replyTask = nil
        }
    }

    /// Local model, a nearby device, or the offline note (ChatRouter).
    private func sendOnDevice(owner: String) async {
        let session = chatRouter.routeChatStreaming(
            messages: conversation.messages,
            requestedModel: conversation.selectedModel
        )
        streamProgress = session.getProgress()
        do {
            for try await chunk in session.tokens {
                // Another chat opened: this screen's streaming state is that chat's now.
                guard conversation.id == owner else { continue }
                streamingContent += chunk
                streamProgress = session.getProgress()
            }
            guard conversation.id == owner else { return }
            let p = session.getProgress()
            let footer = p.routeLabel.isEmpty ? nil : [p.model.isEmpty ? nil : p.model, p.routeLabel, p.route == .local || p.route == .blePeer ? "free" : nil].compactMap { $0 }.joined(separator: " \u{00B7} ")
            conversation.addMessage(role: .assistant, content: streamingContent, footer: footer)
        } catch {
            guard conversation.id == owner else { return }
            conversation.addMessage(role: .assistant, content: "", failure: ChatFailureInfo(message: error.localizedDescription, retryText: lastUserText))
        }
    }

    /// The web chat API: the reply streams in, then its footer (cSats spent and where it ran), or
    /// the shared failure line with Buy cSats / Retry (src/portal/pages/chat.ts).
    private func sendViaPortal(_ text: String, resend: Bool, owner: String) async {
        let started = Date()
        var failure: ChatFailureInfo?
        var footer: String?
        var gotDone = false
        let web = webOn
        var doneWeb: PortalWebUsage?
        var webOff: (reason: String, message: String)?
        // End-to-end encryption on (docs/chat-e2e.md): the portal can't run a synced chat it can't
        // read, so the turn goes to a web chat (kept by the portal, encrypted only at rest, not synced).
        let e2eOn = await conversationSync.sealsPushes()
        var e2eWebChat = false
        do {
            let convId: String
            if let id = conversation.portalConversationId, !(e2eOn && id == conversation.id) {
                convId = id
            } else if !e2eOn, let id = await conversationSync.ensureRemote(conversation, pendingMessageId: conversation.messages.last(where: { $0.role == .user })?.id) {
                // Synced: the portal runs the chat under its own id, so every device sees the turn.
                convId = id
                conversation.portalConversationId = id
            } else {
                let shown = ChatAttachmentFormat.split(text)
                let title = shown.text.isEmpty ? (shown.files.first ?? "New chat") : shown.text
                convId = try await PortalChatClient.shared.createConversation(title: String(title.prefix(60)))
                conversation.portalConversationId = convId
                e2eWebChat = e2eOn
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
                // Another chat opened: read to the end (the portal keeps a synced chat's reply), shown nowhere here.
                guard conversation.id == owner else { continue }
                switch event {
                case .content(let c):
                    streamingContent += c
                    streamStatus = ""
                case .retract(let n):
                    streamingContent = PortalChatParser.retracting(streamingContent, chars: n)
                case .status(let s):
                    // "Searching the web…", "Reading example.com…" may come between parts of an answer too.
                    streamStatus = s
                case .web(let w):
                    var p = streamProgress ?? StreamProgress()
                    p.webLine = w.footerLine
                    streamProgress = p
                case .webOff(let reason, let message):
                    webOff = (reason, message)
                case .tasks(let list):
                    replyTasks = list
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
            guard conversation.id == owner else { return }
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
        guard conversation.id == owner else { return }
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
            if e2eWebChat, !(conversation.webNotedReasons ?? []).contains(ConversationSync.e2eWebChatReason) {
                conversation.messages[last].webNote = ConversationSync.e2eWebChatNote
                conversation.webNotedReasons = (conversation.webNotedReasons ?? []) + [ConversationSync.e2eWebChatReason]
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
            case .notConnectedToInternet: return "No internet connection."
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
        guard let loaded = conversationStore.load(id: id) ?? conversationStore.conversations.first(where: { $0.id == id }) else { return }
        // A reply still coming in the chat you left is never written into this one (sendMessage).
        conversation = loaded
        streamingContent = ""
        isStreaming = false
        if loaded.synced == true {
            Task { await conversationSync.pullOne(id) }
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
        // Never another account's chat (or a claimed one while signed out).
        let owners = conversationStore.owners
        let mine: (String) -> Bool = { id in owners[id] == nil || owners[id] == conversationSync.userId }
        if let lastId = conversationStore.lastId(source: .chat), mine(lastId),
           let loaded = conversationStore.load(id: lastId) {
            conversation = loaded
        } else {
            let recent = conversationStore.list(source: .chat)
            if let first = recent.first(where: { mine($0.id) }),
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
