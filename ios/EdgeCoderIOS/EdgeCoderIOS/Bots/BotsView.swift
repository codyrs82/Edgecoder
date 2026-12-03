import SwiftUI

/// Bots in the cloud and on your desktop machines (the web's Bots page): see each bot, message it,
/// pause or resume it, answer its approvals when the machine allows control from the web, and
/// create new ones (in the cloud, no machine needed, or on one of your machines).
struct BotsView: View {
    @EnvironmentObject private var sessionStore: SessionStore
    @State private var machines: [BotMachine] = []
    @State private var bots: [BotSummary] = []
    /// Every bit on the account in one list, newest first (AccountBits.rows): cloud, relayed and
    /// reported alike, never grouped by or labelled with a machine.
    @State private var rows: [AccountBitRow] = []
    /// A bit only its desktop app reports, opened read-only.
    @State private var openReported: DesktopBit?
    @EnvironmentObject private var bitsRouter: BitsRouter
    /// A bit opened from the drawer's Bits list.
    @State private var routed: BitsRouter.Route?
    @State private var loading = false
    @State private var error = ""
    @State private var loaded = false
    @State private var pending: [PendingBot] = []
    @State private var cloudTarget: BotTarget?
    @State private var machineTargets: [BotTarget] = []
    @State private var cloudGitHub = true
    @State private var showNew = false
    /// Debug screenshots (`-bitsFixture -bitScreen detail`): open the first sample bit.
    @State private var fixtureDetail = false

    private var portal: URL { APIClient.shared.config.portalBaseURL }
    /// Signed in (or the Debug screenshot fixture, which needs no account).
    private var signedIn: Bool { sessionStore.isAuthenticated || BitsFixture.isEnabled }

    var body: some View {
        NavigationStack {
            List {
                if !signedIn {
                    Text("Sign in to see your bits.").foregroundColor(Theme.textSecondary)
                } else if !error.isEmpty {
                    Text(error).foregroundColor(Theme.red)
                } else if loaded && rows.isEmpty {
                    VStack(alignment: .leading, spacing: 6) {
                        Text("No bits yet").font(.headline).foregroundColor(Theme.textPrimary)
                        Text("Tap + to create one.").font(.footnote).foregroundColor(Theme.textSecondary)
                        Link("How bits work", destination: DocsLink.bits).font(.footnote)
                    }
                    .listRowSeparator(.hidden)
                    .listRowBackground(Color.clear)
                }
                if !pending.isEmpty {
                    Section("New bits") {
                        ForEach(pending) { p in
                            VStack(alignment: .leading, spacing: 2) {
                                Text(p.name).font(.subheadline.weight(.medium)).foregroundColor(Theme.textPrimary)
                                Text(BotsFormat.pendingState(p)).font(.caption).foregroundColor(p.state == "failed" ? Theme.red : Theme.textSecondary)
                            }
                        }
                    }
                }
                Section {
                    ForEach(rows) { row in
                        if let d = row.reported {
                            Button { openReported = d } label: { ReportedBitRow(bit: d) }
                                .buttonStyle(.plain)
                                .botRowStyle()
                        } else if let agent = row.agentId, let b = bots.first(where: { $0.botId == row.botId }) {
                            NavigationLink {
                                BotDetailView(agentId: agent, botId: b.botId, title: b.name) { Task { await load() } }
                            } label: {
                                BotRow(bot: b)
                            }
                            .botRowStyle()
                        }
                    }
                }
            }
            .listStyle(.plain)
            .scrollContentBackground(.hidden)
            .background(Theme.bgBase)
            .overlay { if loading && !loaded { ProgressView() } }
            .navigationTitle("Bits")
            .toolbar {
                if signedIn {
                    ToolbarItem(placement: .primaryAction) {
                        Button { showNew = true } label: { Image(systemName: "plus") }
                            .accessibilityLabel("New bit")
                    }
                }
            }
            .sheet(item: $openReported) { d in ReportedBitSheet(bit: d) }
            .sheet(isPresented: $showNew) {
                NewBotSheet(cloudTarget: cloudTarget, machineTargets: machineTargets, cloudGitHub: cloudGitHub) { Task { await load() } }
            }
            .refreshable { await load() }
            .task(id: sessionStore.isAuthenticated) { await load() }
            .navigationDestination(item: $routed) { r in
                BotDetailView(agentId: r.agentId, botId: r.botId, title: r.title) { Task { await load() } }
            }
            .onAppear { takeRoute() }
            .onChange(of: bitsRouter.openNew) { _, _ in takeRoute() }
            .onChange(of: bitsRouter.open) { _, _ in takeRoute() }
            .onChange(of: bitsRouter.openReported) { _, _ in takeRoute() }
            .navigationDestination(isPresented: $fixtureDetail) {
                BotDetailView(agentId: BotTarget.cloudId, botId: "b-brief", title: "Daily Briefing")
            }
            .onAppear {
                if BitsFixture.opensDetail { fixtureDetail = true }
                if BitsFixture.opensNew { showNew = true }
            }
        }
    }

    /// The drawer asked for the New bit form or one bit.
    private func takeRoute() {
        if bitsRouter.openNew {
            bitsRouter.openNew = false
            if signedIn { showNew = true }
        }
        if let r = bitsRouter.open {
            bitsRouter.open = nil
            routed = r
        }
        if let d = bitsRouter.openReported {
            bitsRouter.openReported = nil
            openReported = d
        }
    }

    private func load() async {
        if BitsFixture.isEnabled, let r = BitsFixture.list {
            machines = r.machines; bots = r.bots; pending = r.pending ?? []
            rows = AccountBits.rows(r)
            cloudTarget = r.cloudTarget; machineTargets = r.machineTargets; cloudGitHub = r.cloudGitHub
            loaded = true
            return
        }
        guard sessionStore.isAuthenticated else { machines = []; bots = []; rows = []; pending = []; cloudTarget = nil; machineTargets = []; return }
        loading = true
        defer { loading = false; loaded = true }
        do {
            let r: BotsListResponse = try await APIClient.shared.request(baseURL: portal, path: "/portal/api/bots")
            machines = r.machines
            bots = r.bots
            rows = AccountBits.rows(r)
            pending = r.pending ?? []
            cloudTarget = r.cloudTarget
            machineTargets = r.machineTargets
            cloudGitHub = r.cloudGitHub
            error = ""
        } catch {
            self.error = "Couldn't load your bits: \(error.localizedDescription)"
        }
    }
}

/// A bit's avatar, the same as the web's and the Mac's (BotAvatar.svelte): its Bits character, or a
/// classic shape (robot, orb, hex, block) in its colour with a face. Never a letter.
struct BitAvatar: View {
    let name: String
    let shape: String?
    let color: String?
    /// Its status, for the classic face (asleep when paused, a flat mouth while working).
    var status: String? = nil

    var body: some View {
        switch BitAvatarKind.of(shape: shape, name: name) {
        case .character(let imageName):
            Image(imageName).resizable().scaledToFit()
                .padding(6)
                .background(Circle().fill((Color(hex: color) ?? Theme.accent).opacity(0.18)))
        case .classic(let form):
            ClassicBitAvatar(form: form, color: color, mood: BitAvatarKind.mood(status: status))
                .aspectRatio(1, contentMode: .fit)
        }
    }
}

