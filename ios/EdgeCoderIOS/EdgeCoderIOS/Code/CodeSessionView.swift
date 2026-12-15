import SwiftUI

/// One coding session on a computer: its transcript, tool steps, approvals, and a composer.
/// While a turn runs or waits for an approval the snapshot is fetched again every ~2.5 s (live
/// streaming comes later); polling stops when the view goes away or the app leaves the foreground.
struct CodeSessionView: View {
    @ObservedObject var store: CodeStore
    let agentId: String
    let sessionId: String

    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.openURL) private var openURL
    /// Whether its computer ever sent the account a copy (the account read's `synced`).
    @State private var accountSynced = true
    @State private var snapshot: CodeSessionSnapshot?
    @State private var older: [CodeMessage] = []
    /// The account's copy of the thread (read first, at once; the computer adds its live state).
    @State private var account: [CodeMessage] = []
    @State private var moreOlder = true
    @State private var loadError: String?
    @State private var note: String?
    @State private var draft = ""
    @State private var busy = false
    @State private var refreshing = false
    /// Polls left after a write, until the Mac reports the turn as running.
    @State private var kick = 0
    /// The message just sent, until its turn starts (or it's stalled: `stalled`).
    @State private var watch: CodeTurnWatch?
    /// A sent message whose turn never started: the banner with Retry.
    @State private var stalled: CodeTurnWatch?
    @State private var confirmUndo = false
    /// Full access was picked: the confirm alert is up.
    @State private var confirmFullAccess = false
    /// Choose a repo to push (a cloud session started with none).
    @State private var choosingRepo = false
    @FocusState private var draftFocused: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    /// Whether the transcript follows a running turn (see ReplyFollow).
    @State private var follow = ReplyFollow()
    @State private var scrollState = TranscriptScrollState()
    @State private var runningHeight: CGFloat = 0
    /// Bumped to scroll to the end (after you send a message).
    @State private var scrollToEndTick = 0
    /// The first snapshot has been shown (scrolled to its end).
    @State private var initialScrollDone = false
    /// The "Background tasks" sheet is up.
    @State private var showTasks = false
    /// The model picker (Chat's) is up.
    @State private var showModelPicker = false
    @EnvironmentObject private var sessionStore: SessionStore

    static let pollInterval: UInt64 = 2_500_000_000

    private var machine: CodeMachine? { store.machine(agentId) }
    /// A cloud session started with no repository: its project has no GitHub remote yet.
    private var needsRepo: Bool {
        guard agentId == CodeCloud.agentId, let m = machine, let s = m.sessions.first(where: { $0.sessionId == sessionId }) else { return false }
        return m.project(s.projectId)?.remote == nil
    }
    /// Its computer is here, or away and the portal takes this session's messages meanwhile (the
    /// cloud runs them, or keeps them for when it's back): the composer stays.
    private var canDrive: Bool { machine.map { $0.canDrive || $0.canMessage(sessionId) } ?? false }
    private var status: CodeSessionStatus { snapshot?.status ?? .idle }
    private var pollKey: String { "\(scenePhase == .active)-\(status.isActive)-\(kick > 0)-\(watch != nil)" }

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 6) {
                    if let snapshot {
                        header(snapshot)
                        let all = CodeTranscript.merged(older: older, account: account, live: snapshot.tail)
                        if moreOlder && !all.isEmpty {
                            Button("Load earlier messages") { Task { await loadOlder() } }
                                .font(.callout)
                                .frame(maxWidth: .infinity)
                                .padding(.vertical, 6)
                        }
                        ForEach(Array(all.enumerated()), id: \.element.id) { i, m in
                            messageView(m, seconds: m.role == "assistant" ? CodeWork.turnSeconds(all, i) : nil)
                        }
                        if let running = snapshot.running {
                            runningView(running)
                        }
                        ForEach(snapshot.queue) { q in queuedView(q) }
                        if encryptedAwayLine != nil && !accountSynced && all.isEmpty {
                            // Its computer never sent the account a copy: its messages are there, not lost.
                            Text(CodeSessionE2E.notSyncedLine)
                                .font(.caption)
                                .foregroundColor(Theme.textMuted)
                                .padding(.horizontal, 20)
                        }
                        if watch == nil && encryptedAwayLine != nil && status == .queued {
                            // A message kept for its computer (the cloud can't run it): waiting, never "sent".
                            Label(CodeTurnWatch.keptText, systemImage: "clock")
                                .font(.caption)
                                .foregroundColor(Theme.textMuted)
                                .padding(.horizontal, 20)
                                .accessibilityIdentifier("codeKeptForComputer")
                        }
                        if watch != nil && !status.isActive {
                            HStack(spacing: 8) {
                                ProgressView().controlSize(.small)
                                Text(CodeTurnWatch.waitingText(queued: status == .queued, forComputer: encryptedAwayLine != nil))
                                    .font(.caption)
                                    .foregroundColor(Theme.textMuted)
                            }
                            .padding(.horizontal, 20)
                            .accessibilityElement(children: .combine)
                        }
                        if let stalled, watch == nil, !status.isActive {
                            CodeErrorBanner(text: CodeTurnWatch.stalledText(queued: status == .queued)) {
                                Task { await retryStalled(stalled) }
                            }
                            .padding(.horizontal, 16)
                        }
                        ForEach(snapshot.pending) { p in
                            CodeApprovalCard(
                                approval: p, canDrive: canDrive, busy: busy, remoteModes: snapshot.session.remoteModes,
                                answer: { approved in
                                    Task { await act { try await store.api.approve(agentId: agentId, sessionId: sessionId, callId: p.callId, approved: approved) } }
                                },
                                allowForSession: {
                                    Task { await act { try await store.api.approve(agentId: agentId, sessionId: sessionId, callId: p.callId, approved: true, forSession: true) } }
                                }
                            )
                            .padding(.horizontal, 16)
                        }
                        if snapshot.awaitingPlanApproval && canDrive {
                            planCard
                        }
                        if canDrive, let offer = CodeCapacityFallback.offer(messages: all, session: snapshot.session, active: status.isActive) {
                            fallbackCard(offer)
                        }
                    } else if let loadError {
                        CodeErrorBanner(text: loadError) { Task { await refresh() } }
                            .padding(16)
                    }
                    // Before the first answer: the session's title is already up and the composer
                    // works; the conversation appears when it comes (never "asking a computer").
                    Color.clear.frame(height: 1).id("bottom")
                }
                .padding(.vertical, 8)
            }
            .scrollDismissesKeyboard(.interactively)
            // A tap on the transcript puts the keyboard away (buttons in it still work).
            .simultaneousGesture(TapGesture().onEnded { draftFocused = false })
            .transcriptScrollTracking($scrollState, follow: $follow)
            .onChange(of: snapshot?.seq) { old, _ in
                if old == nil {
                    // First load: start at the end; a turn already running is followed while it fits.
                    proxy.scrollTo("bottom", anchor: .bottom)
                    if snapshot?.running != nil { follow.replyStarted() }
                    initialScrollDone = true
                } else if follow.replyGrew(replyHeight: runningHeight, visibleHeight: scrollState.visibleHeight, reserved: 40) {
                    proxy.scrollTo("bottom", anchor: .bottom)
                }
            }
            .onChange(of: snapshot?.running != nil) { _, running in
                guard initialScrollDone else { return }
                if running {
                    // A turn started: scroll once so its start is in view, then follow only while it fits.
                    follow.replyStarted()
                    scrollToEnd(proxy, animated: true)
                } else if follow.replyEnded() {
                    scrollToEnd(proxy, animated: false)
                }
            }
            .onChange(of: scrollToEndTick) { _, _ in scrollToEnd(proxy, animated: true) }
            .overlay(alignment: .bottomTrailing) {
                if !scrollState.atBottom && snapshot != nil {
                    JumpToLatestButton {
                        follow.jumpedToLatest(replyArriving: snapshot?.running != nil)
                        scrollToEnd(proxy, animated: true)
                    }
                    .padding(.trailing, 16)
                    .padding(.bottom, 8)
                }
            }
            .animation(reduceMotion ? nil : .easeInOut(duration: 0.2), value: scrollState.atBottom)
        }
        // The transcript fades out under the title pill instead of showing around it.
        .overlay(alignment: .top) { TopFade(height: 28) }
        .background(Theme.bgBase)
        .navigationTitle(sessionTitle)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar { toolbarContent }
        .toolbarBackground(Theme.bgBase, for: .navigationBar)
        .toolbarBackground(.visible, for: .navigationBar)
        .safeAreaInset(edge: .bottom) { bottomBar }
        .refreshable { await refresh() }
        .task {
            // Opened from the drawer before the machine list loaded: whether it can be driven comes from there.
            if machine == nil { store.refreshInBackground() }
            await refresh()
        }
        .task(id: pollKey) { await poll() }
        .confirmationDialog("Undo the last turn?", isPresented: $confirmUndo, titleVisibility: .visible) {
            Button("Undo last turn", role: .destructive) {
                Task { await act { try await store.api.undo(agentId: agentId, sessionId: sessionId, turnId: snapshot?.lastTurnId) } }
            }
        } message: {
            Text("Files the last turn changed go back to how they were before it.")
        }
        .sheet(isPresented: $choosingRepo) {
            ChooseCloudRepoSheet(sessionId: sessionId) { r in
                note = CodeCloud.repoChosenText(r)
                store.refreshInBackground()
            }
        }
        .alert(CodeMode.fullAccessConfirmTitle, isPresented: $confirmFullAccess) {
            Button("Turn on Full access", role: .destructive) {
                Task { await act { try await store.api.setMode(agentId: agentId, sessionId: sessionId, mode: .full, confirmFull: true) } }
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text(CodeMode.fullAccessConfirmMessage)
        }
    }

    // MARK: - Pieces

    private var sessionTitle: String {
        snapshot?.session.title ?? machine?.sessions.first { $0.sessionId == sessionId }?.title ?? "Session"
    }

    /// "edgecoder · main" under the title.
    private var sessionSubtitle: String? {
        // Never the machine's name: a session is an account item (machine names show only in Settings).
        guard let s = snapshot?.session else { return nil }
        let line = [s.projectName, s.branch].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " \u{00B7} ")
        return line.isEmpty ? nil : line
    }

    /// The newest turn that changed files (the "N files changed" chip above the composer).
    private var lastChangedTurn: CodeMessage? {
        guard let s = snapshot else { return nil }
        return CodeTranscript.merged(older: older, account: account, live: s.tail).last { $0.turnId != nil && !$0.changedFiles.isEmpty && !$0.undone }
    }

    private func header(_ s: CodeSessionSnapshot) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 8) {
                CodeStatusPill(text: status.label, color: status == .running ? Theme.green : status == .waiting || status == .queued ? Theme.accent : Theme.textMuted)
                Spacer(minLength: 0)
                Label(s.session.modeLabel, systemImage: s.session.mode == CodeMode.full.rawValue ? "exclamationmark.shield" : "shield.lefthalf.filled")
                    .foregroundColor(s.session.mode == CodeMode.full.rawValue ? Theme.accent : Theme.textMuted)
                    .accessibilityLabel("Mode: \(s.session.modeLabel)")
            }
            if let line = s.session.allowancesLine {
                Text(line)
                    .foregroundColor(Theme.textSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            checkoutRow(s.session)
        }
        .font(.caption)
        .foregroundColor(Theme.textMuted)
        .padding(.horizontal, 20)
        .padding(.bottom, 4)
    }

    /// "421 commits behind origin/main · Update" and "Restore session changes" (newer Macs).
    @ViewBuilder
    private func checkoutRow(_ info: CodeSessionInfo) -> some View {
        let drive = canDrive && info.checkoutActions && !info.running
        if info.checkoutLine != nil || info.lostFiles > 0 {
            HStack(spacing: 6) {
                if let line = info.checkoutLine {
                    Text(line).foregroundColor(Theme.textSecondary)
                    if drive {
                        Button("Update") { Task { _ = await act { try await store.api.updateCheckout(agentId: agentId, sessionId: sessionId) } } }
                            .disabled(busy || info.checkout?.blocker != nil)
                    }
                }
                if info.lostFiles > 0 && drive {
                    Button("Restore session changes") { Task { _ = await act { try await store.api.restoreChanges(agentId: agentId, sessionId: sessionId) } } }
                        .disabled(busy)
                }
            }
            if let why = info.checkout?.blocker, info.checkoutLine != nil {
                Text("Can't update: \(why)").foregroundColor(Theme.textMuted).fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    @ViewBuilder
    private func messageView(_ m: CodeMessage, seconds: Double? = nil) -> some View {
        switch m.role {
        case "user":
            if m.by == "web" {
                VStack(alignment: .trailing, spacing: 2) {
                    Text("You (web)")
                        .font(.caption2)
                        .foregroundColor(Theme.textMuted)
                        .frame(maxWidth: .infinity, alignment: .trailing)
                        .padding(.horizontal, 20)
                    MessageBubble(message: ChatMessage(role: .user, content: m.content))
                }
            } else {
                MessageBubble(message: ChatMessage(role: .user, content: m.content))
            }
        case "assistant":
            VStack(alignment: .leading, spacing: 4) {
                let parts = m.parts
                CodeWorkView(steps: m.steps, notes: parts.notes, running: false, seconds: seconds).padding(.horizontal, 20)
                if !parts.answer.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { MessageBubble(message: ChatMessage(role: .assistant, content: parts.answer)) }
                if let turnId = m.turnId, !m.changedFiles.isEmpty {
                    NavigationLink(value: CodeRoute.diff(agentId: agentId, sessionId: sessionId, turnId: turnId)) {
                        QuietChip {
                            Image(systemName: "doc.text.magnifyingglass").accessibilityHidden(true)
                            Text(m.undone ? "\(filesLabel(m.changedFiles.count)) (undone)" : filesLabel(m.changedFiles.count))
                            Image(systemName: "chevron.right").font(.caption2).accessibilityHidden(true)
                        }
                    }
                    .buttonStyle(.plain)
                    .padding(.horizontal, 20)
                    .accessibilityHint("Shows what this turn changed")
                } else if m.undone {
                    Text("Undone")
                        .font(.caption)
                        .foregroundColor(Theme.textMuted)
                        .padding(.horizontal, 16)
                }
                Text(RanNote.forCodeReply(agentId: agentId, machineIsCloud: machine?.isCloud ?? false, message: m))
                    .font(.caption2)
                    .foregroundColor(Theme.textMuted)
                    .padding(.horizontal, 20)
            }
        default:
            Text(m.content)
                .font(.caption)
                .foregroundColor(Theme.textMuted)
                .frame(maxWidth: .infinity)
                .padding(.vertical, 4)
        }
    }

    private func filesLabel(_ n: Int) -> String {
        n == 1 ? "1 file changed" : "\(n) files changed"
    }

    private func runningView(_ r: CodeRunningTurn) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            let parts = r.parts
            CodeWorkView(steps: r.steps, notes: parts.notes, running: true, live: parts.live).padding(.horizontal, 20)
            MessageBubble(message: ChatMessage(role: .assistant, content: parts.answer), streaming: status == .running, statusText: status == .waiting ? "Waiting for your approval" : "Working…")
        }
        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { runningHeight = $0 }
    }

    private func scrollToEnd(_ proxy: ScrollViewProxy, animated: Bool) {
        if animated && !reduceMotion {
            withAnimation(.easeOut(duration: 0.2)) { proxy.scrollTo("bottom", anchor: .bottom) }
        } else {
            proxy.scrollTo("bottom", anchor: .bottom)
        }
    }

    private func queuedView(_ q: CodeQueuedMessage) -> some View {
        HStack(alignment: .top, spacing: 8) {
            Image(systemName: "clock").foregroundColor(Theme.textMuted).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text("Queued").font(.caption.weight(.semibold)).foregroundColor(Theme.textMuted)
                Text(q.text).font(.callout).foregroundColor(Theme.textPrimary).lineLimit(4)
            }
            Spacer(minLength: 0)
            if canDrive {
                Button {
                    Task { await act { try await store.api.unqueue(agentId: agentId, sessionId: sessionId, queuedId: q.id) } }
                } label: {
                    Image(systemName: "xmark.circle.fill").foregroundColor(Theme.textMuted)
                }
                .accessibilityLabel("Remove queued message")
            }
        }
        .padding(12)
        .background(Theme.bgElevated)
        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        .padding(.horizontal, 16)
    }

    /// The last reply had no capacity on its network model: that message again on the default cloud model, this turn only.
    private func fallbackCard(_ offer: CodeCapacityFallback.Offer) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            if offer.macTakesIt {
                Button(offer.buttonTitle) {
                    Task {
                        if await act({ try await store.api.sendAgain(agentId: agentId, sessionId: sessionId, text: offer.text, model: offer.model) }) {
                            follow.replyStarted()
                            scrollToEndTick += 1
                        }
                    }
                }
                .buttonStyle(.borderedProminent)
                .disabled(busy)
                Text("This message only; the session keeps its model.")
                    .font(.footnote)
                    .foregroundColor(Theme.textSecondary)
            } else {
                Text(offer.updateLine)
                    .font(.callout)
                    .foregroundColor(Theme.textSecondary)
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.bgSurface)
        .overlay(RoundedRectangle(cornerRadius: 14).stroke(Theme.borderStrong, lineWidth: 1))
        .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        .padding(.horizontal, 16)
    }

    private var planCard: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("Approve this plan?")
                .font(.headline)
            Text("It starts making changes in the mode you pick.")
                .font(.callout)
                .foregroundColor(Theme.textSecondary)
            HStack {
                Button("Approve, ask first") {
                    Task { await act { try await store.api.approvePlan(agentId: agentId, sessionId: sessionId, mode: .ask) } }
                }
                .buttonStyle(.bordered)
                Button("Approve, accept edits") {
                    Task { await act { try await store.api.approvePlan(agentId: agentId, sessionId: sessionId, mode: .autoEdits) } }
                }
                .buttonStyle(.borderedProminent)
            }
            .disabled(busy)
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.bgSurface)
        .overlay(RoundedRectangle(cornerRadius: 14).stroke(Theme.borderStrong, lineWidth: 1))
        .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        .padding(.horizontal, 16)
    }

    @ToolbarContentBuilder
    private var toolbarContent: some ToolbarContent {
        ToolbarItem(placement: .principal) {
            FloatingTitlePill(title: sessionTitle, subtitle: sessionSubtitle)
        }
        ToolbarItem(placement: .topBarTrailing) {
            if canDrive, let s = snapshot {
                Menu {
                    Picker("Mode", selection: Binding(
                        get: { CodeMode(rawValue: s.session.mode) },
                        set: { m in
                            guard let m, m.rawValue != s.session.mode else { return }
                            if m == .full {
                                confirmFullAccess = true
                            } else {
                                Task { await act { try await store.api.setMode(agentId: agentId, sessionId: sessionId, mode: m) } }
                            }
                        }
                    )) {
                        ForEach(CodeMode.choices(remoteModes: s.session.remoteModes)) { Text($0.label).tag(Optional($0)) }
                    }
                    if !s.session.remoteModes, let current = CodeMode(rawValue: s.session.mode), current.needsRemoteModes {
                        Text("Now: \(s.session.modeLabel)")
                    }
                    if needsRepo {
                        Button { choosingRepo = true } label: {
                            Label("Choose a repo to push", systemImage: "arrow.up.doc")
                        }
                    }
                    if status == .idle, s.lastTurnId != nil {
                        Button(role: .destructive) { confirmUndo = true } label: {
                            Label("Undo last turn", systemImage: "arrow.uturn.backward")
                        }
                    }
                } label: {
                    Image(systemName: "ellipsis.circle")
                }
                .accessibilityLabel("Session options")
            }
        }
    }

    private var bottomBar: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let note {
                Text(note)
                    .font(.caption)
                    .foregroundColor(Theme.red)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 8)
            }
            if canDrive {
                if let s = snapshot {
                    BackgroundTasksLink(tasks: s.tasks) { showTasks = true }
                }
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        if status.isActive {
                            Button(role: .destructive) {
                                Task { await act { try await store.api.cancel(agentId: agentId, sessionId: sessionId) } }
                            } label: {
                                QuietChip {
                                    Image(systemName: "stop.circle").foregroundColor(Theme.red).accessibilityHidden(true)
                                    Text("Stop")
                                }
                            }
                            .buttonStyle(.plain)
                        } else if snapshot?.lastTurnId != nil {
                            Button {
                                confirmUndo = true
                            } label: {
                                QuietChip {
                                    Image(systemName: "arrow.uturn.backward").accessibilityHidden(true)
                                    Text("Undo last turn")
                                }
                            }
                            .buttonStyle(.plain)
                        }
                        if let turn = lastChangedTurn, let turnId = turn.turnId {
                            NavigationLink(value: CodeRoute.diff(agentId: agentId, sessionId: sessionId, turnId: turnId)) {
                                QuietChip {
                                    Text("Diff").foregroundColor(Theme.textPrimary)
                                    Text(filesLabel(turn.changedFiles.count))
                                }
                            }
                            .buttonStyle(.plain)
                            .accessibilityHint("Shows what the last turn changed")
                        }
                        if busy { ProgressView().controlSize(.small) }
                    }
                    .padding(.horizontal, 4)
                }
                if let line = encryptedAwayLine {
                    Text(line)
                        .font(.footnote)
                        .foregroundColor(Theme.textSecondary)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, 8)
                        .accessibilityIdentifier("codeE2EAwayLine")
                    if let info = snapshot?.session, CodeSessionE2E.needsGitHub(info) {
                        Button("Connect GitHub") { openURL(BitGitHub.connectURL(portal: APIClient.shared.config.portalBaseURL)) }
                            .font(.footnote.weight(.semibold))
                            .padding(.horizontal, 8)
                            .accessibilityHint("Opens your EdgeCoder settings on the web")
                    }
                }
                ComposerPill(
                    text: $draft,
                    placeholder: status.isActive ? "Queue a message\u{2026}" : "Message\u{2026}",
                    focused: $draftFocused,
                    canSend: !sendDisabled,
                    onSend: {
                        // The box empties at once; the text comes back only if the send fails.
                        guard let text = ComposerSend.take(&draft) else { return }
                        Task {
                            if await send(text) {
                                follow.replyStarted()
                                scrollToEndTick += 1
                            } else {
                                ComposerSend.restore(&draft, sent: text)
                            }
                        }
                    }
                )
                if CodeModelChoice.canChange(agentId: agentId), let s = snapshot {
                    modelButton(s.session)
                }
            } else if let m = machine {
                Text(CodeMachineCopy.hint(m) ?? CodeMachineCopy.turnOnHint)
                    .font(.callout)
                    .foregroundColor(Theme.textSecondary)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 8)
            }
        }
        .padding(.horizontal, 12)
        .padding(.top, 10)
        .padding(.bottom, 8)
        .background(ComposerBackdrop())
        .sheet(isPresented: $showTasks) {
            BackgroundTasksSheet(tasks: snapshot?.tasks ?? .empty, onStop: snapshot?.session.stopsTasks == true && canDrive ? { t in
                _ = await act { try await store.api.stopTask(agentId: agentId, sessionId: sessionId, taskId: t.id) }
            } : nil)
            .presentationDetents([.medium, .large])
        }
    }

    /// The session's model under the composer; picking one sets it for later turns ("settings").
    private func modelButton(_ info: CodeSessionInfo) -> some View {
        Button { showModelPicker = true } label: {
            HStack(spacing: 4) {
                Image(systemName: "cpu").font(.caption2)
                Text(CodeModelChoice.label(info.model)).font(.caption).lineLimit(1)
                Image(systemName: "chevron.up.chevron.down").font(.caption2)
            }
            .foregroundColor(Theme.textMuted)
        }
        .buttonStyle(.plain)
        .disabled(busy)
        .padding(.horizontal, 12)
        .accessibilityLabel("Model: \(CodeModelChoice.label(info.model))")
        .accessibilityHint("Choose the model for this session")
        .accessibilityIdentifier("codeModelPicker")
        .sheet(isPresented: $showModelPicker) {
            ModelPickerSheet(
                selectedModel: Binding(
                    get: { CodeModelChoice.choice(info.model) },
                    set: { choice in
                        guard CodeModelChoice.sessionModel(choice) != (info.model.isEmpty ? "auto" : info.model) else { return }
                        Task { await act { try await store.api.setModel(agentId: agentId, sessionId: sessionId, choice: choice) } }
                    }
                ),
                isPresented: $showModelPicker,
                localModels: [],
                localActiveModel: "",
                catalogModels: [],
                blePeers: [],
                isSignedIn: sessionStore.isAuthenticated
            )
        }
    }

    /// An end-to-end encrypted session whose Mac is away: messages go sealed.
    private var encryptedAway: Bool {
        // (Not known to be online counts as away: if its Mac is back, the portal says so and it goes plainly.)
        // A cloud session is marked e2e only when it started encrypted (docs/chat-e2e.md): always sealed.
        snapshot?.session.e2e == true && (agentId == CodeCloud.agentId || machine?.online != true)
    }

    /// Said while messages wait for the Mac: the portal's reason and its fix (`e2eAway`); none when the
    /// cloud runs them (`e2eCloud`, docs/chat-e2e.md "Cloud turns").
    private var encryptedAwayLine: String? {
        guard encryptedAway, let info = snapshot?.session else { return nil }
        return CodeSessionE2E.awayLine(for: info)
    }

    /// Sealed while an encrypted session's Mac is away (with a turn key and the history opened here
    /// when the cloud runs it, else kept for the Mac); otherwise as before.
    private func sendMessage(_ text: String, sealedRetry: Bool = false) async throws {
        if encryptedAway, let s = snapshot, let cid = s.conversationId {
            let history = s.session.e2eCloud ? CodeTranscript.merged(older: older, account: account, live: s.tail) : nil
            try await store.api.sendEncryptedWhileAway(agentId: agentId, sessionId: sessionId, conversationId: cid, text: text, cloudHistory: history)
        } else {
            do {
                try await store.api.send(agentId: agentId, sessionId: sessionId, text: text)
            } catch where !sealedRetry && CodeSessionE2E.needsSealing(error) {
                // Encrypted after all (the copy read as plain): read it again and send it sealed.
                await refresh()
                guard encryptedAway else { throw error }
                try await sendMessage(text, sealedRetry: true)
            }
        }
    }

    /// Sends, then watches for its turn to start (CodeTurnWatch): never an endless wait under "Idle".
    private func send(_ text: String) async -> Bool {
        let before = snapshot.map { CodeTranscript.merged(older: older, account: account, live: $0.tail) } ?? []
        stalled = nil
        guard await act({ try await sendMessage(text) }) else { return false }
        let w = CodeTurnWatch(text: text, sentAt: Date(), transcript: before)
        // Kept for its computer (the cloud can't run it): the "Waiting for its computer" line says so; no stall timer.
        watch = encryptedAwayLine != nil || w.phase(status: status, transcript: transcript, now: Date()) == .started ? nil : w
        return true
    }

    /// Retry on a stalled message: a queued one is only checked again (it's kept; never sent twice), otherwise it's sent again.
    private func retryStalled(_ w: CodeTurnWatch) async {
        stalled = nil
        if status == .queued {
            await refresh()
            watch = CodeTurnWatch(text: w.text, sentAt: Date(), transcript: transcript)
            checkWatch()
        } else if await send(w.text) {
            follow.replyStarted()
            scrollToEndTick += 1
        } else {
            stalled = w
        }
    }

    private var transcript: [CodeMessage] {
        snapshot.map { CodeTranscript.merged(older: older, account: account, live: $0.tail) } ?? []
    }

    /// The sent message's turn started (the usual running view takes over) or stalled (the banner).
    private func checkWatch() {
        guard let w = watch else { return }
        switch w.phase(status: status, transcript: transcript, now: Date()) {
        case .started: watch = nil
        case .stalled: watch = nil; stalled = w
        case .waiting: break
        }
    }

    private var sendDisabled: Bool {
        busy || draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    // MARK: - Loading

    private func refresh() async {
        guard !refreshing else { return }
        refreshing = true
        defer { refreshing = false }
        do {
            // The account's copy first: on screen at once, whatever its computer is doing (owner,
            // 2026-12-02: nothing waits on a Mac). Earlier messages page from it too.
            let online = machine?.online ?? true
            var fromAccount = false
            if snapshot == nil || !online || kick > 0 {
                do {
                    if let a = try await store.api.accountSnapshot(agentId: agentId, sessionId: sessionId) {
                        fromAccount = true
                        if a.synced != accountSynced { accountSynced = a.synced }
                        if a.snapshot.tail != account { account = a.snapshot.tail }
                        if older.isEmpty { moreOlder = a.more }
                        if snapshot == nil || !online { snapshot = a.snapshot }
                        loadError = nil
                    }
                } catch is CancellationError {
                    throw CancellationError()
                } catch {
                    // The computer may still answer below.
                }
            }
            // Its computer adds the live state (a running turn, approvals) in the background: a few
            // seconds at most when the account's copy is already showing, then it's left for the next poll.
            if online || !fromAccount {
                if fromAccount {
                    // Shown already: a computer that's slow or gone is no error here.
                    if let live = try? await store.api.liveSnapshot(agentId: agentId, sessionId: sessionId, within: 5), live != snapshot { snapshot = live }
                } else if snapshot != nil {
                    if let live = try await store.api.liveSnapshot(agentId: agentId, sessionId: sessionId, within: 5), live != snapshot { snapshot = live }
                } else {
                    let s = try await store.api.snapshot(agentId: agentId, sessionId: sessionId)
                    if s != snapshot { snapshot = s }
                }
            }
            loadError = nil
            // A stalled message whose turn ran after all (its Mac came back): the banner goes.
            if let s = stalled, s.started(status: status, transcript: transcript) { stalled = nil }
        } catch is CancellationError {
        } catch {
            let sentence = (error as? CodeError)?.sentence ?? error.localizedDescription
            if snapshot == nil { loadError = sentence } else { note = sentence }
        }
    }

    /// Re-fetches every ~2.5 s while the session runs or waits (or just after a write), only in the foreground.
    private func poll() async {
        guard scenePhase == .active, status.isActive || kick > 0 || watch != nil else { return }
        while !Task.isCancelled {
            try? await Task.sleep(nanoseconds: Self.pollInterval)
            if Task.isCancelled || scenePhase != .active { return }
            await refresh()
            if kick > 0 { kick = status.isActive ? 0 : kick - 1 }
            checkWatch()
            if !status.isActive && kick == 0 && watch == nil { return }
        }
    }

    private func loadOlder() async {
        let first = CodeTranscript.merged(older: older, account: account, live: snapshot?.tail ?? []).first?.id
        do {
            let page = try await store.api.earlierMessages(agentId: agentId, sessionId: sessionId, beforeId: first)
            older = page.items.filter { m in !older.contains { $0.id == m.id } } + older
            moreOlder = page.more
        } catch {
            note = (error as? CodeError)?.sentence ?? error.localizedDescription
        }
    }

    /// Runs one write, then refreshes and keeps polling for a few rounds so the turn shows up.
    @discardableResult
    private func act(_ write: () async throws -> Void) async -> Bool {
        busy = true
        note = nil
        defer { busy = false }
        do {
            try await write()
        } catch {
            note = (error as? CodeError)?.sentence ?? error.localizedDescription
            return false
        }
        await refresh()
        kick = 4
        return true
    }
}

