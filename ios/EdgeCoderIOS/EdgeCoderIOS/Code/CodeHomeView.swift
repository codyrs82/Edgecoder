import SwiftUI

/// Code mode: a start screen (sessions are in the drawer) -> a session (-> a turn's diff).
struct CodeHomeView: View {
    @ObservedObject var store: CodeStore
    @Binding var path: [CodeRoute]
    @Binding var showNewSession: Bool
    /// False when the iPad sidebar beside it already shows the empty-state sentence.
    var showsExplanation = true

    var body: some View {
        NavigationStack(path: $path) {
            CodeMachineListView(store: store, showsExplanation: showsExplanation, onNew: { showNewSession = true })
                .navigationDestination(for: CodeRoute.self) { route in
                    switch route {
                    case .machine(let agentId):
                        CodeMachineView(store: store, agentId: agentId, path: $path)
                    case .session(let agentId, let sessionId):
                        // A new identity per session: picking another session in the list replaces the
                        // stack's root in place, and SwiftUI would otherwise keep the old one's state.
                        CodeSessionView(store: store, agentId: agentId, sessionId: sessionId)
                            .id(route.viewIdentity)
                    case .diff(let agentId, let sessionId, let turnId):
                        DiffView(api: store.api, agentId: agentId, sessionId: sessionId, turnId: turnId)
                    }
                }
        }
        .sheet(isPresented: $showNewSession) {
            NewCodeSessionSheet(store: store, preferredAgent: currentAgent) { agentId, sessionId in
                path = [.session(agentId: agentId, sessionId: sessionId)]
            }
        }
    }

    /// The computer on screen (the new-session sheet starts on it).
    private var currentAgent: String? {
        for route in path.reversed() {
            switch route {
            case .machine(let a): return a
            case .session(let a, _): return a
            case .diff(let a, _, _): return a
            }
        }
        return nil
    }
}

// MARK: - Machine list

struct CodeMachineListView: View {
    @ObservedObject var store: CodeStore
    var showsExplanation = true
    var onNew: () -> Void = {}

    var body: some View {
        Group {
            if !store.loaded && store.machines.isEmpty {
                ProgressView("Looking for your computers…")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if store.machines.isEmpty {
                emptyState
            } else {
                // Sessions are in the list on the left; this side starts a new one.
                ScrollView {
                    VStack(spacing: 14) {
                        if let error = store.error {
                            CodeErrorBanner(text: error) { Task { await store.refresh() } }
                        }
                        Image(systemName: "chevron.left.forwardslash.chevron.right")
                            .font(.system(size: 34, weight: .regular))
                            .foregroundColor(Theme.textMuted)
                            .accessibilityHidden(true)
                        Text("Pick a session, or start a new one.")
                            .font(.callout)
                            .foregroundColor(Theme.textSecondary)
                            .multilineTextAlignment(.center)
                        Button(action: onNew) {
                            Label("New session", systemImage: "plus")
                                .font(.callout.weight(.semibold))
                                .padding(.horizontal, 18)
                                .padding(.vertical, 10)
                                .background(Capsule().fill(Theme.bgElevated))
                        }
                        .buttonStyle(.plain)
                        .foregroundColor(Theme.textPrimary)
                        .accessibilityIdentifier("codeNewSession")
                    }
                    .padding(.horizontal, 32)
                    .padding(.top, 120)
                    .frame(maxWidth: 520)
                    .frame(maxWidth: .infinity)
                }
            }
        }
        .background(Theme.bgBase)
        .navigationTitle("Code")
        .navigationBarTitleDisplayMode(.inline)
        // The Chat | Code switch above already says where this is.
        .toolbar(.hidden, for: .navigationBar)
        .refreshable { await store.refresh() }
        .task { await store.refresh() }
    }

    private var emptyState: some View {
        ScrollView {
            VStack(spacing: 12) {
                Image(systemName: "laptopcomputer")
                    .font(.system(size: 40))
                    .foregroundColor(Theme.textMuted)
                    .accessibilityHidden(true)
                Text("No computers yet")
                    .font(.headline)
                    .foregroundColor(Theme.textSecondary)
                if showsExplanation {
                    Text(CodeCopy.emptyState)
                        .font(.callout)
                        .foregroundColor(Theme.textMuted)
                        .multilineTextAlignment(.center)
                }
                if let error = store.error {
                    CodeErrorBanner(text: error) { Task { await store.refresh() } }
                }
            }
            .padding(.horizontal, 32)
            .padding(.vertical, 48)
            .frame(maxWidth: 520)
            .frame(maxWidth: .infinity)
        }
    }
}

struct CodeMachineRow: View {
    let machine: CodeMachine