/// A classic avatar drawn on BotAvatar.svelte's 48×48 grid: the body in the bit's colour, a soft
/// visor and the face.
private struct ClassicBitAvatar: View {
    let form: ClassicBitShape
    let color: String?
    let mood: BitAvatarKind.Mood

    private static let dark = Color(red: 0x1d / 255, green: 0x1d / 255, blue: 0x1f / 255)

    var body: some View {
        Canvas { ctx, size in
            let side = min(size.width, size.height)
            ctx.translateBy(x: (size.width - side) / 2, y: (size.height - side) / 2)
            ctx.scaleBy(x: side / 48, y: side / 48)
            let body = Color(hex: color) ?? Theme.accent
            let ink: Color = BitAvatarKind.darkInk(on: color) ? Self.dark : .white
            func rr(_ x: CGFloat, _ y: CGFloat, _ w: CGFloat, _ h: CGFloat, _ r: CGFloat) -> Path {
                Path(roundedRect: CGRect(x: x, y: y, width: w, height: h), cornerRadius: r)
            }
            func circle(_ cx: CGFloat, _ cy: CGFloat, _ r: CGFloat) -> Path {
                Path(ellipseIn: CGRect(x: cx - r, y: cy - r, width: r * 2, height: r * 2))
            }
            func ellipse(_ cx: CGFloat, _ cy: CGFloat, _ rx: CGFloat, _ ry: CGFloat) -> Path {
                Path(ellipseIn: CGRect(x: cx - rx, y: cy - ry, width: rx * 2, height: ry * 2))
            }
            let round = StrokeStyle(lineWidth: 2, lineCap: .round, lineJoin: .round)

            switch form {
            case .robot:
                var antenna = Path(); antenna.move(to: CGPoint(x: 24, y: 12)); antenna.addLine(to: CGPoint(x: 24, y: 6))
                ctx.stroke(antenna, with: .color(body), style: StrokeStyle(lineWidth: 2.4, lineCap: .round))
                ctx.fill(circle(24, 5, 3), with: .color(body))
                ctx.fill(rr(7, 12, 34, 30, 10), with: .color(body))
                ctx.fill(rr(4, 22, 4, 9, 2), with: .color(body.opacity(0.75)))
                ctx.fill(rr(40, 22, 4, 9, 2), with: .color(body.opacity(0.75)))
            case .orb:
                ctx.fill(circle(11, 13, 4.5), with: .color(body.opacity(0.8)))
                ctx.fill(circle(37, 13, 4.5), with: .color(body.opacity(0.8)))
                ctx.fill(circle(24, 26, 18), with: .color(body))
                ctx.fill(circle(17, 15, 2.4), with: .color(.white.opacity(0.35)))
            case .hex:
                var hex = Path()
                hex.addLines([CGPoint(x: 24, y: 6), CGPoint(x: 40, y: 15), CGPoint(x: 40, y: 35),
                              CGPoint(x: 24, y: 44), CGPoint(x: 8, y: 35), CGPoint(x: 8, y: 15)])
                hex.closeSubpath()
                ctx.fill(hex, with: .color(body))
                ctx.stroke(hex, with: .color(body), style: StrokeStyle(lineWidth: 5, lineJoin: .round))
                ctx.fill(circle(24, 10.5, 2), with: .color(.white.opacity(0.4)))
            case .block:
                ctx.fill(rr(6, 8, 36, 35, 14), with: .color(body))
                ctx.fill(rr(17, 10.5, 14, 3, 1.5), with: .color(.white.opacity(0.3)))
            }
            // The face: a soft visor so the eyes read on any colour.
            ctx.fill(rr(12, 19, 24, 13, 6.5), with: .color(Self.dark.opacity(0.22)))

            switch mood {
            case .asleep:
                for x in [15.5, 26.5] as [CGFloat] {
                    var lid = Path(); lid.move(to: CGPoint(x: x, y: 25.5))
                    lid.addQuadCurve(to: CGPoint(x: x + 6, y: 25.5), control: CGPoint(x: x + 3, y: 28.1))
                    ctx.stroke(lid, with: .color(.white), style: round)
                }
                var mouth = Path(); mouth.move(to: CGPoint(x: 21, y: 37)); mouth.addLine(to: CGPoint(x: 27, y: 37))
                ctx.stroke(mouth, with: .color(ink), style: round)
            default:
                ctx.fill(ellipse(18.5, 25.5, 3.2, 3.4), with: .color(.white))
                ctx.fill(ellipse(29.5, 25.5, 3.2, 3.4), with: .color(.white))
                ctx.fill(circle(19, 26, 1.5), with: .color(Self.dark))
                ctx.fill(circle(30, 26, 1.5), with: .color(Self.dark))
                var mouth = Path()
                switch mood {
                case .working:
                    mouth.move(to: CGPoint(x: 20.5, y: 36.5)); mouth.addLine(to: CGPoint(x: 27.5, y: 36.5))
                case .failed:
                    mouth.move(to: CGPoint(x: 19.5, y: 38.5))
                    mouth.addQuadCurve(to: CGPoint(x: 28.5, y: 38.5), control: CGPoint(x: 24, y: 35.1))
                default:
                    mouth.move(to: CGPoint(x: 19.5, y: 35.5))
                    mouth.addQuadCurve(to: CGPoint(x: 28.5, y: 35.5), control: CGPoint(x: 24, y: 39.1))
                }
                ctx.stroke(mouth, with: .color(ink), style: round)
            }
        }
        .accessibilityHidden(true)
    }
}

/// One bit in the list, like a messaging inbox: avatar, "name · role", the latest run's summary, its time.
private struct BotRow: View {
    let bot: BotSummary

    private var lastAt: Date? {
        (bot.lastRun?.endedAtMs ?? bot.lastRun?.startedAtMs).map { Date(timeIntervalSince1970: $0 / 1000) }
    }

    /// Paused, running and waiting show first; otherwise the last run's summary.
    private var preview: String {
        // Away from its computer: the portal's words ("Running in the cloud", "Waiting for its desktop app: …"; never "offline", never a machine's name).
        if let r = bot.runner, r.isAway { return r.text }
        let status = BotsFormat.status(bot)
        let summary = BotsFormat.cleanLine(bot.lastRun?.summary)
        if bot.isPaused || bot.isRunning || (bot.pending?.isEmpty == false) || summary == nil {
            return summary.map { "\(status) \u{00B7} \($0)" } ?? status
        }
        return summary ?? status
    }

    var body: some View {
        InboxRow(
            title: bot.name,
            detail: bot.role.flatMap { $0.isEmpty ? nil : $0 },
            preview: preview,
            previewColor: bot.isPaused ? Theme.yellow : Theme.textSecondary,
            time: lastAt.map { InboxRow<EmptyView>.timeLabel($0) },
            badge: bot.pending.flatMap { $0.isEmpty ? nil : "\($0.count) to approve" }
        ) {
            BitAvatar(name: bot.name, shape: bot.avatarShape, color: bot.color, status: bot.status)
                .overlay(alignment: .bottomTrailing) {
                    if bot.isRunning {
                        Circle().fill(Theme.green).frame(width: 13, height: 13)
                            .overlay(Circle().stroke(Theme.bgBase, lineWidth: 2))
                    }
                }
        }
    }
}

