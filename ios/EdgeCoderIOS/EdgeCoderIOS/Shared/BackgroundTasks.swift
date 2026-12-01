import SwiftUI

/// A chat's or a Code session's background tasks (src/common/background-tasks.ts on the server):
/// the "N running tasks" link above the message box and its "Background tasks" sheet. The list
/// comes whole each time: a Code session's snapshot, a chat stream's `tasks` chunk.
enum BackgroundTaskKind: String, Decodable, Equatable {
    case shell, agent, web, queued, cloud, bit

    var label: String {
        switch self {
        case .shell: return "Shell"
        case .agent: return "Agent"
        case .web: return "Web"
        case .queued: return "Queued"
        case .cloud: return "Cloud"
        case .bit: return "Bit"
        }
    }

    var systemImage: String {
        switch self {
        case .shell: return "apple.terminal"
        case .agent: return "diamond"
        case .web: return "globe"
        case .queued: return "clock"
        case .cloud: return "cloud"
        case .bit: return "cpu"
        }
    }
}

enum BackgroundTaskState: String, Decodable, Equatable {
    case running, finished, failed, cancelled
}

struct BackgroundTaskLogLine: Decodable, Equatable {
    let at: Double
    let text: String

    enum CodingKeys: String, CodingKey { case at, text }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        at = c.lenient(.at, 0)
        text = try c.decode(String.self, forKey: .text)
    }
    init(at: Double, text: String) {
        self.at = at
        self.text = text
    }
}

struct BackgroundTask: Decodable, Equatable, Identifiable {
    let id: String
    let kind: BackgroundTaskKind
    let title: String
    /// Epoch ms on the server's clock.
    let startedAt: Double
    let endedAt: Double?
    let state: BackgroundTaskState
    let cSats: Double?
    /// "task": stops this task only; "turn": stops the reply. Nil: it can't be stopped.
    let stop: String?
    /// A helper agent: its transcript can be read (`log`, its newest lines).
    let transcript: Bool
    let log: [BackgroundTaskLogLine]

    enum CodingKeys: String, CodingKey { case id, kind, title, startedAt, endedAt, state, cSats, stop, transcript, log }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        kind = try c.decode(BackgroundTaskKind.self, forKey: .kind)
        title = c.lenient(.title, "")
        startedAt = try c.decode(Double.self, forKey: .startedAt)
        endedAt = c.lenient(.endedAt)
        state = try c.decode(BackgroundTaskState.self, forKey: .state)
        cSats = c.lenient(.cSats)
        let s: String? = c.lenient(.stop)
        stop = s == "task" || s == "turn" ? s : nil
        transcript = c.lenient(.transcript, false)
        log = c.lenientList(.log)
    }

    var isRunning: Bool { state == .running }
    var canStop: Bool { isRunning && stop != nil }

    /// What stopping asks first (nil: it stops at once).
    var stopConfirm: String? {
        if kind == .queued { return nil }
        if stop == "turn" { return "Stop the reply?" }
        if kind == .shell { return "Stop this command?" }
        if kind == .agent { return "Stop this helper? Its work so far is dropped." }
        return "Stop this task?"
    }

    var stateLabel: String {
        switch state {
        case .running: return "Running"
        case .finished: return "Done"
        case .failed: return "Failed"
        case .cancelled: return "Stopped"
        }
    }

    /// "Shell · 31m 57s · 1.6 cSats", and how it ended once it has.
    func meta(skewMs: Double, nowMs: Double) -> String {
        var bits = [kind.label, BackgroundTasks.elapsed(ms: (endedAt ?? (nowMs - skewMs)) - startedAt)]
        if let c = cSats, c > 0 { bits.append(c < 10 ? String(format: "%.1f cSats", c) : "\(Int(c.rounded())) cSats") }
        if !isRunning { bits.append(stateLabel) }
        return bits.joined(separator: " \u{00B7} ")
    }
}

/// The list and how far this device's clock is ahead of the server's.
struct BackgroundTasks: Equatable {
    var tasks: [BackgroundTask] = []
    var skewMs: Double = 0

    static let empty = BackgroundTasks()

    init(tasks: [BackgroundTask] = [], serverNow: Double? = nil, clientNow: Double = Date().timeIntervalSince1970 * 1000) {
        self.tasks = tasks
        self.skewMs = serverNow.map { clientNow - $0 } ?? 0
    }

    /// A `tasks` list as JSON (a chat stream chunk), elements that don't decode skipped.
    static func decode(_ data: Data, serverNow: Double?) -> BackgroundTasks {
        struct Item: Decodable {
            let value: BackgroundTask?
            init(from decoder: Decoder) throws { value = try? BackgroundTask(from: decoder) }
        }
        let items = (try? JSONDecoder().decode([Item].self, from: data)) ?? []
        return BackgroundTasks(tasks: items.compactMap(\.value), serverNow: serverNow)
    }

    var running: [BackgroundTask] { tasks.filter(\.isRunning).sorted { $0.startedAt < $1.startedAt } }
    var finished: [BackgroundTask] { tasks.filter { !$0.isRunning }.sorted { ($0.endedAt ?? $0.startedAt) > ($1.endedAt ?? $1.startedAt) } }

    /// "9 running tasks", "1 running task".
    static func runningLabel(_ n: Int) -> String { "\(n) running task\(n == 1 ? "" : "s")" }