    var body: some View {
        HStack(alignment: .center, spacing: 14) {
            Image(systemName: "laptopcomputer")
                .font(.body.weight(.medium))
                .foregroundColor(machine.canRead ? Theme.accent : Theme.textMuted)
                .frame(width: 44, height: 44)
                .background(Circle().fill(Theme.bgElevated))
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 8) {
                    Text(machine.name)
                        .font(.body.weight(.medium))
                        .foregroundColor(Theme.textPrimary)
                    CodeStatusPill(text: CodeMachineCopy.status(machine), color: color)
                }
                if machine.canRead {
                    Text(summary)
                        .font(.caption)
                        .foregroundColor(Theme.textMuted)
                }
                if let hint = CodeMachineCopy.hint(machine) {
                    Text(hint)
                        .font(.caption)
                        .foregroundColor(Theme.textSecondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
        .padding(.vertical, 4)
        .accessibilityElement(children: .combine)
    }

    private var color: Color {
        switch machine.availability {
        case .ready: return Theme.green
        case .viewOnly: return Theme.yellow
        case .off, .offline: return Theme.textMuted
        }
    }

    private var summary: String {
        let p = machine.projects.count, s = machine.sessions.count
        let waiting = machine.sessions.reduce(0) { $0 + $1.pendingApprovals }
        var parts = ["\(p) project\(p == 1 ? "" : "s")", "\(s) session\(s == 1 ? "" : "s")"]
        if waiting > 0 { parts.append("\(waiting) waiting for you") }
        return parts.joined(separator: " · ")
    }
}

struct CodeStatusPill: View {
    let text: String
    let color: Color

    var body: some View {
        Text(text)
            .font(.caption2.weight(.semibold))
            .foregroundColor(color)
            .padding(.horizontal, 7)
            .padding(.vertical, 2)
            .background(color.opacity(0.14))
            .clipShape(Capsule())
    }
}

struct CodeErrorBanner: View {
    let text: String
    var retry: (() -> Void)?

    var body: some View {
        HStack(alignment: .top, spacing: 8) {
            Image(systemName: "exclamationmark.triangle.fill")
                .foregroundColor(Theme.yellow)
                .accessibilityHidden(true)
            Text(text)
                .font(.callout)
                .foregroundColor(Theme.textPrimary)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
            if let retry {
                Button("Retry", action: retry)
                    .font(.callout.weight(.semibold))
            }
        }
        .padding(12)
        .background(Theme.bgElevated)
        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
    }
}

// MARK: - One computer: its projects and sessions

struct CodeMachineView: View {
    @ObservedObject var store: CodeStore
    let agentId: String
    @Binding var path: [CodeRoute]
    @State private var newSessionProject: CodeProject?

    var body: some View {
        Group {
            if let m = store.machine(agentId) {
                List {
                    if let hint = CodeMachineCopy.hint(m) {
                        CodeErrorBanner(text: hint)
                            .listRowBackground(Color.clear)
                    }
                    if m.projects.isEmpty {
                        Text("No trusted projects on this computer. Open a folder in the EdgeCoder desktop app and trust it.")
                            .font(.callout)
                            .foregroundColor(Theme.textMuted)
                    }
                    ForEach(orderedProjects(m)) { p in
                        Section {
                            let sessions = m.sessions.filter { $0.projectId == p.projectId }.sorted { $0.updatedAtMs > $1.updatedAtMs }
                            ForEach(sessions) { s in
                                NavigationLink(value: CodeRoute.session(agentId: agentId, sessionId: s.sessionId)) {
                                    CodeSessionRow(session: s)
                                }
                            }
                            if m.canDrive {
                                Button {
                                    newSessionProject = p
                                } label: {
                                    Label("New session", systemImage: "plus")
                                        .font(.callout.weight(.medium))
                                }
                            }
                        } header: {
                            CodeProjectHeader(project: p)
                        }
                    }
                }
                .listStyle(.insetGrouped)
                .scrollContentBackground(.hidden)
                .navigationTitle(m.name)
            } else {
                Text("This computer isn't in your list anymore.")
                    .foregroundColor(Theme.textMuted)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .background(Theme.bgBase)
        .navigationBarTitleDisplayMode(.inline)
        .refreshable { await store.refresh() }
        .sheet(item: $newSessionProject) { p in
            NewCodeSessionSheet(store: store, preferredAgent: agentId, preferredProject: p.projectId) { a, s in
                path = [.session(agentId: a, sessionId: s)]
            }
        }
    }

    /// Projects with the newest session first, then the rest by name.
    private func orderedProjects(_ m: CodeMachine) -> [CodeProject] {
        let latest = Dictionary(grouping: m.sessions, by: \.projectId).mapValues { $0.map(\.updatedAtMs).max() ?? 0 }
        return m.projects.sorted { a, b in
            let ta = latest[a.projectId] ?? 0, tb = latest[b.projectId] ?? 0
            return ta != tb ? ta > tb : a.name.localizedCaseInsensitiveCompare(b.name) == .orderedAscending
        }
    }
}

struct CodeProjectHeader: View {
    let project: CodeProject

    var body: some View {
        HStack(spacing: 6) {
            Image(systemName: "folder")
                .accessibilityHidden(true)
            Text(project.name)
                .textCase(nil)
                .font(.subheadline.weight(.semibold))
            if !project.parent.isEmpty {
                Text("in \(project.parent)")
                    .textCase(nil)
                    .font(.caption)
            }
            if let branch = project.branch {
                Label(branch, systemImage: "arrow.triangle.branch")
                    .textCase(nil)
                    .font(.caption)
                    .lineLimit(1)
            }
        }
        .foregroundColor(Theme.textSecondary)
    }
}

struct CodeSessionRow: View {
    let session: CodeSessionSummary

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(session.title)
                .font(.body)
                .foregroundColor(Theme.textPrimary)
                .lineLimit(2)
            HStack(spacing: 6) {
                Circle().fill(color).frame(width: 7, height: 7).accessibilityHidden(true)
                Text(session.statusLine)
                if session.updatedAtMs > 0 {
                    Text("·")
                    Text(session.updatedAt.formatted(.relative(presentation: .named, unitsStyle: .abbreviated)))
                }
                if let mode = session.modeLabel {
                    Text("·")
                    Text(mode).lineLimit(1).accessibilityLabel("Mode: \(mode)")
                }
                if session.startedFrom == "phone" {
                    Image(systemName: "iphone").accessibilityLabel("Started from your phone")
                }
            }
            .font(.caption)
            .foregroundColor(Theme.textMuted)
        }
        .padding(.vertical, 2)
        .accessibilityElement(children: .combine)
    }

    private var color: Color {
        switch session.status {
        case .running: return Theme.green
        case .waiting: return Theme.accent
        case .idle: return Theme.textMuted
        }
    }
}

// MARK: - New session

struct NewCodeSessionSheet: View {
    @ObservedObject var store: CodeStore
    var preferredAgent: String?
    var preferredProject: String?
    var cloudClient = CodeCloudClient()
    let onCreated: (String, String) -> Void

    @Environment(\.dismiss) private var dismiss
    /// The project picked (CodeRouting.ProjectChoice.key); "" for none: the cloud.
    @State private var projectKey = ""
    @State private var mode: CodeMode = .ask
    @State private var title = ""
    @State private var text = ""
    @State private var working = false
    @State private var error: String?
    /// An encrypted cloud session started empty whose sealed first message didn't go: tried again, not started again.
    @State private var emptyStarted: (key: String, started: CodeCloud.Started)?
    /// Created but its first message didn't go through: Start again only resends the message.
    @State private var created: (agentId: String, sessionId: String)?
    // In the cloud: a GitHub repository and branch (CodeCloud.swift).
    @State private var repos: [CodeCloud.Repo]?
    @State private var reposError: String?
    @State private var repo = ""
    @State private var typedRepo = ""
    @State private var branches: [String] = []
    @State private var defaultBranch: String?
    @State private var branch = ""

    /// Nobody picks a computer (owner, 2026-12-01): the project decides (CodeRouting). No project runs
    /// in the cloud; a project runs on a connected desktop app that has it.
    private var cloud: CodeMachine? { store.machines.first(where: \.isCloud) }
    private var projects: [CodeRouting.ProjectChoice] { CodeRouting.projectChoices(store.machines) }
    private var decision: CodeRouting.Decision { CodeRouting.pick(machines: store.machines, projectKey: projectKey, hasCloud: cloud != nil) }
    private var inCloud: Bool { decision == .cloud }
    /// The repository the cloud session starts from: the one typed wins over the list.
    private var chosenRepo: String? { CodeCloud.normalizeRepo(typedRepo) ?? (repo.isEmpty ? nil : repo) }
    private var hasText: Bool { !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    /// A project (or repository) is optional: none starts now in a new scratch folder on the Mac, or
    /// an empty project in the cloud. Only a typed repository that isn't owner/repo holds it back.
    private var canStart: Bool {
        if working || !hasText { return false }
        switch decision {
        case .cloud: return typedRepo.trimmingCharacters(in: .whitespaces).isEmpty || chosenRepo != nil
        case .desktop: return true
        case .none: return false
        }
    }

    var body: some View {
        NavigationStack {
            Form {
                if projects.isEmpty && decision == .none {
                    Section {
                        Text("Sessions can't start here right now. \(CodeMachineCopy.turnOnHint)")
                            .foregroundColor(Theme.textSecondary)
                    }
                } else {
                    if !projects.isEmpty || !inCloud {
                        Section {
                            Picker("Project", selection: $projectKey) {
                                Text(cloud != nil ? "None (in the cloud)" : "None (new folder)").tag("")
                                ForEach(projects) { p in Text(p.label).tag(p.key) }
                            }
                            .accessibilityIdentifier("codeNewProject")
                        } header: {
                            Text("Project (optional)")
                        } footer: {
                            Text(CodeRouting.note(decision))
                        }
                    }
                    if inCloud {
                        cloudSections
                    }
                    Section {
                        Picker("Mode", selection: $mode) {
                            ForEach(CodeMode.basic) { Text($0.label).tag($0) }
                        }
                        .pickerStyle(.segmented)
                    } header: {
                        Text("Mode")
                    } footer: {
                        Text(inCloud ? mode.explanation : mode.explanation + " Auto and Full access can be turned on from the session once it starts, on an up-to-date desktop app.")
                    }
                    Section("First message") {
                        TextField("What should it do?", text: $text, axis: .vertical)
                            .lineLimit(3...8)
                        TextField("Title (optional)", text: $title)
                    }
                    if let error {
                        Section { Text(error).foregroundColor(Theme.red) }
                    }
                }
            }
            .navigationTitle("New session")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    if working {
                        ProgressView()
                    } else {
                        Button("Start") { Task { await start() } }
                            .disabled(!canStart)
                    }
                }
            }
            .onAppear(perform: pickDefaults)
            .onChange(of: inCloud) { _, cloud in
                error = nil
                if cloud { Task { await loadRepos() } }
            }
            .onChange(of: repo) { _, r in
                if !r.isEmpty { Task { await loadBranches(r) } }
            }
            .task { if inCloud { await loadRepos() } }
        }
    }

    @ViewBuilder private var cloudSections: some View {
        Section {
            if let repos {
                if !repos.isEmpty {
                    Picker("Repository", selection: $repo) {
                        Text("None (empty project)").tag("")
                        ForEach(repos) { r in
                            Text(r.isPrivate ? "\(r.fullName) (private)" : r.fullName).tag(r.fullName)
                        }
                    }
                    .pickerStyle(.navigationLink)
                    .accessibilityIdentifier("codeCloudRepo")
                }
                if let reposError {
                    Text(reposError).font(.callout).foregroundColor(Theme.textSecondary)
                }
            } else {
                HStack(spacing: 8) {
                    ProgressView()
                    Text("Loading your repositories…").foregroundColor(Theme.textSecondary)
                }
            }
            TextField("Or type owner/repo", text: $typedRepo)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .onSubmit {
                    if let r = CodeCloud.normalizeRepo(typedRepo) { Task { await loadBranches(r) } }
                }
            if chosenRepo != nil {
                if branches.count > 1 {
                    Picker("Branch", selection: $branch) {
                        ForEach(branches, id: \.self) { b in Text(b == defaultBranch ? "\(b) (default)" : b).tag(b) }
                    }
                } else {
                    TextField(defaultBranch.map { "Branch (\($0))" } ?? "Branch (the default)", text: $branch)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                }
            }
        } header: {
            Text("Repository (optional)")
        } footer: {
            Text(chosenRepo == nil
                ? "Runs in the cloud in an empty project. Choose a repo to push from the session later."
                : "Runs in the cloud on a fresh checkout. Its changes go to an edgecoder/cloud/… branch you can pull.")
        }
    }

    private func pickDefaults() {
        // No project (the cloud), unless the sheet was opened from a project's own New session.
        guard projectKey.isEmpty, preferredAgent != CodeCloud.agentId else { return }
        projectKey = CodeRouting.choiceKey(machines: store.machines, agentId: preferredAgent, projectId: preferredProject) ?? ""
    }

    private func loadRepos() async {
        guard repos == nil else { return }
        do {
            repos = try await cloudClient.repos()
            reposError = nil
        } catch {
            repos = []
            reposError = (error as? CodeCloudError)?.text ?? (error as? CodeError)?.sentence ?? error.localizedDescription
        }
    }

    private func loadBranches(_ r: String) async {
        let fallback = repos?.first { $0.fullName == r }?.defaultBranch
        defaultBranch = fallback
        branches = fallback.map { [$0] } ?? []
        if branch.isEmpty || !branches.contains(branch) { branch = fallback ?? "" }
        guard let answer = try? await cloudClient.branches(r), chosenRepo == r else { return }
        defaultBranch = answer.defaultBranch
        branches = answer.branches
        if branch.isEmpty || !answer.branches.contains(branch) { branch = answer.defaultBranch ?? answer.branches.first ?? "" }
    }

    private func start() async {
        let agentId: String, projectId: String
        switch decision {
        case .cloud: return await startInCloud()
        case .none: return
        case .desktop(let a, let p): (agentId, projectId) = (a, p)
        }
        let message = text.trimmingCharacters(in: .whitespacesAndNewlines)
        working = true
        error = nil
        defer { working = false }
        do {
            let t = title.trimmingCharacters(in: .whitespacesAndNewlines)
            let sessionId: String
            if let created, created.agentId == agentId {
                sessionId = created.sessionId
            } else {
                do {
                    sessionId = try await store.api.create(agentId: agentId, projectId: projectId, title: t.isEmpty ? String(message.prefix(60)) : t, mode: mode)
                } catch let e as CodeError where projectId.isEmpty && CodeHomeCopy.isOldMacRefusal(e) {
                    throw CodeError.refused(code: "update_mac", message: CodeHomeCopy.updateForNoProject)
                }
                created = (agentId, sessionId)
            }
            try await store.api.send(agentId: agentId, sessionId: sessionId, text: message)
            store.refreshInBackground()
            dismiss()
            onCreated(agentId, sessionId)
        } catch {
            self.error = (error as? CodeError)?.sentence ?? error.localizedDescription
        }
    }

    /// The sealed first message of an encrypted cloud session started empty, then its sealed name.
    private func sendSealedFirst(_ started: CodeCloud.Started, _ request: CodeCloud.StartRequest) async throws {
        let first = request.text ?? ""
        try await store.api.sendEncryptedWhileAway(agentId: CodeCloud.agentId, sessionId: started.sessionId, conversationId: started.sessionId, text: first, cloudHistory: [])
        let name = (request.title ?? "").isEmpty ? String(first.split(whereSeparator: \.isNewline).first ?? "").trimmingCharacters(in: .whitespaces) : (request.title ?? "")
        // Best effort: the session opens without it (the portal keeps no plaintext title for it).
        if !name.isEmpty, await ChatE2EClient.shared.codeSealingKey() != nil {
            try? await store.api.rename(agentId: CodeCloud.agentId, sessionId: started.sessionId, title: String(name.prefix(80)), sealFor: started.sessionId)
        }
    }

    private func startInCloud() async {
        guard let request = CodeCloud.startRequest(repo: chosenRepo ?? "", branch: branch, defaultBranch: defaultBranch, text: text, title: title, mode: mode.rawValue) else {
            error = "Use a GitHub repository as owner/repo."
            return
        }
        working = true
        error = nil
        defer { working = false }
        do {
            let started: CodeCloud.Started
            let retryKey = "\(request.repo ?? "")|\(request.branch ?? "")|\(request.mode ?? "")"
            if let pending = emptyStarted, pending.key == retryKey {
                started = pending.started
                try await sendSealedFirst(started, request)
            } else {
                do {
                    started = try await cloudClient.start(request)
                } catch let e as CodeCloudError where e.code == "e2e_first_message" && request.text != nil {
                    // End-to-end encrypted account: start it empty, then send the first message sealed
                    // (its session id is in every envelope's AAD; docs/chat-e2e.md).
                    started = try await cloudClient.start(request.empty)
                    emptyStarted = (retryKey, started)
                    try await sendSealedFirst(started, request)
                }
            }
            emptyStarted = nil
            store.refreshInBackground()
            dismiss()
            onCreated(started.agentId ?? CodeCloud.agentId, started.sessionId)
        } catch {
            self.error = (error as? CodeCloudError)?.text ?? (error as? CodeError)?.sentence ?? error.localizedDescription
        }
    }
}

// MARK: - Choose a repo to push (a cloud session started with none)

struct ChooseCloudRepoSheet: View {
    let sessionId: String
    var cloudClient = CodeCloudClient()
    let onChosen: (CodeCloud.RepoChosen) -> Void