/// A bit its Mac's desktop app reported (no relay lists it): the same row, its Mac's own line. Read-only.
private struct ReportedBitRow: View {
    let bit: DesktopBit

    var body: some View {
        InboxRow(
            title: bit.name,
            detail: bit.role.isEmpty ? nil : bit.role,
            preview: bit.line,
            previewColor: bit.needsAttention ? Theme.yellow : Theme.textSecondary,
            time: bit.atMs.map { InboxRow<EmptyView>.timeLabel(Date(timeIntervalSince1970: $0 / 1000)) }
        ) {
            BitAvatar(name: bit.name, shape: bit.avatarShape, color: bit.color, status: bit.status)
                .overlay(alignment: .bottomTrailing) {
                    if bit.status == "running" {
                        Circle().fill(Theme.green).frame(width: 13, height: 13)
                            .overlay(Circle().stroke(Theme.bgBase, lineWidth: 2))
                    }
                }
        }
        .accessibilityHint("Opens this bit")
    }
}

/// A bit only its desktop app reports, opened in the app (never the browser): what its desktop
/// last said. Messages reach it once its desktop app is connected (the relay then lists it).
private struct ReportedBitSheet: View {
    let bit: DesktopBit
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            List {
                HStack(spacing: 12) {
                    BitAvatar(name: bit.name, shape: bit.avatarShape, color: bit.color, status: bit.status)
                        .frame(width: 52, height: 52)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(bit.name).font(.headline).foregroundColor(Theme.textPrimary)
                        if !bit.role.isEmpty { Text(bit.role).font(.subheadline).foregroundColor(Theme.textSecondary) }
                    }
                }
                .listRowBackground(Color.clear)
                VStack(alignment: .leading, spacing: 4) {
                    Text(bit.line).foregroundColor(bit.needsAttention ? Theme.yellow : Theme.textPrimary)
                    if let at = bit.atMs {
                        Text(InboxRow<EmptyView>.timeLabel(Date(timeIntervalSince1970: at / 1000)))
                            .font(.caption).foregroundColor(Theme.textMuted)
                    }
                }
                .listRowBackground(Color.clear)
                Text("Messages reach it when its desktop app is connected.")
                    .font(.footnote).foregroundColor(Theme.textSecondary)
                    .listRowBackground(Color.clear)
            }
            .listStyle(.plain)
            .scrollContentBackground(.hidden)
            .background(Theme.bgBase)
            .navigationTitle(bit.name)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
            }
        }
    }
}

private extension View {
    /// Inbox rows: no separators or cards, just the rows on the background.
    func botRowStyle() -> some View {
        listRowSeparator(.hidden)
            .listRowBackground(Color.clear)
            .listRowInsets(EdgeInsets(top: 2, leading: 16, bottom: 2, trailing: 16))
    }

    func botSectionHeader() -> some View {
        font(.footnote.weight(.semibold))
            .foregroundColor(Theme.textMuted)
            .textCase(nil)
    }
}

struct BotDetailView: View {
    /// "cloud" for a cloud bot, else the machine's agent id.
    let agentId: String
    let botId: String
    let title: String
    /// The list reloads (after a delete).
    var onChanged: () -> Void = {}

    @Environment(\.dismiss) private var dismiss
    @State private var bot: BotSummary?
    @State private var machine: BotMachine?
    @State private var runner: BotRunner?
    @State private var draft = ""
    @State private var sending = false
    @State private var waitingReply = false
    @State private var note: (ok: Bool, text: String)?
    @State private var loadError = ""
    /// Bit settings (status, controls, GitHub, Delete): the title pill opens it.
    @State private var showSettings = false
    @FocusState private var draftFocused: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    /// Whether a reply that arrives scrolls into view (see ReplyFollow).
    @State private var follow = ReplyFollow()
    @State private var scrollState = TranscriptScrollState()
    private static let bottomId = "bit-transcript-bottom"

    private func scrollTo(_ proxy: ScrollViewProxy, _ id: String, anchor: UnitPoint) {
        if reduceMotion {
            proxy.scrollTo(id, anchor: anchor)
        } else {
            withAnimation(.easeOut(duration: 0.2)) { proxy.scrollTo(id, anchor: anchor) }
        }
    }

    private var portal: URL { APIClient.shared.config.portalBaseURL }
    /// Cloud bots: /portal/api/bots/cloud/:botId (the same shape as a machine's bots).
    private var basePath: String { "/portal/api/bots/\(agentId)/\(botId)" }
    private var isCloud: Bool { agentId == BotTarget.cloudId }
    private var canControl: Bool { isCloud ? (machine?.canControl ?? true) : machine?.canControl == true }
    /// Its Mac is away and it continues in the cloud (now or after the grace period): messages go there.
    private var cloudMessages: Bool { !isCloud && machine?.online == false && runner?.canMessage == true }

    /// Under the name in the title pill: its role; while its computer is away, the portal's runner
    /// line (never "offline", never a machine's name). Cloud is the default, so it says nothing.
    private var titleSubtitle: String? {
        if !isCloud, let r = runner ?? bot?.runner, r.isAway { return r.text }
        return bot?.role.flatMap { $0.isEmpty ? nil : $0 }
    }

    /// The working row's text while a run goes (or a reply is awaited).
    private var workingText: String? {
        guard let bot else { return nil }
        if bot.isRunning { return bot.activity.flatMap { $0.isEmpty ? nil : $0 } ?? "Working…" }
        if waitingReply { return "Waiting for a reply…" }
        return nil
    }

