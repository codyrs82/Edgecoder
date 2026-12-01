import Foundation

/// Sample chats for screenshots of the drawer: launch a Debug build with `-drawerFixture` and the
/// Chat tab opens with the drawer out over these (no sign-in, nothing read or saved). Add
/// `-chatFixture` to have a conversation behind it. Release builds never use it.
enum DrawerFixture {
    static var isEnabled: Bool {
        #if DEBUG
        return ProcessInfo.processInfo.arguments.contains("-drawerFixture")
        #else
        return false
        #endif
    }

    static var conversations: [Conversation] {
        let samples: [(String, String, Double)] = [
            ("Fix the flaky BLE pairing test", "The timeout is too short on older phones; raise it to 8 s.", 0.5),
            ("Summarize today's coordinator logs", "Three agents reconnected after the deploy; no errors since 9:40.", 3),
            ("How do I change my model?", "Tap the model chip under the message box and pick one.", 26),
            ("Read this and substantiate the claims", "The claims in the episode are not supported by the sources.", 30),
            ("Write a Swift actor for the upload queue", "Here is an actor that serializes the uploads.", 24 * 4),
            ("Compare GLM and DeepSeek for code", "DeepSeek is faster on short edits; GLM handles long files better.", 24 * 9),
            ("Plan the mainnet launch checklist", "Seed by hand, then open the faucet for test accounts.", 24 * 20),
        ]
        var list = samples.map { title, reply, hoursAgo in
            var c = Conversation(source: .chat)
            c.addMessage(role: .user, content: title)
            c.addMessage(role: .assistant, content: reply)
            c.updatedAt = Date().addingTimeInterval(-hoursAgo * 3600)
            return c
        }
        // A Code chat synced from the desktop (marked in the list).
        var code = ChatFixture.codeConversation
        code.updatedAt = Date().addingTimeInterval(-1.5 * 3600)
        list.insert(code, at: 1)
        return list
    }
}

/// A sample chat for screenshots: launch a Debug build with `-chatFixture` and the Chat tab opens on
/// this conversation (no sign-in, nothing saved). Release builds never use it.
enum ChatFixture {
    static var isEnabled: Bool {
        #if DEBUG
        return ProcessInfo.processInfo.arguments.contains("-chatFixture")
        #else
        return false
        #endif
    }

    static var conversation: Conversation {
        #if DEBUG
        // -chatCode: a Code chat synced from the desktop (tool calls, a turn still running there).
        if ProcessInfo.processInfo.arguments.contains("-chatCode") { return codeConversation }
        #endif
        var c = Conversation(source: .chat)
        c.addMessage(role: .user, content: "How do I change the model this chat uses?")
        c.addMessage(
            role: .assistant,
            content: "Tap the model chip under the message box (it says Auto until you pick one). Auto runs on your own machines first, free, then on the EdgeCoder network.\n\nTo pin a model for this chat, pick it from the list:\n\n```text\nAuto · My machines · Network\n```\n\nYour choice is kept for this chat only; new chats start on Auto.",
            footer: "qwen2.5-coder-7b · your machines · free"
        )
        c.addMessage(role: .user, content: "And can it search the web?")
        c.addMessage(
            role: .assistant,
            content: "Yes. Web: Auto searches when a question needs fresh information and cites its sources. Turn it off for one chat from the Web chip, or for every chat in Settings > Chat.",
            footer: "llama-3.1-8b · network · 2 cSats"
        )
        return c
    }