// MARK: - Tool steps

/// A reply's work, like other coding agents show it: the model's notes and its steps folded into one
/// line ("Worked for 2m 10s · read 9 files, searched 5 times"), opened with a tap; while running, the
/// newest step on a quiet line under it. Edits, failures and refusals stay in view below.
struct CodeWorkView: View {
    let steps: [CodeToolStep]
    let notes: String
    let running: Bool
    var seconds: Double?
    /// A trailing note before the next step (running): shown as the newest step.
    var live: String = ""

    var body: some View {
        let folded = steps.filter { !CodeWork.keptOut($0) }
        let kept = steps.filter(CodeWork.keptOut)
        VStack(alignment: .leading, spacing: 4) {
            if !folded.isEmpty || !notes.isEmpty {
                ToolActivityLine(summary: CodeWork.line(steps: steps, running: running, seconds: seconds), systemImage: "list.bullet") {
                    VStack(alignment: .leading, spacing: 6) {
                        if !notes.isEmpty {
                            Text(notes)
                                .font(.caption)
                                .foregroundColor(Theme.textSecondary)
                        }
                        CodeStepsView(steps: folded)
                    }
                }
                if running, let latest {
                    Text(latest)
                        .font(.caption)
                        .foregroundColor(Theme.textMuted)
                        .lineLimit(1)
                        .truncationMode(.tail)
                        .padding(.leading, 26)
                        .accessibilityLabel("Now: \(latest)")
                        .accessibilityAddTraits(.updatesFrequently)
                }
            }
            if !kept.isEmpty { CodeStepsView(steps: kept) }
        }
    }