    @Environment(\.dismiss) private var dismiss
    @State private var repos: [CodeCloud.Repo]?
    @State private var reposError: String?
    @State private var picked = ""
    @State private var typed = ""
    @State private var working = false
    @State private var error: String?

    private var chosen: String? { CodeCloud.normalizeRepo(typed) ?? (picked.isEmpty ? nil : picked) }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    if let repos {
                        if !repos.isEmpty {
                            Picker("Repository", selection: $picked) {
                                Text("Choose…").tag("")
                                ForEach(repos) { r in Text(r.isPrivate ? "\(r.fullName) (private)" : r.fullName).tag(r.fullName) }
                            }
                            .pickerStyle(.navigationLink)
                        }
                        if let reposError { Text(reposError).font(.callout).foregroundColor(Theme.textSecondary) }
                    } else {
                        HStack(spacing: 8) {
                            ProgressView()
                            Text("Loading your repositories…").foregroundColor(Theme.textSecondary)
                        }
                    }
                    TextField("Or type owner/repo", text: $typed)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                } footer: {
                    Text("Its commits go to \(CodeCloud.workBranch(sessionId: sessionId)) there, never to your other branches.")
                }
                if let error {
                    Section { Text(error).foregroundColor(Theme.red) }
                }
            }
            .navigationTitle("Choose a repo to push")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    if working {
                        ProgressView()
                    } else {
                        Button("Push") { Task { await choose() } }.disabled(chosen == nil)
                    }
                }
            }
            .task { await load() }
        }
    }

    private func load() async {
        guard repos == nil else { return }
        do {
            repos = try await cloudClient.repos()
        } catch {
            repos = []
            reposError = (error as? CodeCloudError)?.text ?? (error as? CodeError)?.sentence ?? error.localizedDescription
        }
    }

    private func choose() async {
        guard let chosen else { return }
        working = true
        error = nil
        defer { working = false }
        do {
            let r = try await cloudClient.chooseRepo(sessionId: sessionId, repo: chosen)
            dismiss()
            onChosen(r)
        } catch {
            self.error = (error as? CodeCloudError)?.text ?? (error as? CodeError)?.sentence ?? error.localizedDescription
        }
    }
}