    /// A desktop Code chat as a pull brings it (GET /portal/api/conversations/:id/sync).
    static var codeConversation: Conversation {
        let now = Date()
        func msg(_ id: String, _ role: ChatMessage.Role, _ text: String, minutesAgo: Double) -> ChatMessage {
            ChatMessage(id: id, role: role, content: text, timestamp: now.addingTimeInterval(-minutesAgo * 60))
        }
        var reply = msg("fx-code-2", .assistant, "The pairing test waits 3 s for the peer, which older phones miss. I raised the timeout to 8 s and the test passes ten runs in a row.", minutesAgo: 88)
        reply.toolEvents = [
            SyncToolEvent(type: "tool_call", id: "t1", tool: "read_file", detail: "ios/EdgeCoderIOSTests/BLEPairTests.swift"),
            SyncToolEvent(type: "shell_request", id: "t2", command: "xcodebuild test -scheme EdgeCoderIOSTests"),
            SyncToolEvent(type: "diff", id: "t3", file: "ios/EdgeCoderIOSTests/BLEPairTests.swift"),
        ]
        var running = msg("fx-code-4", .assistant, "Running the whole suite now to check nothing else depends on the old timeout.", minutesAgo: 86)
        running.toolEvents = [SyncToolEvent(type: "shell_request", id: "t4", command: "npm test")]
        running.inProgress = true
        var c = Conversation(id: "fx-code-chat", title: "Fix the flaky pairing test", source: .editor, createdAt: now.addingTimeInterval(-90 * 60), updatedAt: now.addingTimeInterval(-86 * 60), messages: [
            msg("fx-code-1", .user, "The BLE pairing test fails about one run in five. Find out why and fix it.", minutesAgo: 90),
            reply,
            msg("fx-code-3", .user, "Good. Does anything else use that timeout?", minutesAgo: 87),
            running,
        ])
        c.synced = true
        c.projectRoot = "/Users/you/Edgecoder"
        return c
    }

    /// `-chatStream` (with `-chatFixture`): sends a question and streams a long reply, to check
    /// that the transcript stops following once the reply no longer fits.
    static var streamsDemo: Bool {
        #if DEBUG
        return isEnabled && ProcessInfo.processInfo.arguments.contains("-chatStream")
        #else
        return false
        #endif
    }

    static let demoQuestion = "Walk me through how a reply finds a machine to run on."

    static let demoReply = (1...8).map { i in
        "Step \(i). The coordinator looks at your machines first, because they answer for free. If one is online and has the model loaded, the request goes there and the reply streams back to this phone as it is written. If none can take it, the request moves to the EdgeCoder network, where a host with the model and spare capacity picks it up."
    }.joined(separator: "\n\n")
}

/// Sample bits for screenshots: launch a Debug build with `-bitsFixture` and the app opens on the
/// Bits tab drawing these instead of asking the portal; add `-bitScreen detail` to open the first
/// bit, `-bitScreen settings` to open it with Bit settings showing, `-bitScreen new` for New bit.
/// Release builds never use it.
enum BitsFixture {
    static var isEnabled: Bool {
        #if DEBUG
        return ProcessInfo.processInfo.arguments.contains("-bitsFixture")
        #else
        return false
        #endif
    }

    private static var screen: String? {
        #if DEBUG
        let args = ProcessInfo.processInfo.arguments
        guard isEnabled, let i = args.firstIndex(of: "-bitScreen"), i + 1 < args.count else { return nil }
        return args[i + 1]
        #else
        return nil
        #endif
    }

    static var opensDetail: Bool { screen == "detail" || screen == "settings" }
    static var opensSettings: Bool { screen == "settings" }
    static var opensNew: Bool { screen == "new" }

    static var list: BotsListResponse? {
        try? JSONDecoder().decode(BotsListResponse.self, from: Data(CodeFixture.recent(listJSON).utf8))
    }

    static var detail: BotDetailResponse? {
        try? JSONDecoder().decode(BotDetailResponse.self, from: Data(CodeFixture.recent(detailJSON).utf8))
    }