    private var latest: String? {
        if !live.isEmpty { return live }
        guard let last = steps.last else { return nil }
        let text = last.tool.replacingOccurrences(of: "_", with: " ") + " " + last.detail
        return text.trimmingCharacters(in: .whitespaces)
    }
}

/// A turn's tool calls, one row each.
struct CodeStepsView: View {
    let steps: [CodeToolStep]

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            ForEach(Array(steps.enumerated()), id: \.offset) { _, step in
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Image(systemName: icon(step.status))
                        .foregroundColor(color(step.status))
                        .font(.caption)
                        .accessibilityLabel(step.status)
                    Text(step.tool)
                        .font(.caption.monospaced().weight(.semibold))
                        .foregroundColor(Theme.textSecondary)
                    Text(step.detail)
                        .font(.caption.monospaced())
                        .foregroundColor(Theme.textMuted)
                        .lineLimit(2)
                        .truncationMode(.middle)
                    if step.sandboxed {
                        Text("sandboxed")
                            .font(.caption2)
                            .foregroundColor(Theme.textMuted)
                            .accessibilityLabel("Ran in the sandbox")
                    }
                }
            }
        }
    }

    private func icon(_ status: String) -> String {
        switch status {
        case "ok": return "checkmark.circle.fill"
        case "error": return "xmark.octagon.fill"
        case "denied": return "hand.raised.fill"
        case "pending": return "questionmark.circle.fill"
        default: return "circle.dotted"
        }
    }

    private func color(_ status: String) -> Color {
        switch status {
        case "ok": return Theme.green
        case "error", "denied": return Theme.red
        case "pending": return Theme.accent
        default: return Theme.textMuted
        }
    }
}