    // A bit's screen is its chat: the conversation, the approvals it waits on, a working row while it
    // runs, and the composer. Status, controls and settings are in Bit settings (tap the title).
    var body: some View {
      ScrollViewReader { proxy in
        List {
            if !loadError.isEmpty { Text(loadError).foregroundColor(Theme.red).listRowBackground(Color.clear) }
            if let bot {
                let tail = bot.tail ?? []
                if tail.isEmpty {
                    VStack(spacing: 8) {
                        BitAvatar(name: bot.name, shape: bot.avatarShape, color: bot.color, status: bot.status)
                            .frame(width: 56, height: 56)
                            .accessibilityHidden(true)
                        Text("No messages yet").font(.headline).foregroundColor(Theme.textPrimary)
                        Text(canControl || cloudMessages ? "Ask \(bot.name) anything, or tap its name for its settings." : "Tap its name for its settings.")
                            .font(.footnote).foregroundColor(Theme.textSecondary)
                            .multilineTextAlignment(.center)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 40)
                    .listRowSeparator(.hidden)
                    .listRowBackground(Color.clear)
                }
                ForEach(Array(tail.enumerated()), id: \.element.id) { index, m in
                    BitMessageRow(message: m, botName: bot.name, ranNote: RanNote.forBitReply(agentId: agentId, messageId: m.id), sourcesOpen: m.role != "user" && WebSourcesDisplay.asksForSources(tail[..<index].last(where: { $0.role == "user" })?.content))
                        .listRowSeparator(.hidden)
                        .listRowBackground(Color.clear)
                        .listRowInsets(EdgeInsets(top: 4, leading: 16, bottom: 4, trailing: 16))
                }
                if let pending = bot.pending, !pending.isEmpty {
                    ForEach(pending) { call in
                        pendingCard(call)
                            .listRowSeparator(.hidden)
                            .listRowBackground(Color.clear)
                            .listRowInsets(EdgeInsets(top: 4, leading: 16, bottom: 4, trailing: 16))
                    }
                }
                if let workingText {
                    HStack(spacing: 6) {
                        ProgressView().controlSize(.small)
                        Text(workingText).font(.caption).foregroundColor(Theme.textSecondary).lineLimit(2)
                    }
                    .accessibilityElement(children: .combine)
                    .listRowSeparator(.hidden)
                    .listRowBackground(Color.clear)
                    .listRowInsets(EdgeInsets(top: 4, leading: 16, bottom: 4, trailing: 16))
                }
                Color.clear.frame(height: 1)
                    .id(Self.bottomId)
                    .listRowSeparator(.hidden)
                    .listRowBackground(Color.clear)
                    .accessibilityHidden(true)
            } else if loadError.isEmpty {
                ProgressView().frame(maxWidth: .infinity).listRowBackground(Color.clear)
            }
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .background(Theme.bgBase)
        .scrollDismissesKeyboard(.interactively)
        // A tap on the conversation puts the keyboard away (its buttons still work).
        .simultaneousGesture(TapGesture().onEnded { draftFocused = false })
        .transcriptScrollTracking($scrollState, follow: $follow)
        .onChange(of: bot?.tail?.last?.id) { old, _ in
            guard let last = bot?.tail?.last else { return }
            if old == nil {
                // First load: start at the end (once the list has laid out).
                DispatchQueue.main.async { proxy.scrollTo(Self.bottomId, anchor: .bottom) }
            } else if last.role == "user" {
                // Your message: scroll once so it and the reply that follows are in view.
                follow.replyStarted()
                scrollTo(proxy, Self.bottomId, anchor: .bottom)
            } else if follow.replyEnded() {
                // The reply arrives whole: show its start, not its end.
                scrollTo(proxy, last.id, anchor: .top)
            }
        }
        .onChange(of: workingText != nil) { _, working in
            // The working row appears at the end: keep it in view when you're following along.
            if working && scrollState.atBottom { scrollTo(proxy, Self.bottomId, anchor: .bottom) }
        }
        .overlay(alignment: .bottomTrailing) {
            if !scrollState.atBottom && bot?.tail?.isEmpty == false {
                JumpToLatestButton {
                    follow.jumpedToLatest(replyArriving: false)
                    scrollTo(proxy, Self.bottomId, anchor: .bottom)
                }
                .padding(.trailing, 16)
                .padding(.bottom, 8)
            }
        }
        .animation(reduceMotion ? nil : .easeInOut(duration: 0.2), value: scrollState.atBottom)
      }
        .navigationTitle(title)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .principal) {
                Button { showSettings = true } label: {
                    FloatingTitlePill(title: bot?.name ?? title, subtitle: titleSubtitle) {
                        if let bot {
                            BitAvatar(name: bot.name, shape: bot.avatarShape, color: bot.color, status: bot.status)
                                .frame(width: 26, height: 26)
                                .accessibilityHidden(true)
                        }
                    }
                }
                .buttonStyle(.plain)
                .accessibilityLabel("\(bot?.name ?? title), \(titleSubtitle ?? "")")
                .accessibilityHint("Bit settings")
                .accessibilityIdentifier("bitSettingsButton")
            }
        }
        .toolbarBackground(Theme.bgBase, for: .navigationBar)
        .toolbarBackground(.visible, for: .navigationBar)
        .sheet(isPresented: $showSettings) {
            if let bot {
                BitSettingsSheet(
                    bot: bot, machine: machine, runner: runner ?? bot.runner, isCloud: isCloud, canControl: canControl, busy: sending,
                    note: note,
                    onCommand: { action in await command(action) },
                    onSaveGitHub: { update in await saveGitHub(update) },
                    onDelete: {
                        if await command("delete", reload: false) {
                            showSettings = false
                            onChanged()
                            dismiss()
                        }
                    }
                )
            }
        }
        .safeAreaInset(edge: .bottom) {
            if canControl || cloudMessages {
                VStack(alignment: .leading, spacing: 4) {
                    if let note, !showSettings, !(note.ok && note.text == "Sent.") {
                        Text(note.text).font(.caption).foregroundColor(note.ok ? Theme.green : Theme.red)
                            .padding(.horizontal, 12)
                    }
                    ComposerPill(
                        text: $draft,
                        placeholder: cloudMessages ? "Ask \(bot?.name ?? title) (in the cloud)" : "Ask \(bot?.name ?? title)",
                        focused: $draftFocused,
                        canSend: !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !sending,
                        onSend: {
                            // The box empties at once (the reply is followed for a while after);
                            // the text comes back only if the message didn't go through.
                            guard let text = ComposerSend.take(&draft) else { return }
                            Task {
                                if !(await command("message", args: ["content": text])) { ComposerSend.restore(&draft, sent: text) }
                            }
                        }
                    )
                }
                .padding(.horizontal, 12).padding(.top, 10).padding(.bottom, 8)
                .background(ComposerBackdrop())
            } else if bot != nil {
                Text(machine?.online == false ? "\(runner?.text ?? "Waiting for its desktop app")." : "View only: message this bit in the desktop app.")
                    .font(.footnote).foregroundColor(Theme.textSecondary)
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 10)
                    .background(ComposerBackdrop())
            }
        }
        .refreshable { await load() }
        .task {
            await load()
            if BitsFixture.opensSettings { showSettings = true }
        }
    }

    /// One call the bit waits on, in the conversation like a chat's approval.
    @ViewBuilder
    private func pendingCard(_ call: BotPendingCall) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(call.tool == "use_frontier" ? "\(bot?.name ?? title) asks to use your frontier key" : "\(bot?.name ?? title) asks to run \(call.tool)")
                .font(.caption.weight(.semibold)).foregroundColor(Theme.textPrimary)
            Text(call.detail).font(.system(.caption, design: .monospaced)).foregroundColor(Theme.textSecondary)
            if canControl && call.tool == "use_frontier" {
                // The bot asks to use your own frontier key: this run, every run today, or no.
                HStack {
                    Button("This run") { Task { await command("approve_frontier", args: ["callId": call.callId, "scope": "run"]) } }
                        .buttonStyle(.borderedProminent).tint(Theme.accent)
                    Button("Today") { Task { await command("approve_frontier", args: ["callId": call.callId, "scope": "day"]) } }
                        .buttonStyle(.bordered)
                    Button("Decline", role: .destructive) { Task { await command("decline_frontier", args: ["callId": call.callId]) } }
                        .buttonStyle(.bordered)
                }
                .disabled(sending)
            } else if canControl {
                HStack {
                    Button("Approve") { Task { await command("approve", args: call.approveArgs(approved: true)) } }
                        .buttonStyle(.borderedProminent).tint(Theme.accent)
                    Button("Deny", role: .destructive) { Task { await command("approve", args: call.approveArgs(approved: false)) } }
                        .buttonStyle(.bordered)
                }
                .disabled(sending)
                if let caption = call.allowRunCaption {
                    Button("Allow for this run") { Task { await command("approve", args: call.approveArgs(approved: true, forRun: true)) } }
                        .buttonStyle(.bordered).tint(Theme.accent)
                        .disabled(sending)
                        .accessibilityHint(caption)
                    Text(caption).font(.caption).foregroundColor(Theme.textSecondary)
                        .accessibilityHidden(true)
                }
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: 12).fill(Theme.bgSurface))
        .overlay(RoundedRectangle(cornerRadius: 12).stroke(Theme.borderStrong, lineWidth: 0.5))
    }

    /// A cloud bit's repository and triggers (Bit settings). nil: saved; else the line to show.
    private func saveGitHub(_ update: BitGitHubUpdate) async -> String? {
        sending = true
        defer { sending = false }
        do {
            let r = try await APIClient.shared.requestRaw(baseURL: portal, path: "\(basePath)/commands", method: "POST", body: update)
            let res = try? JSONDecoder().decode(BotCommandResponse.self, from: r.data)
            guard r.status == 200, res?.accepted == true else { return BotsFormat.commandError(res?.error, message: res?.message) }
        } catch {
            return "Couldn't save: \(error.localizedDescription)"
        }
        await load()
        return nil
    }

    private func load() async {
        if BitsFixture.isEnabled, let r = BitsFixture.detail {
            bot = r.bot
            machine = r.machine
            return
        }
        do {
            let r: BotDetailResponse = try await APIClient.shared.request(baseURL: portal, path: basePath)
            // Only what changed: a reload every 2 s while following a reply would otherwise redraw
            // the whole conversation each time.
            if bot != r.bot { bot = r.bot }
            if machine != r.machine { machine = r.machine }
            if runner != r.runner { runner = r.runner }
            if !loadError.isEmpty { loadError = "" }
        } catch {
            loadError = BotsFormat.commandError((error as? APIClientError).flatMap { if case .serverError(let s) = $0 { return s } else { return nil } }, message: error.localizedDescription)
        }
    }

    /// Sends one bot command, then reloads the bot while the command runs (a message: until the
    /// bot's reply shows up, or about 40 seconds).
    @discardableResult
    private func command(_ action: String, args: [String: Any] = [:], reload: Bool = true) async -> Bool {
        sending = true
        note = nil
        struct Body: Encodable {
            let action: String
            let args: [String: JSONValue]
        }
        let body = Body(action: action, args: args.compactMapValues(JSONValue.init))
        let lastBefore = bot?.tail?.last?.id
        let commandId: String?
        var inlineResult: BotCommandState.Result?
        do {
            let r = try await APIClient.shared.requestRaw(baseURL: portal, path: "\(basePath)/commands", method: "POST", body: body)
            let res = try? JSONDecoder().decode(BotCommandResponse.self, from: r.data)
            guard r.status == 200, res?.accepted == true else {
                sending = false
                note = (false, BotsFormat.commandError(res?.error, message: res?.message))
                return false
            }
            commandId = res?.commandId
            inlineResult = res?.result
        } catch {
            sending = false
            note = (false, "The command didn't go through: \(error.localizedDescription)")
            return false
        }
        sending = false
        note = (true, action == "message" ? "Sent." : "Done.")
        guard reload else { return true }
        if isCloud {
            await followCloud(action, commandId: commandId, inline: inlineResult)
            return true
        }
        if action == "message" { waitingReply = true }
        defer { waitingReply = false }
        // A message to the cloud for an away Mac is answered inline; only the reply is waited for.
        var finished = commandId == nil || inlineResult != nil
        for i in 0..<20 {
            try? await Task.sleep(nanoseconds: 2_000_000_000)
            if Task.isCancelled { break }
            await load()
            if !finished, let commandId,
               let st: BotCommandState = try? await APIClient.shared.request(baseURL: portal, path: "/portal/api/bots/\(agentId)/commands/\(commandId)") {
                if st.isFinished {
                    finished = true
                    if st.failed {
                        note = (false, BotsFormat.commandError(st.result?.error, message: st.result?.message))
                        break
                    }
                }
            }
            if action == "message" {
                if let last = bot?.tail?.last, last.id != lastBefore, last.role != "user" { break }
            } else if finished || i >= 2 {
                break
            }
        }
        return true
    }
}

