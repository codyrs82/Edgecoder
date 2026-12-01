import SwiftUI

struct RootTabView: View {
    @EnvironmentObject private var sessionStore: SessionStore
    @EnvironmentObject private var swarmRuntime: SwarmRuntimeController
    @EnvironmentObject private var conversationStore: ConversationStore
    @EnvironmentObject private var conversationSync: ConversationSync
    @EnvironmentObject private var chatRouter: ChatRouter
    @EnvironmentObject private var purchasePolicy: PurchasePolicy
    @EnvironmentObject private var networkStatus: NetworkStatusStore
    @EnvironmentObject private var shareInbox: ShareInbox
    @State private var selectedTab: AppTab = .chat
    /// The account's bits for the drawer (the Bits tab loads its own fuller list).
    @StateObject private var accountBits = AccountBitsStore()
    @StateObject private var bitsRouter = BitsRouter()
    @Environment(\.scenePhase) private var scenePhase
    @State private var showLoginSheet = false

    @Environment(\.verticalSizeClass) private var verticalSizeClass
    /// The window's safe-area insets, to tell whether the system chrome sits in a side column.
    @State private var windowInsets = EdgeInsets()

    private var sideColumn: CGFloat? {
        TabRailLayout.sideColumn(insets: windowInsets, verticalSizeClass: verticalSizeClass)
    }

    var body: some View {
        let rail = sideColumn
        TabView(selection: $selectedTab) {
            ChatTabView(conversationStore: conversationStore, conversationSync: conversationSync)
                .tabItemFor(.chat, hidingBar: rail != nil)

            BotsView()
                .tabItemFor(.bots, hidingBar: rail != nil)

            NavigationStack {
                WalletView()
            }
                .tabItemFor(.wallet, hidingBar: rail != nil)

            MachinesView()
                .tabItemFor(.machines, hidingBar: rail != nil)

            NetworkView()
                .tabItemFor(.network, hidingBar: rail != nil)
        }
        .environment(\.selectAppTab) { tab in selectedTab = tab }
        .environmentObject(accountBits)
        .environmentObject(bitsRouter)
        .background(
            GeometryReader { g in
                Color.clear
                    .onAppear { windowInsets = g.safeAreaInsets }
                    .onChange(of: g.safeAreaInsets) { _, insets in windowInsets = insets }
            }
            .ignoresSafeArea(.keyboard)
        )
        // Our rail sits in the side column the system leaves for its chrome, below the clock.
        .overlay {
            if let rail {
                Color.clear
                    .overlay(alignment: windowInsets.trailing >= windowInsets.leading ? .bottomTrailing : .bottomLeading) {
                        AppTabRail(selection: $selectedTab, width: rail)
                            .padding(.bottom, windowInsets.bottom + 12)
                    }
                    .ignoresSafeArea()
            }
        }
        .tint(Theme.accent)
        .task {
            // Debug screenshots: open on the Network tab with its sample data, no sign-in.
            if NetworkFixture.isEnabled {
                selectedTab = .network
                return
            }
            #if DEBUG
            // Screenshots of the Chat tab without signing in: launch with -skipSignIn.
            if BitsFixture.isEnabled { selectedTab = .bots; return }
            if ProcessInfo.processInfo.arguments.contains("-skipSignIn") || CodeFixture.isEnabled || ChatFixture.isEnabled || DrawerFixture.isEnabled { return }
            #endif
            await purchasePolicy.refreshStorefront()
            if swarmRuntime.isLocalCoordinator {
                await swarmRuntime.autoStartIfReady()
            } else {
                if !sessionStore.isAuthenticated {
                    await sessionStore.refreshSession()
                }
                if !sessionStore.isAuthenticated {
                    showLoginSheet = true
                } else {
                    await networkStatus.refresh()
                    await swarmRuntime.ensureEnrollment()
                    await swarmRuntime.autoStartIfReady()
                }
            }
        }
        .task(id: sessionStore.user?.userId) {
            // Files shared from other apps wait on the portal for the signed-in account.
            shareInbox.setSignedIn(sessionStore.user != nil)
            // Chat sync follows who is signed in: started for the account, stopped signed out.
            if let userId = sessionStore.user?.userId {
                await conversationSync.start(userId: userId)
                await accountBits.refresh()
            } else {
                conversationSync.stop()
                accountBits.clear()
                // Unlocked end-to-end chat keys are forgotten (the device key stays in the keychain).
                ChatE2EClient.shared.unload()
            }
        }
        .onChange(of: scenePhase) { _, phase in
            // Back in the foreground: chats and bits made or changed on the web or a Mac meanwhile
            // (the drawer and the Bits tab also refresh on open and on pull to refresh).
            guard phase == .active, sessionStore.user != nil else { return }
            Task {
                await conversationSync.pullAll()
                await accountBits.refresh()
            }
        }
        .onChange(of: shareInbox.deliveries) { _, _ in
            // Files shared from another app open in the Chat tab.
            selectedTab = .chat
        }
        .onReceive(NotificationCenter.default.publisher(for: .edgeCoderBalanceChanged)) { _ in
            Task { await networkStatus.refresh() }
        }
        .onChange(of: sessionStore.isAuthenticated) { _, isAuthenticated in
            if !isAuthenticated { networkStatus.clear() }
            if isAuthenticated {
                showLoginSheet = false
                Task {
                    await networkStatus.refresh()
                    await swarmRuntime.ensureEnrollment()
                    await swarmRuntime.autoStartIfReady()
                }
            }
        }
        .onChange(of: swarmRuntime.selectedCoordinatorURL) { _, _ in
            if swarmRuntime.isLocalCoordinator {
                Task {
                    await swarmRuntime.autoStartIfReady()
                }
            }
        }
        .sheet(isPresented: $showLoginSheet) {
            LoginSheet()
                .environmentObject(sessionStore)
        }
    }
}