// MARK: - Approval card

/// A tool call waiting for an answer, with the full command or detail.
struct CodeApprovalCard: View {
    let approval: CodeApproval
    let canDrive: Bool
    let busy: Bool
    /// The Mac takes "Allow for this session" (`remoteModes`).
    var remoteModes: Bool = false
    let answer: (Bool) -> Void
    /// "Allow for this session": approves this call and lets later ones of its kind run.
    var allowForSession: (() -> Void)?

    private var offersSession: Bool {
        remoteModes && canDrive && approval.approvable && approval.allowSession != nil && allowForSession != nil
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) {
                Image(systemName: "hand.raised.fill").foregroundColor(Theme.accent).accessibilityHidden(true)
                Text(title)
                    .font(.headline)
                    .foregroundColor(Theme.textPrimary)
            }
            // Wrapped, never cut: what is approved is all on screen.
            Text(approval.fullText)
                .font(.callout.monospaced())
                .foregroundColor(Theme.textPrimary)
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
                .padding(10)
                .frame(maxWidth: .infinity, alignment: .leading)
            .background(Theme.bgDeep)
            .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
            if approval.command != nil, !approval.detail.isEmpty, approval.detail != approval.command {
                Text(approval.detail).font(.caption).foregroundColor(Theme.textMuted)
            }
            if !approval.approvable {
                Label(approval.message ?? "Approve this on your Mac.", systemImage: "desktopcomputer")
                    .font(.callout)
                    .foregroundColor(Theme.textSecondary)
                if canDrive {
                    Button("Deny", role: .destructive) { answer(false) }
                        .buttonStyle(.bordered)
                        .disabled(busy)
                }
            } else if canDrive {
                HStack(spacing: 10) {
                    Button(role: .destructive) { answer(false) } label: {
                        Text(isCostCheck ? "Stop" : "Deny").frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.bordered)
                    Button { answer(true) } label: {
                        Text(isCostCheck ? "Keep going" : "Approve").frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(Theme.accent)
                }
                .disabled(busy)
                if offersSession, let caption = approval.allowSessionCaption {
                    VStack(alignment: .leading, spacing: 4) {
                        Button { allowForSession?() } label: {
                            Text("Allow for this session").frame(maxWidth: .infinity)
                        }
                        .buttonStyle(.bordered)
                        .tint(Theme.accent)
                        .disabled(busy)
                        .accessibilityHint(caption)
                        Text(caption)
                            .font(.caption)
                            .foregroundColor(Theme.textSecondary)
                            .fixedSize(horizontal: false, vertical: true)
                            .accessibilityHidden(true)
                    }
                }
            } else {
                Text("Approve or deny this on the computer, or turn on 'Code from your phone' there.")
                    .font(.callout)
                    .foregroundColor(Theme.textSecondary)
            }
        }
        .padding(14)
        .background(Theme.bgSurface)
        .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).stroke(Theme.accent.opacity(0.6), lineWidth: 1))
        .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        .accessibilityElement(children: .contain)
    }

    private var isCostCheck: Bool { approval.tool == "cost_check" }

    private var title: String {
        switch approval.tool {
        case "run_shell": return "Run this command?"
        case "write_file", "edit_file", "apply_patch": return "Change this file?"
        case "git_commit": return "Make this commit?"
        // A Mac chat's per-reply cost check: approve is Keep going, deny is Stop (Switch is on the Mac).
        case "cost_check": return "Keep going?"
        default: return "Allow \(approval.tool)?"
        }
    }
}