extension BotDetailView {
    /// A cloud command answers inline, so only a message is followed: its id is the message id, and
    /// GET …/cloud/commands/:id (any portal machine) gives its run's status until the run ends.
    fileprivate func followCloud(_ action: String, commandId: String?, inline: BotCommandState.Result?) async {
        if let r = inline, ["refused", "failed", "error"].contains(r.status ?? "") {
            note = (false, BotsFormat.commandError(r.error, message: r.message))
        }
        guard action == "message", let commandId else {
            await load()
            return
        }
        waitingReply = true
        defer { waitingReply = false }
        // Up to about 3 minutes: a run can take a while; the detail reloads as it goes.
        for i in 0..<60 {
            try? await Task.sleep(nanoseconds: (i < 10 ? 2 : 4) * 1_000_000_000)
            if Task.isCancelled { return }
            let st: BotCommandState? = try? await APIClient.shared.request(baseURL: portal, path: "/portal/api/bots/cloud/commands/\(commandId)")
            await load()
            if st?.runFinished == true || (st != nil && st?.run == nil) { return }
        }
    }
}

/// A JSON scalar for command args.
enum JSONValue: Encodable {
    case string(String), bool(Bool), number(Double)
    init?(_ any: Any) {
        if let b = any as? Bool { self = .bool(b) }
        else if let s = any as? String { self = .string(s) }
        else if let n = any as? Double { self = .number(n) }
        else if let n = any as? Int { self = .number(Double(n)) }
        else { return nil }
    }
    func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        switch self {
        case .string(let s): try c.encode(s)
        case .bool(let b): try c.encode(b)
        case .number(let n): try c.encode(n)
        }
    }
}

extension Color {
    /// "#RRGGBB" (a bot's color); nil when malformed.
    init?(hex: String?) {
        guard let hex, hex.hasPrefix("#"), hex.count == 7, let v = UInt32(hex.dropFirst(), radix: 16) else { return nil }
        self.init(red: Double((v >> 16) & 0xff) / 255, green: Double((v >> 8) & 0xff) / 255, blue: Double(v & 0xff) / 255)
    }
}

/// Bit settings (tap the title pill on a bit's chat): its status and controls, what it runs on and
/// with, its GitHub repository and triggers (editable for a cloud bit), and Delete.
private struct BitSettingsSheet: View {
    let bot: BotSummary
    let machine: BotMachine?
    let runner: BotRunner?
    let isCloud: Bool
    let canControl: Bool
    let busy: Bool
    let note: (ok: Bool, text: String)?
    let onCommand: (String) async -> Bool
    let onSaveGitHub: (BitGitHubUpdate) async -> String?
    let onDelete: () async -> Void

    @Environment(\.dismiss) private var dismiss
    @State private var confirmDelete = false
    // A cloud bit's GitHub, edited here and saved with Save.
    @State private var repo = ""
    @State private var onPr = false
    @State private var onCi = false
    @State private var onIssue = false
    @State private var issueLabel = "bot"
    @State private var loaded = false
    @State private var savingGitHub = false
    @State private var gitHubError = ""