    /// Shaped like GET /portal/api/bots.
    static let listJSON = #"""
    {"machines":[{"agentId":"agent-mbp-7f3a","machineName":"Cody's MacBook Pro","online":true,"controls":"on","reportedAtMs":1763459990000}],
     "bots":[
      {"id":"b-brief","name":"Daily Briefing","role":"Morning summary","color":"#f7931a","avatarShape":"coin","status":"idle","enabled":true,"runtime":"cloud","agentId":"cloud",
       "lastRun":{"id":"r1","startedAtMs":1763459700000,"endedAtMs":1763459760000,"status":"ok","summary":"3 PRs merged overnight; the coordinator release finished at 7:40."}},
      {"id":"b-ci","name":"CI Watcher","role":"Pull requests","color":"#5aa9ff","avatarShape":"bolt","status":"waiting_approval","enabled":true,"runtime":"cloud","agentId":"cloud",
       "pending":[{"callId":"c1","tool":"github_comment","detail":"Comment on #668"}],
       "lastRun":{"id":"r2","startedAtMs":1763457600000,"endedAtMs":1763457660000,"status":"ok","summary":"Build green on main; one lint warning in the desktop app."}},
      {"id":"b-miner","name":"Fleet Monitor","role":"Agent health","color":"#3ecf8e","avatarShape":"miner","status":"running","activity":"checking agents","enabled":true,
       "machine":{"agentId":"agent-mbp-7f3a","machineName":"Cody's MacBook Pro","online":true,"controls":"on"},
       "lastRun":{"id":"r3","startedAtMs":1763452800000,"endedAtMs":1763452900000,"status":"ok","summary":"All 6 agents online; average reply time 1.8 s."}},
      {"id":"b-sec","name":"Security Digest","role":"Weekly summary","color":"#e9b949","avatarShape":"vault","status":"paused","enabled":false,
       "machine":{"agentId":"agent-mbp-7f3a","machineName":"Cody's MacBook Pro","online":true,"controls":"on"},
       "lastRun":{"id":"r4","startedAtMs":1763373600000,"endedAtMs":1763373700000,"status":"ok","summary":"No new advisories for this repository's dependencies."}}
     ],
     "targets":[{"agentId":"cloud","machineName":"Cloud","online":true,"canCreate":true}],
     "desktopBits":[
      {"id":"d-simp","name":"Cyber SIMP","role":"Coder","color":"#0090ff","status":"paused","statusLine":"Paused · Stopped after 40 steps","atMs":1763459950000,"deviceId":"dev-studio01","machineName":"Mac Studio"},
      {"id":"d-harry","name":"Harry","role":"Developer","status":"idle","statusLine":"Waiting for a message","atMs":1763455000000,"deviceId":"dev-studio01","machineName":"Mac Studio"}
     ],
     "canCreate":true}
    """#

    /// Shaped like GET /portal/api/bots/cloud/:botId.
    static let detailJSON = #"""
    {"bot":{"id":"b-brief","name":"Daily Briefing","role":"Morning summary","color":"#f7931a","avatarShape":"coin","status":"idle","enabled":true,"runtime":"cloud","agentId":"cloud",
      "schedule":"Daily at 08:00","runsToday":2,"maxRunsPerDay":12,
      "instructions":"Each morning, summarize what merged overnight and anything that needs me.","repository":"codyrs82/Edgecoder",
      "triggers":[{"id":"pr_opened","kind":"pr_opened","enabled":true}],
      "cloud":{"compute":"auto","web":true,"github":{"repo":"codyrs82/Edgecoder","hasToken":false,"connected":true,"available":true,"triggers":[{"id":"pr_opened","kind":"pr_opened","enabled":true}]}},
      "tail":[
       {"id":"m1","role":"user","content":"What changed overnight?","atMs":1763459600000},
       {"id":"m2","role":"assistant","content":"Three pull requests merged and the coordinator release finished at 7:40. The test suite is green on main.","atMs":1763459700000,
        "steps":[{"tool":"github_search","detail":"merged PRs since 18:00","status":"ok"},{"tool":"github_search","detail":"workflow runs on main","status":"ok"}]},
       {"id":"m3","role":"user","content":"Anything I should look at?","atMs":1763459720000},
       {"id":"m4","role":"assistant","content":"One lint warning in the desktop app's settings page. It doesn't block anything; I left it for you.","atMs":1763459760000}
      ]},
     "machine":null}
    """#
}