private extension View {
    /// Tags a tab and labels it in the system tab bar; hides that bar when our side rail replaces it.
    func tabItemFor(_ tab: AppTab, hidingBar: Bool) -> some View {
        self
            .toolbar(hidingBar ? .hidden : .automatic, for: .tabBar)
            .tag(tab)
            .tabItem { Label(tab.title, systemImage: tab.systemImage) }
    }
}

// MARK: - Login Sheet (replaces Auth tab)

private struct LoginSheet: View {
    @EnvironmentObject private var sessionStore: SessionStore
    @StateObject private var viewModel = AuthViewModel()
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Text("Sign in to chat on your machines and the EdgeCoder network, and to see your bits and wallet.")
                        .font(.subheadline)
                        .foregroundColor(Theme.textSecondary)
                }

                Section("Passkey") {
                    Button {
                        Task {
                            await viewModel.loginWithPasskey(sessionStore: sessionStore)
                            if sessionStore.isAuthenticated { dismiss() }
                        }
                    } label: {
                        Label("Sign in with Passkey", systemImage: "faceid")
                    }
                    .disabled(viewModel.isLoading)
                    if viewModel.isLoading {
                        ProgressView()
                    }
                }

                // Shown right under the buttons so a failed sign-in is never silent.
                if !viewModel.statusMessage.isEmpty {
                    Section {
                        Text(viewModel.statusMessage)
                            .font(.footnote)
                            .foregroundColor(Theme.textPrimary)
                            .accessibilityIdentifier("signInStatus")
                    }
                }

                Section("Credentials") {
                    TextField("Email", text: $viewModel.email)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .keyboardType(.emailAddress)
                    SecureField("Password", text: $viewModel.password)

                    Button("Log In") {
                        Task {
                            await viewModel.login(sessionStore: sessionStore)
                            if sessionStore.isAuthenticated { dismiss() }
                        }
                    }
                    .disabled(viewModel.email.isEmpty || viewModel.password.isEmpty || viewModel.isLoading)

                }

                // No account creation in the iOS app until the portal has in-app account deletion
                // (App Store Review Guideline 5.1.1(v)); see docs/ios-app-store-release.md.
                Section {
                    Text("New to EdgeCoder? Create your account on edgecoder.io, then sign in here.")
                        .font(.footnote)
                        .foregroundColor(Theme.textSecondary)
                }

            }
            .navigationTitle("Sign In")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Skip") { dismiss() }
                }
            }
        }
    }
}