    private var savedRepo: String { bot.cloud?.github?.repo ?? bot.repository ?? "" }
    private var savedSwitches: (pr: Bool, ci: Bool, issue: Bool, label: String) { BitGitHub.switches(bot.cloud?.github?.triggers ?? bot.triggers ?? []) }
    private var gitHubChanged: Bool {
        let s = savedSwitches
        return repo != savedRepo || onPr != s.pr || onCi != s.ci || onIssue != s.issue || (onIssue && issueLabel.trimmingCharacters(in: .whitespaces) != s.label)
    }

    private var statusText: String {
        if !isCloud, let r = runner, r.isAway { return r.text }
        return BotsFormat.status(bot)
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    LabeledContent("Status", value: statusText)
                    if !isCloud, let r = runner, r.isAway, BotsFormat.status(bot) != "Idle" {
                        LabeledContent("Bit", value: BotsFormat.status(bot))
                    }
                    if canControl {
                        Button(bot.isPaused ? "Resume" : "Pause") { Task { await onCommand(bot.isPaused ? "resume" : "pause") } }
                            .disabled(busy)
                        if bot.isRunning {
                            Button("Stop", role: .destructive) { Task { await onCommand("stop") } }
                                .disabled(busy)
                        } else {
                            Button("Check now") { Task { _ = await onCommand("check_now"); dismiss() } }
                                .disabled(busy || bot.isPaused)
                        }
                    } else {
                        Text(machine?.online == false ? "\(runner?.text ?? "Waiting for its desktop app")." : "View only: control this bit in the desktop app.")
                            .font(.footnote).foregroundColor(Theme.textSecondary)
                    }
                } footer: {
                    if let note, !(note.ok && note.text == "Sent.") {
                        Text(note.text).foregroundColor(note.ok ? Theme.green : Theme.red)
                    }
                }

                Section("Runs") {
                    // Where it runs is an attribute, not an identity: a small neutral note only while
                    // a desktop app is connected (cloud is the default; no machine names here).
                    if !isCloud, machine?.online == true { LabeledContent("Connected", value: "Desktop") }
                    if let folder = bot.folderName, !folder.isEmpty { LabeledContent("Folder", value: folder) }
                    if let c = bot.cloud {
                        LabeledContent("Model", value: c.modelLabel)
                        if let web = c.web { LabeledContent("Search the web", value: web ? "On" : "Off") }
                    }
                    LabeledContent("Schedule", value: (bot.schedule?.isEmpty == false ? bot.schedule! : "Messages and triggers only"))
                    if let runs = bot.runsToday { LabeledContent("Runs today", value: "\(runs)\(bot.maxRunsPerDay.map { " of \($0)" } ?? "")") }
                    if let spent = bot.spentTodayCSats {
                        LabeledContent("Spent today", value: ChatFailures.formatCSats(spent) + (bot.budgetCSatsPerDay.map { " of \(ChatFailures.formatCSats($0)) cSats" } ?? " cSats"))
                    }
                    if let summary = BotsFormat.cleanLine(bot.lastRun?.summary) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Last run").font(.caption).foregroundColor(Theme.textMuted)
                            Text(summary).font(.footnote).foregroundColor(Theme.textPrimary)
                        }
                    }
                }

                if (bot.role?.isEmpty == false) || (bot.instructions?.isEmpty == false) {
                    Section("Instructions") {
                        if let role = bot.role, !role.isEmpty { LabeledContent("Role", value: role) }
                        if let i = bot.instructions, !i.isEmpty { Text(i).font(.footnote).foregroundColor(Theme.textPrimary) }
                    }
                }

                if isCloud && canControl {
                    Section {
                        GitHubRepoRow(repo: $repo)
                        BitTriggerSwitches(onPr: $onPr, onCi: $onCi, onIssue: $onIssue, issueLabel: $issueLabel, enabled: BotSchedule.normalizeRepo(repo) != nil)
                        if gitHubChanged {
                            Button(savingGitHub ? "Saving…" : "Save GitHub") { Task { await saveGitHub() } }
                                .disabled(savingGitHub || busy)
                        }
                    } header: {
                        Text("GitHub")
                    } footer: {
                        VStack(alignment: .leading, spacing: 4) {
                            if !gitHubError.isEmpty { Text(gitHubError).foregroundColor(Theme.red) }
                            Text(cloudGitHubFooter)
                        }
                    }
                } else if !savedRepo.isEmpty || !(bot.triggers ?? []).isEmpty {
                    Section {
                        if !savedRepo.isEmpty { LabeledContent("Repository", value: savedRepo) }
                        ForEach(bot.triggers ?? []) { t in LabeledContent(t.text, value: t.enabled ? "On" : "Off") }
                    } header: {
                        Text("GitHub")
                    } footer: {
                        Text(isCloud ? "" : "Change its repository and triggers in the desktop app.")
                    }
                }

                if isCloud && canControl {
                    Section {
                        Button("Delete bit", role: .destructive) { confirmDelete = true }
                            .disabled(busy)
                    }
                }
            }
            .navigationTitle("Bit settings")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
            }
            .confirmationDialog("Delete \(bot.name)?", isPresented: $confirmDelete, titleVisibility: .visible) {
                Button("Delete bit", role: .destructive) { Task { await onDelete() } }
                Button("Cancel", role: .cancel) {}
            } message: {
                Text("The bit and its messages are removed. This can't be undone.")
            }
            .onAppear {
                guard !loaded else { return }
                loaded = true
                repo = savedRepo
                let s = savedSwitches
                onPr = s.pr; onCi = s.ci; onIssue = s.issue; issueLabel = s.label
            }
        }
    }

    private var cloudGitHubFooter: String {
        let g = bot.cloud?.github
        if g?.available == false { return "GitHub isn't set up for cloud bits yet." }
        if g?.hasToken == true { return "This bit keeps the GitHub token it was given." }
        if g?.connected == false && !savedRepo.isEmpty { return "Connect GitHub so this bit can use its repository." }
        return "Uses your GitHub connection."
    }

    private func saveGitHub() async {
        savingGitHub = true
        gitHubError = ""
        defer { savingGitHub = false }
        let update: BitGitHubUpdate
        if repo.trimmingCharacters(in: .whitespaces).isEmpty {
            update = BitGitHubUpdate(github: nil)
        } else if let r = BotSchedule.normalizeRepo(repo) {
            update = BitGitHubUpdate(github: .init(repo: r, triggers: BitGitHub.triggers(pr: onPr, ci: onCi, issue: onIssue, label: issueLabel)))
        } else {
            gitHubError = "Pick a repository, or type it as owner/name."
            return
        }
        if let error = await onSaveGitHub(update) { gitHubError = error }
    }
}

/// The trigger switches; off (and greyed) until a repository is chosen.
private struct BitTriggerSwitches: View {
    @Binding var onPr: Bool
    @Binding var onCi: Bool
    @Binding var onIssue: Bool
    @Binding var issueLabel: String
    let enabled: Bool

    var body: some View {
        Group {
            Toggle("Pull request opened", isOn: $onPr)
            Toggle("CI failed", isOn: $onCi)
            Toggle("Issue labeled", isOn: $onIssue)
            if onIssue {
                TextField("Label (default: bot)", text: $issueLabel)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .keyboardType(.asciiCapable)
                    // Not a sign-in field: no password or username suggestions.
                    .textContentType(.none)
            }
        }
        .disabled(!enabled)
    }
}

