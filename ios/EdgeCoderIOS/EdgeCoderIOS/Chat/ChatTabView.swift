import Combine
import SwiftUI

/// What the drawer or header asks the chat screen to do.
enum ChatCommand: Equatable {
    case select(String)
    case newChat
}

/// The first tab ("Chat"): a hamburger that opens the side drawer (chats or code sessions), a
/// Chat | Code switch, and the screen for the chosen mode. The switch sits at the top of the
/// drawer; the top bar shows it only while the drawer is away (the iPad sidebar hidden, or the
/// iPhone's drawer closed), so it is always one tap away and never on screen twice. The other
/// tabs are in the tab bar (or the side rail), not repeated in the drawer.
struct ChatTabView: View {
    @EnvironmentObject private var sessionStore: SessionStore
    @EnvironmentObject private var networkStatus: NetworkStatusStore
    @EnvironmentObject private var shareInbox: ShareInbox
    @EnvironmentObject private var accountBits: AccountBitsStore
    @EnvironmentObject private var bitsRouter: BitsRouter
    @EnvironmentObject private var conversationStore: ConversationStore
    @Environment(\.selectAppTab) private var selectAppTab

    @AppStorage(WorkspaceMode.storageKey) private var mode: WorkspaceMode = WorkspaceMode.defaultValue
    @StateObject private var drawer = SideDrawerState()
    @StateObject private var chatSource: ChatDrawerSource
    @StateObject private var codeStore: CodeStore
    @StateObject private var codeSource: CodeDrawerSource
    @State private var codePath: [CodeRoute] = []
    @State private var showNewCodeSession = false
    @State private var chatCommand: ChatCommand?
    @State private var activeChatId: String?
    @State private var showSettings = false
    /// The narrow layout opens on the list of chats once per launch.
    @State private var openedListOnLaunch = false
    @AccessibilityFocusState private var menuButtonFocused: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    init(conversationStore: ConversationStore, conversationSync: ConversationSync) {
        _chatSource = StateObject(wrappedValue: DrawerFixture.isEnabled
            ? ChatDrawerSource(conversations: Just(DrawerFixture.conversations).eraseToAnyPublisher())
            : ChatDrawerSource(store: conversationStore, sync: conversationSync))
        let codeStore = CodeStore()
        _codeStore = StateObject(wrappedValue: codeStore)
        _codeSource = StateObject(wrappedValue: CodeDrawerSource(store: codeStore))
    }

