import Combine
import SwiftUI

/// What the drawer or header asks the chat screen to do.
enum ChatCommand: Equatable {
    case select(String)
    case newChat
}

/// The first tab ("Chat"): a Chat | Code switch, a hamburger that opens the side drawer (chats or
/// code sessions), and the screen for the chosen mode.
struct ChatTabView: View {
    @EnvironmentObject private var sessionStore: SessionStore
    @EnvironmentObject private var networkStatus: NetworkStatusStore
    @EnvironmentObject private var shareInbox: ShareInbox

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
    @Environment(\.selectAppTab) private var selectAppTab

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
            SettingsView()
                .environmentObject(sessionStore)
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

            Picker("Mode", selection: $mode) {
                ForEach(WorkspaceMode.allCases) { m in
                    Text(m.label).tag(m)
                }
            }
            .pickerStyle(.segmented)
            .frame(maxWidth: 180)
            .accessibilityIdentifier("modeSwitch")

            Spacer(minLength: 0)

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
                navItems: navItems,
                onNav: navigate,
                onClose: closeAction,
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
                navItems: navItems,
                onNav: navigate,
                onClose: closeAction,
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

    /// The overlay drawer covers the whole screen, so it carries its own close button.
    private var closeAction: (() -> Void)? {
        guard !drawer.isPersistent else { return nil }
        return {
            withAnimation(reduceMotion ? nil : .spring(response: 0.32, dampingFraction: 0.88)) { drawer.close() }
        }
    }

    /// Quick links at the top of the drawer: the other workspace mode, then the other tabs.
    private var navItems: [DrawerNavItem] {
        let other = mode == .chat
            ? DrawerNavItem(id: "mode.code", title: "Code", systemImage: "chevron.left.forwardslash.chevron.right")
            : DrawerNavItem(id: "mode.chat", title: "Chats", systemImage: AppTab.chat.systemImage)
        let tabs = AppTab.allCases.filter { $0 != .chat }.map {
            DrawerNavItem(id: "tab.\($0.rawValue)", title: $0.title, systemImage: $0.systemImage)
        }
        return [other] + tabs
    }

    private func navigate(_ id: String) {
        switch id {
        case "mode.code": mode = .code
        case "mode.chat": mode = .chat
        default:
            guard id.hasPrefix("tab."), let tab = AppTab(rawValue: String(id.dropFirst(4))) else { return }
            selectAppTab(tab)
            drawer.didSelect()
        }
    }

    /// Settings (and who is signed in) at the bottom of the drawer, beside the "New" button.
    private var drawerFooter: some View {
        Button {
            showSettings = true
            drawer.didSelect()
        } label: {
            HStack(spacing: 12) {
                Circle()
                    .fill(Theme.bgElevated)
                    .overlay(Circle().stroke(Theme.borderStrong, lineWidth: 0.5))
                    .overlay(
                        Group {
                            if let initials = Self.initials(sessionStore.user?.email) {
                                Text(initials).font(.footnote.weight(.semibold)).foregroundColor(Theme.textPrimary)
                            } else {
                                Image(systemName: "person").font(.footnote.weight(.semibold)).foregroundColor(Theme.textSecondary)
                            }
                        }
                    )
                    .frame(width: 36, height: 36)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 1) {
                    Text("Settings")
                        .font(.subheadline.weight(.medium))
                        .foregroundColor(Theme.textPrimary)
                    Text(sessionStore.user?.email ?? "Not signed in")
                        .font(.caption)
                        .foregroundColor(Theme.textMuted)
                        .lineLimit(1)
                }
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 4)
            .frame(minHeight: 52)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("drawerSettings")
    }

    /// "CS" from "cody.smith@…", "C" from "cody@…"; nil when signed out.
    static func initials(_ email: String?) -> String? {
        guard let local = email?.split(separator: "@").first, !local.isEmpty else { return nil }
        let parts = local.split(whereSeparator: { ".-_+".contains($0) }).filter { !$0.isEmpty }
        let letters = parts.prefix(2).compactMap(\.first).map { String($0).uppercased() }.joined()
        return letters.isEmpty ? nil : letters
    }
}