    /// "4s", "31m 57s", "2h 05m".
    static func elapsed(ms: Double) -> String {
        let s = max(0, Int(ms / 1000))
        if s < 60 { return "\(s)s" }
        let m = s / 60
        if m < 60 { return "\(m)m \(String(format: "%02d", s % 60))s" }
        return "\(m / 60)h \(String(format: "%02d", m % 60))m"
    }
}

/// The small "N running tasks" link above the message box (nothing at 0).
struct BackgroundTasksLink: View {
    let tasks: BackgroundTasks
    let onTap: () -> Void

    var body: some View {
        let n = tasks.running.count
        if n > 0 {
            Button(action: onTap) {
                Text(BackgroundTasks.runningLabel(n))
                    .font(.caption)
                    .foregroundColor(.accentColor)
            }
            .buttonStyle(.plain)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 8)
            .accessibilityHint("Shows what is running in the background")
        }
    }
}

/// The "Background tasks" sheet: Running / Finished, one card per task, a live elapsed time, and a
/// stop button (asks first unless it only drops a queued message).
struct BackgroundTasksSheet: View {
    let tasks: BackgroundTasks
    /// Stop a task (nil: no stop buttons).
    let onStop: ((BackgroundTask) async -> Void)?

    @Environment(\.dismiss) private var dismiss
    @State private var filter: Filter = .running
    @State private var confirming: BackgroundTask?
    @State private var stopping: Set<String> = []
    @State private var transcript: BackgroundTask?

    enum Filter: String, CaseIterable, Identifiable {
        case running = "Running", finished = "Finished"
        var id: String { rawValue }
    }

    var body: some View {
        NavigationStack {
            TimelineView(.periodic(from: .now, by: 1)) { context in
                let now = context.date.timeIntervalSince1970 * 1000
                let shown = filter == .running ? tasks.running : tasks.finished
                List {
                    if shown.isEmpty {
                        Text(filter == .running ? "Nothing running." : "Nothing finished yet.")
                            .foregroundColor(Theme.textSecondary)
                    }
                    ForEach(shown) { t in
                        card(t, now: now)
                    }
                }
                .listStyle(.plain)
            }
            .navigationTitle("Background tasks")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button { dismiss() } label: { Image(systemName: "xmark") }
                        .accessibilityLabel("Close")
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Menu {
                        Picker("Show", selection: $filter) {
                            ForEach(Filter.allCases) { Text($0.rawValue).tag($0) }
                        }
                    } label: {
                        HStack(spacing: 2) {
                            Text(filter.rawValue)
                            Image(systemName: "chevron.down").font(.caption2)
                        }
                    }
                    .accessibilityLabel("Show \(filter.rawValue)")
                }
            }
            .navigationDestination(item: $transcript) { t in
                BackgroundTaskTranscript(task: t)
            }
            .confirmationDialog(confirming?.stopConfirm ?? "", isPresented: Binding(get: { confirming != nil }, set: { if !$0 { confirming = nil } }), titleVisibility: .visible) {
                Button("Stop", role: .destructive) {
                    if let t = confirming { stop(t) }
                    confirming = nil
                }
                Button("Keep", role: .cancel) { confirming = nil }
            }
        }
        .onAppear { if tasks.running.isEmpty && !tasks.finished.isEmpty { filter = .finished } }
    }

    private func card(_ t: BackgroundTask, now: Double) -> some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: t.kind.systemImage)
                .foregroundColor(Theme.textSecondary)
                .frame(width: 22)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 3) {
                Text(t.title).font(.callout).lineLimit(1)
                Text(t.meta(skewMs: tasks.skewMs, nowMs: now))
                    .font(.caption)
                    .foregroundColor(t.state == .failed ? Theme.red : Theme.textSecondary)
                if t.transcript {
                    Button("View transcript") { transcript = t }
                        .font(.caption)
                        .buttonStyle(.borderless)
                }
            }
            Spacer(minLength: 0)
            if let onStop = onStop, t.canStop {
                Button {
                    if t.stopConfirm == nil { stop(t, onStop) } else { confirming = t }
                } label: {
                    Image(systemName: "stop.circle")
                        .foregroundColor(Theme.red)
                }
                .buttonStyle(.borderless)
                .disabled(stopping.contains(t.id))
                .accessibilityLabel("Stop \(t.title)")
            }
        }
        .padding(.vertical, 4)
    }

    private func stop(_ t: BackgroundTask, _ onStop: ((BackgroundTask) async -> Void)? = nil) {
        guard let run = onStop ?? self.onStop else { return }
        stopping.insert(t.id)
        Task {
            await run(t)
            stopping.remove(t.id)
        }
    }
}

extension BackgroundTask: Hashable {
    func hash(into hasher: inout Hasher) { hasher.combine(id) }
}

/// A helper agent's newest transcript lines.
struct BackgroundTaskTranscript: View {
    let task: BackgroundTask

    var body: some View {
        List {
            if task.log.isEmpty {
                Text("Nothing yet.").foregroundColor(Theme.textSecondary)
            }
            ForEach(Array(task.log.enumerated()), id: \.offset) { _, line in
                Text(line.text)
                    .font(.caption.monospaced())
                    .textSelection(.enabled)
            }
        }
        .listStyle(.plain)
        .navigationTitle(task.title)
        .navigationBarTitleDisplayMode(.inline)
    }
}