/// "Repository: owner/name >": opens the picker. Empty means no repository.
private struct GitHubRepoRow: View {
    @Binding var repo: String

    var body: some View {
        NavigationLink {
            GitHubRepoPicker(selection: $repo)
        } label: {
            LabeledContent("Repository") {
                Text(repo.isEmpty ? "None" : repo)
                    .font(repo.isEmpty ? .body : .system(.callout, design: .monospaced))
                    .foregroundColor(repo.isEmpty ? Theme.textSecondary : Theme.textPrimary)
                    .lineLimit(1)
                    .truncationMode(.middle)
            }
        }
        .accessibilityIdentifier("bitRepoRow")
    }
}

/// The repositories the account's GitHub connection can read, newest push first, searchable; "Use
/// owner/repo" for one it can't list; and Connect GitHub (on the web) when it isn't connected.
private struct GitHubRepoPicker: View {
    @Binding var selection: String
    var client = CodeCloudClient()

    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    @State private var repos: [CodeCloud.Repo]?
    @State private var problem: CodeCloudError?
    @State private var query = ""

    private var shown: [CodeCloud.Repo] { BitGitHub.filter(repos ?? [], query: query) }
    private var typed: String? { BitGitHub.typedChoice(query, in: repos ?? []) }

    var body: some View {
        List {
            if let typed {
                Button { pick(typed) } label: { Label("Use \(typed)", systemImage: "plus") }
            }
            if repos == nil {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text("Loading your repositories…").foregroundColor(Theme.textSecondary)
                }
            }
            if let problem {
                Section {
                    if problem.needsGitHub {
                        Text("GitHub isn't connected. Connect it on the web (Settings > Profile > Connect GitHub), then come back. You can still type owner/name above.")
                            .font(.footnote).foregroundColor(Theme.textSecondary)
                        Button("Connect GitHub") { openURL(BitGitHub.connectURL(portal: APIClient.shared.config.portalBaseURL)) }
                    } else {
                        Text("\(problem.text) You can type owner/name above.").font(.footnote).foregroundColor(Theme.textSecondary)
                    }
                }
            }
            if !selection.isEmpty {
                Button("No repository", role: .destructive) { pick("") }
            }
            ForEach(shown) { r in
                Button { pick(r.fullName) } label: {
                    HStack {
                        Text(r.fullName).font(.system(.callout, design: .monospaced)).foregroundColor(Theme.textPrimary).lineLimit(1)
                        if r.isPrivate { Text("Private").font(.caption2).foregroundColor(Theme.textMuted) }
                        Spacer()
                        if r.fullName == selection { Image(systemName: "checkmark").foregroundColor(Theme.accent) }
                    }
                }
            }
            if let repos, !repos.isEmpty, shown.isEmpty, typed == nil {
                Text("No repository matches.").foregroundColor(Theme.textSecondary)
            }
        }
        .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: "Search, or type owner/name")
        .textInputAutocapitalization(.never)
        .autocorrectionDisabled()
        .navigationTitle("Repository")
        .navigationBarTitleDisplayMode(.inline)
        .task { await load() }
    }

    private func pick(_ r: String) {
        selection = r
        dismiss()
    }

    private func load() async {
        guard repos == nil else { return }
        do {
            repos = try await client.repos()
            problem = nil
        } catch let e as CodeCloudError {
            repos = []
            problem = e
        } catch {
            repos = []
            problem = CodeCloudError(code: nil, text: (error as? CodeError)?.sentence ?? "Couldn't list your repositories.")
        }
    }
}

/// Create a bot from the phone. Nobody picks a computer (owner, 2026-12-01): a new bit is an account
/// item made in the cloud at once (src/portal/run-routing.ts). Only where the portal has no cloud bits
/// does it wait on the portal until a connected desktop app takes it (#414; the portal picks the most
/// recently active one), and its folder is picked there.
private struct NewBotSheet: View {
    let cloudTarget: BotTarget?
    let machineTargets: [BotTarget]
    /// GitHub is set up for cloud bots on this portal (`cloud.github` on the list).
    var cloudGitHub: Bool = true
    let onCreated: () -> Void

    private enum ScheduleKind: Hashable { case none, everyHours, daily }

    @Environment(\.dismiss) private var dismiss
    @State private var name = ""
    @State private var role = ""
    @State private var instructions = ""
    @State private var model: BotModelChoice = .auto
    @State private var modelChoices: [BotModelChoice] = [.auto]
    @State private var web = true
    @State private var scheduleKind: ScheduleKind = .none
    @State private var everyHours = 4
    @State private var dailyTime = Calendar.current.date(bySettingHour: 9, minute: 0, second: 0, of: Date()) ?? Date()
    /// owner/name, picked from the account's GitHub connection (or typed in the picker); "" for none.
    @State private var repo = ""
    @State private var onPrOpened = false
    @State private var onCiFailed = false
    @State private var onIssueLabeled = false
    /// The portal's default label.
    @State private var issueLabel = "bot"
    /// One per sheet: a retry of "Create" sends the same one, so the bot is made once.
    @State private var requestId = UUID().uuidString
    @State private var saving = false
    @State private var error = ""