    var body: some View {
        SideDrawer(state: drawer, accessibilityName: mode == .chat ? "Chats" : "Code sessions") {
            VStack(spacing: 0) {
                header
                switch mode {
                case .chat:
                    ChatView(command: $chatCommand, activeConversationId: $activeChatId)
                case .code:
                    // The iPad sidebar already says what goes here; don't repeat it.
                    CodeHomeView(
                        store: codeStore,
                        path: $codePath,
                        showNewSession: $showNewCodeSession,
                        showsExplanation: !(drawer.isPersistent && drawer.isShowing)
                    )
                }
            }
            .background(Theme.bgBase)
        } drawer: {
            drawerContent
        }
        .background(Theme.bgBase)
        .animation(reduceMotion ? nil : .easeInOut(duration: 0.25), value: drawer.isOpen)
        .onChange(of: shareInbox.deliveries) { _, _ in
            // Files shared from another app go to a chat: Chat mode, the drawer out of the way.
            openedListOnLaunch = true
            mode = .chat
            if !drawer.isPersistent { drawer.close() }
        }
        .onAppear {
            #if DEBUG
            // Screenshots: -drawerOpen starts with the drawer out, -drawerHidden with the iPad sidebar hidden.
            let args = ProcessInfo.processInfo.arguments
            if args.contains("-drawerOpen") { drawer.open() }
            if args.contains("-drawerHidden") { DispatchQueue.main.async { drawer.close() } }
            // -chatFixture: Chat mode on a sample conversation.
            if ChatFixture.isEnabled { mode = .chat }
            // -drawerFixture: the drawer out over sample chats.
            if DrawerFixture.isEnabled { mode = .chat; drawer.open() }
            // -codeFixture [-codeScreen projects|session|diff]: Code mode on canned data.
            if CodeFixture.isEnabled {
                mode = .code
                let a = CodeFixture.agentId, s = CodeFixture.sessionId
                switch CodeFixture.startScreen {
                case "projects": codePath = [.machine(a)]
                case "session": codePath = [.machine(a), .session(agentId: a, sessionId: s)]
                case "diff": codePath = [.machine(a), .session(agentId: a, sessionId: s), .diff(agentId: a, sessionId: s, turnId: CodeFixture.turnId)]
                default: break
                }
            }
            #endif
        }
        .task {
            // Narrow screens start on the list of chats (the tab icons stay visible); wide ones
            // already show it as a sidebar.
            guard !openedListOnLaunch else { return }
            openedListOnLaunch = true
            // Opened for files shared from another app: straight to that chat.
            if shareInbox.busy || shareInbox.deliveries > 0 { return }
            #if DEBUG
            if ChatFixture.isEnabled || CodeFixture.isEnabled || ProcessInfo.processInfo.arguments.contains("-drawerHidden") { return }
            #endif
            if !drawer.isPersistent { drawer.open() }
        }
        .task(id: drawer.isShowing && sessionStore.isAuthenticated) {
            // While the list shows: the account's bits now and every 30 s (the web's sidebar polls the same).
            guard drawer.isShowing, sessionStore.isAuthenticated else { return }
            while !Task.isCancelled {
                await accountBits.refresh()
                try? await Task.sleep(nanoseconds: 30_000_000_000)
            }
        }
        .onChange(of: activeChatId) { _, id in chatSource.selectedId = id }
        .onChange(of: codePath) { _, path in
            if case .session(let a, let s)? = path.last(where: { if case .session = $0 { return true } else { return false } }) {
                codeSource.selectedId = CodeDrawerSource.rowId(agentId: a, sessionId: s)
            } else {
                codeSource.selectedId = nil
            }
        }
        .onChange(of: drawer.isShowing) { _, showing in
            // Back to the menu button when the overlay closes, so VoiceOver doesn't lose its place.
            if !showing && !drawer.isPersistent && UIAccessibility.isVoiceOverRunning { menuButtonFocused = true }
        }
        .sheet(isPresented: $showSettings) {
            SettingsView(appLists: syncCheckLists)
                .environmentObject(sessionStore)
        }
    }

    /// Settings' Sync check: what the drawer lists now (the bits, the Code sessions and the chats).
    /// A list that hasn't loaded yet loads first, the way the drawer would.
    private var syncCheckLists: @MainActor () async -> SyncCheckLists {
        { [accountBits, codeStore, chatSource, conversationStore] in
            if accountBits.rows.isEmpty { await accountBits.refresh() }
            if !codeStore.loaded { await codeStore.refresh() }
            let chats = SyncCheck.appChats(chatSource.conversations) { conversationStore.record($0) != nil }
            return SyncCheck.appLists(bits: accountBits.rows, machines: codeStore.machines, chats: chats)
        }
    }

    // MARK: - Header

