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

                // Account creation is allowed now that Settings > Delete account... exists
                // (App Store Review Guideline 5.1.1(v)); see docs/ios-app-store-release.md.
                Section {
                    NavigationLink {
                        CreateAccountView(onDone: { dismiss() }, onSignIn: { email, note in
                            viewModel.email = email
                            viewModel.password = ""
                            viewModel.statusMessage = note
                        })
                        .environmentObject(sessionStore)
                    } label: {
                        Label("Create account", systemImage: "person.badge.plus")
                    }
                    .accessibilityIdentifier("createAccountLink")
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

// MARK: - Create account

/// Email and password sign-up (Signup.swift). The portal signs the new account in, so the session is
/// picked up only after the success line was seen: picking it up closes this sheet. If it can't be
/// picked up, this goes back to the sign-in form with the email filled in, so the sheet never closes
/// signed out.
private struct CreateAccountView: View {
    @EnvironmentObject private var sessionStore: SessionStore
    @Environment(\.dismiss) private var back
    let onDone: () -> Void
    /// Back to the sign-in form with this email and a line to show there.
    let onSignIn: (_ email: String, _ note: String) -> Void

    @State private var email = ""
    @State private var password = ""
    @State private var acceptedTerms = false
    @State private var isLoading = false
    @State private var message = ""
    @State private var created = false
    @State private var handedOff = false

    var body: some View {
        Form {
            if created {
                Section {
                    Label(Signup.successMessage, systemImage: "envelope.badge")
                        .accessibilityIdentifier("signupSuccess")
                    Button("Continue") {
                        Task { await finish() }
                    }
                    .disabled(isLoading)
                }
            } else {
                Section {
                    TextField("Email", text: $email)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .keyboardType(.emailAddress)
                        .textContentType(.username)
                    SecureField("Password (8+ characters)", text: $password)
                        .textContentType(.newPassword)
                }

                Section {
                    HStack(alignment: .firstTextBaseline, spacing: 10) {
                        Button {
                            acceptedTerms.toggle()
                        } label: {
                            Image(systemName: acceptedTerms ? "checkmark.square.fill" : "square")
                                .font(.title3)
                        }
                        .buttonStyle(.borderless)
                        .accessibilityLabel("I agree to the Terms, Privacy Policy and Acceptable Use Policy")
                        .accessibilityValue(acceptedTerms ? "Checked" : "Not checked")
                        .accessibilityIdentifier("signupAcceptTerms")
                        Text("I agree to the [Terms](https://edgecoder.io/terms), [Privacy Policy](https://edgecoder.io/privacy) and [Acceptable Use Policy](https://edgecoder.io/acceptable-use)")
                            .font(.footnote)
                    }
                }

                if !message.isEmpty {
                    Section {
                        Text(message)
                            .font(.footnote)
                            .foregroundColor(Theme.red)
                            .accessibilityIdentifier("signupStatus")
                        if message == Signup.alreadyRegisteredMessage {
                            Button("Sign in instead") {
                                handedOff = true
                                onSignIn(email.trimmingCharacters(in: .whitespacesAndNewlines), "")
                                back()
                            }
                        }
                    }
                }

                Section {
                    Button {
                        Task { await submit() }
                    } label: {
                        if isLoading { ProgressView() } else { Text("Create account") }
                    }
                    .disabled(email.isEmpty || password.isEmpty || !acceptedTerms || isLoading)
                }
            }
        }
        .navigationTitle("Create account")
        .navigationBarTitleDisplayMode(.inline)
        .onDisappear {
            // Swiped away after signing up: still pick up the new session.
            if created && !handedOff { Task { await sessionStore.refreshSession() } }
        }
    }

    private func submit() async {
        isLoading = true
        message = ""
        let outcome = await Signup.submit(email: email, password: password, acceptedTerms: acceptedTerms, api: .shared)
        isLoading = false
        switch outcome {
        case .created:
            password = ""
            created = true
        case .alreadySignedIn:
            await finish()
        case .failed(let text):
            message = text
        }
    }

    private func finish() async {
        isLoading = true
        await sessionStore.refreshSession()
        isLoading = false
        handedOff = true
        if sessionStore.isAuthenticated {
            onDone()
        } else {
            onSignIn(email.trimmingCharacters(in: .whitespacesAndNewlines), Signup.signInAfterCreateMessage)
            back()
        }
    }
}