    private var hasTargets: Bool { cloudTarget != nil || !machineTargets.isEmpty }
    /// No computer to pick: the cloud when the portal has it, else nil (the portal picks a connected desktop).
    private var target: String? { BitRouting.newBitTarget(hasCloud: cloudTarget != nil) }
    private var isCloud: Bool { target == BotTarget.cloudId }
    private var repoTrimmed: String { repo.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var normalizedRepo: String? { BotSchedule.normalizeRepo(repo) }
    private var labelTrimmed: String { issueLabel.trimmingCharacters(in: .whitespacesAndNewlines) }
    /// GitHub can't be used: a cloud bot on a portal without GitHub for cloud bits.
    private var gitHubUnavailable: Bool { isCloud && !cloudGitHub }

    private var schedule: BotScheduleChoice {
        switch scheduleKind {
        case .none: return .none
        case .everyHours: return .everyHours(everyHours)
        case .daily:
            let c = Calendar.current.dateComponents([.hour, .minute], from: dailyTime)
            return .daily(hour: c.hour ?? 9, minute: c.minute ?? 0)
        }
    }

    private var github: NewBotRequest.GitHub? {
        guard !gitHubUnavailable, let repo = normalizedRepo else { return nil }
        return .init(repo: repo, triggers: BitGitHub.triggers(pr: onPrOpened, ci: onCiFailed, issue: onIssueLabeled, label: labelTrimmed))
    }

    private var invalidReason: String? {
        if name.trimmingCharacters(in: .whitespaces).isEmpty { return "" }
        if !hasTargets { return "" }
        if case .everyHours(let h) = schedule, h * 60 < BotSchedule.minEveryMinutes { return "A schedule runs at most every 15 minutes." }
        if gitHubUnavailable { return nil }
        if !repoTrimmed.isEmpty && normalizedRepo == nil { return "Pick a repository, or type it as owner/name." }
        return nil
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("Name", text: $name)
                    TextField("Role (optional)", text: $role)
                }
                Section("Instructions") {
                    TextField("What should this bit do?", text: $instructions, axis: .vertical).lineLimit(4...10)
                }
                if !hasTargets {
                    Section {
                        Text("Nowhere to run a bit yet.")
                            .font(.footnote).foregroundColor(Theme.textSecondary)
                        Link("How bits run", destination: DocsLink.bits).font(.footnote)
                    }
                }
                Section {
                    Picker("Model", selection: $model) {
                        ForEach(modelChoices, id: \.self) { c in Text(c.label).tag(c) }
                    }
                    Toggle("Search the web", isOn: $web)
                } footer: {
                    Text(modelFooter)
                }
                Section {
                    Picker("Schedule", selection: $scheduleKind) {
                        Text("None").tag(ScheduleKind.none)
                        Text("Every few hours").tag(ScheduleKind.everyHours)
                        Text("Daily").tag(ScheduleKind.daily)
                    }
                    if scheduleKind == .everyHours {
                        Stepper("Every \(everyHours) hour\(everyHours == 1 ? "" : "s")", value: $everyHours, in: 1...24)
                    } else if scheduleKind == .daily {
                        DatePicker("At", selection: $dailyTime, displayedComponents: .hourAndMinute)
                    }
                } footer: {
                    if case .daily(let h, let m) = schedule {
                        Text("Runs every day at \(String(format: "%02d:%02d", h, m)) your time (\(BotSchedule.utcTime(hour: h, minute: m, in: .current, on: Date())) UTC).")
                    } else {
                        Text("It also runs when you message it.")
                    }
                }
                Section {
                    if gitHubUnavailable {
                        LabeledContent("Repository", value: "Not available")
                    } else {
                        GitHubRepoRow(repo: $repo)
                    }
                    BitTriggerSwitches(onPr: $onPrOpened, onCi: $onCiFailed, onIssue: $onIssueLabeled, issueLabel: $issueLabel, enabled: normalizedRepo != nil && !gitHubUnavailable)
                } header: {
                    Text("GitHub (optional)")
                } footer: {
                    if gitHubUnavailable {
                        Text("GitHub isn't set up for cloud bits yet.")
                    } else if repoTrimmed.isEmpty {
                        Text("Pick a repository to use triggers.")
                    } else if isCloud {
                        Text("Uses your GitHub connection.")
                    } else {
                        Text("The desktop app uses the GitHub account signed in there.")
                    }
                }
                if let reason = invalidReason, !reason.isEmpty {
                    Text(reason).font(.footnote).foregroundColor(Theme.textSecondary)
                }
                if !error.isEmpty { Text(error).foregroundColor(Theme.red) }
            }
            .safeAreaInset(edge: .bottom) {
                if hasTargets {
                    Text(BitRouting.newBitNote(hasCloud: isCloud))
                        .font(.caption).foregroundColor(Theme.textMuted)
                        .frame(maxWidth: .infinity).padding(.bottom, 6)
                        .accessibilityIdentifier("newBitWhere")
                }
            }
            .navigationTitle("New bit")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button(saving ? "Creating…" : "Create") { Task { await create() } }
                        .disabled(invalidReason != nil || saving)
                }
            }
            .task { await loadModels() }
        }
    }

    private var modelFooter: String {
        switch model {
        case .auto: return "Auto picks a model on the network for each run."
        case .mine: return "Free. Runs only on your own machines."
        case .network: return "Runs on the EdgeCoder network, billed in cSats."
        }
    }

    /// The web chat's compute options; Auto only when they can't be read.
    private func loadModels() async {
        guard let r: ComputeOptionsResponse = try? await APIClient.shared.request(baseURL: APIClient.shared.config.portalBaseURL, path: "/portal/api/compute/options") else { return }
        modelChoices = r.modelChoices
        if !modelChoices.contains(model) { model = .auto }
    }

    private func create() async {
        saving = true
        error = ""
        defer { saving = false }
        let spec = NewBotRequest.Spec(
            name: String(name.trimmingCharacters(in: .whitespaces).prefix(60)),
            role: String(role.prefix(80)),
            instructions: String(instructions.prefix(8_000)),
            model: model, web: web, schedule: schedule, github: github)
        let body = NewBotRequest(requestId: requestId, agentId: target, bot: spec)
        do {
            let r = try await APIClient.shared.requestRaw(baseURL: APIClient.shared.config.portalBaseURL, path: "/portal/api/bots/new", method: "POST", body: body)
            let res = try? JSONDecoder().decode(BotCommandResponse.self, from: r.data)
            guard r.status == 200, res?.accepted == true else {
                error = BotsFormat.commandError(res?.error, message: res?.message)
                return
            }
            onCreated()
            dismiss()
        } catch {
            self.error = "Couldn't create the bit: \(error.localizedDescription)"
        }
    }
}

/// One message in a bit's conversation: yours in a bubble on the right, the bit's as plain text with
/// its tool steps folded into one line, events as a quiet centred note.
private struct BitMessageRow: View {
    let message: BotMessage
    let botName: String
    /// "Ran on Desktop" / "Ran in the cloud" (RanNote), under the bit's replies.
    var ranNote: String? = nil
    /// The user's message asked for sources: a web reply's sources start open.
    var sourcesOpen: Bool = false

    var body: some View {
        switch message.role {
        case "user":
            HStack {
                Spacer(minLength: 48)
                Text(message.content)
                    .font(.body)
                    .foregroundColor(Theme.textPrimary)
                    .textSelection(.enabled)
                    .padding(.horizontal, 16).padding(.vertical, 10)
                    .background(Theme.bgElevated, in: RoundedRectangle(cornerRadius: 22, style: .continuous))
            }
            .accessibilityElement(children: .combine)
            .accessibilityLabel("You: \(message.content)")
        case "event":
            Text(message.content)
                .font(.caption)
                .foregroundColor(Theme.textMuted)
                .frame(maxWidth: .infinity)
                .multilineTextAlignment(.center)
                .accessibilityLabel("Event: \(message.content)")
        default:
            VStack(alignment: .leading, spacing: 6) {
                let steps = message.steps ?? []
                if !steps.isEmpty {
                    ToolActivityLine(summary: ToolActivityLine<EmptyView>.summary(tools: steps.map(\.tool))) {
                        VStack(alignment: .leading, spacing: 4) {
                            ForEach(Array(steps.enumerated()), id: \.offset) { _, step in
                                Text("\(step.tool) · \(step.detail)").font(.system(.caption2, design: .monospaced))
                                    .foregroundColor(step.status == "error" || step.status == "denied" ? Theme.red : Theme.textMuted)
                                    .lineLimit(2)
                            }
                        }
                    }
                }
                // A web reply's sources are saved after its text: behind a "Sources" tap unless asked for.
                let reply = WebSourcesDisplay.splitStoredSources(message.content)
                Text(reply.text)
                    .font(.body)
                    .lineSpacing(5)
                    .foregroundColor(Theme.textPrimary)
                    .textSelection(.enabled)
                    .accessibilityLabel("\(botName): \(reply.text)")
                if !reply.sources.isEmpty {
                    WebSourcesLine(sources: reply.sources, footer: nil, startsOpen: sourcesOpen)
                }
                if let ranNote {
                    Text(ranNote)
                        .font(.caption2)
                        .foregroundColor(Theme.textMuted)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}