    private var header: some View {
        HStack(spacing: 10) {
            RoundIconButton(
                systemName: drawer.isPersistent ? "sidebar.leading" : "line.3.horizontal",
                label: mode == .chat ? "Chats" : "Code sessions",
                size: 40
            ) {
                withAnimation(reduceMotion ? nil : .spring(response: 0.32, dampingFraction: 0.88)) { drawer.toggle() }
            }
            .accessibilityHint(drawer.isShowing ? "Hides the list" : "Shows the list")
            .accessibilityFocused($menuButtonFocused)
            .accessibilityIdentifier("drawerButton")

            Spacer(minLength: 0)

            if !drawer.isShowing {
                Picker("Mode", selection: $mode) {
                    ForEach(WorkspaceMode.allCases) { m in
                        Text(m.label).tag(m)
                    }
                }
                .pickerStyle(.segmented)
                .frame(maxWidth: 180)
                .accessibilityIdentifier("modeSwitch")

                Spacer(minLength: 0)
            }

            HStack(spacing: 8) {
                NetworkBadge(network: networkStatus.network, compact: true)
                RoundIconButton(
                    systemName: "square.and.pencil",
                    label: mode == .chat ? "New chat" : "New code session",
                    size: 40
                ) {
                    if mode == .chat { chatCommand = .newChat } else { showNewCodeSession = true }
                }
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 4)
        .background(Theme.bgBase)
    }

    // MARK: - Drawer

    @ViewBuilder
    private var drawerContent: some View {
        switch mode {
        case .chat:
            ConversationSidebar(
                source: chatSource,
                mode: $mode,
                showsNewButton: !drawer.isPersistent,
                onClose: closeAction,
                accessory: bitsSection(for: .chat),
                onSelect: { id in
                    chatCommand = .select(id)
                    drawer.didSelect()
                },
                onNew: {
                    chatCommand = .newChat
                    drawer.didSelect()
                },
                footer: { drawerFooter }
            )
        case .code:
            ConversationSidebar(
                source: codeSource,
                mode: $mode,
                showsNewButton: !drawer.isPersistent,
                onClose: closeAction,
                accessory: bitsSection(for: .code),
                onSelect: { id in
                    if let r = CodeDrawerSource.parse(id) {
                        codePath = [.session(agentId: r.agentId, sessionId: r.sessionId)]
                    }
                    drawer.didSelect()
                },
                onNew: {
                    showNewCodeSession = true
                    drawer.didSelect()
                },
                footer: { drawerFooter }
            )
        }
    }

    /// Bits (with +) in the Chat drawer, as in the web's and the Mac's sidebar; they open on the Bits
    /// tab. Never on the Code drawer (WorkspaceMode.showsBits).
    private func bitsSection(for drawerMode: WorkspaceMode) -> AnyView? {
        guard drawerMode.showsBits, sessionStore.isAuthenticated else { return nil }
        return AnyView(DrawerBitsSection(
            store: accountBits,
            onOpen: { row in
                if let agent = row.agentId { bitsRouter.open = .init(agentId: agent, botId: row.botId, title: row.name) }
                else if let d = row.reported { bitsRouter.openReported = d }
                drawer.didSelect()
                selectAppTab(.bots)
            },
            onNew: {
                bitsRouter.openNew = true
                drawer.didSelect()
                selectAppTab(.bots)
            }
        ))
    }

    /// The overlay drawer covers the whole screen, so it carries its own close button.
    private var closeAction: (() -> Void)? {
        guard !drawer.isPersistent else { return nil }
        return {
            withAnimation(reduceMotion ? nil : .spring(response: 0.32, dampingFraction: 0.88)) { drawer.close() }
        }
    }

    /// The account's initials at the bottom of the drawer (beside the "New" button on a phone).
    /// No visible "Settings" or email: tapping the initials opens Settings, whose first card shows
    /// who is signed in. VoiceOver still hears "Settings".
    private var drawerFooter: some View {
        HStack(spacing: 0) {
            Button {
                showSettings = true
                drawer.didSelect()
            } label: {
                AccountInitialsAvatar(email: sessionStore.user?.email, size: 40)
                    .frame(minWidth: 44, minHeight: 52)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Settings")
            .accessibilityHint(sessionStore.user.map { "Signed in as \($0.email)" } ?? "Not signed in")
            .accessibilityIdentifier("drawerSettings")
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 4)
    }

    /// "CS" from "cody.smith@…", "C" from "cody@…"; nil when signed out.
    static func initials(_ email: String?) -> String? {
        guard let local = email?.split(separator: "@").first, !local.isEmpty else { return nil }
        let parts = local.split(whereSeparator: { ".-_+".contains($0) }).filter { !$0.isEmpty }
        let letters = parts.prefix(2).compactMap(\.first).map { String($0).uppercased() }.joined()
        return letters.isEmpty ? nil : letters
    }
}

/// The signed-in account's initials in a circle (a person icon when signed out).
struct AccountInitialsAvatar: View {
    let email: String?
    var size: CGFloat = 36

    var body: some View {
        Circle()
            .fill(Theme.bgElevated)
            .overlay(Circle().stroke(Theme.borderStrong, lineWidth: 0.5))
            .overlay(
                Group {
                    if let initials = ChatTabView.initials(email) {
                        Text(initials)
                            .font(.system(size: size * 0.36, weight: .semibold))
                            .foregroundColor(Theme.textPrimary)
                    } else {
                        Image(systemName: "person")
                            .font(.system(size: size * 0.36, weight: .semibold))
                            .foregroundColor(Theme.textSecondary)
                    }
                }
            )
            .frame(width: size, height: size)
            .accessibilityHidden(true)
    }
}
