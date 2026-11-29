import Foundation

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
}

/// Sample bits for screenshots: launch a Debug build with `-bitsFixture` and the app opens on the
/// Bits tab drawing these instead of asking the portal; add `-bitScreen detail` to open the first
/// bit. Release builds never use it.
enum BitsFixture {
    static var isEnabled: Bool {
        #if DEBUG
        return ProcessInfo.processInfo.arguments.contains("-bitsFixture")
        #else
        return false
        #endif
    }

    static var opensDetail: Bool {
        #if DEBUG
        let args = ProcessInfo.processInfo.arguments
        guard isEnabled, let i = args.firstIndex(of: "-bitScreen"), i + 1 < args.count else { return false }
        return args[i + 1] == "detail"
        #else
        return false
        #endif
    }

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
      {"id":"b-chief","name":"Chief of Staff","role":"Daily briefings","color":"#f7931a","avatarShape":"coin","status":"idle","enabled":true,"runtime":"cloud","agentId":"cloud",
       "lastRun":{"id":"r1","startedAtMs":1763459700000,"endedAtMs":1763459760000,"status":"ok","summary":"Node is healthy with 151 peers; the 24 h hashrate is 2% above the week's average."}},
      {"id":"b-ci","name":"CI Watcher","role":"Pull requests","color":"#5aa9ff","avatarShape":"bolt","status":"waiting_approval","enabled":true,"runtime":"cloud","agentId":"cloud",
       "pending":[{"callId":"c1","tool":"github_comment","detail":"Comment on #668"}],
       "lastRun":{"id":"r2","startedAtMs":1763457600000,"endedAtMs":1763457660000,"status":"ok","summary":"CI passed on #668; one flaky test retried in the wallet suite."}},
      {"id":"b-miner","name":"Miner Monitor","role":"Pool stats","color":"#3ecf8e","avatarShape":"miner","status":"running","activity":"reading pool stats","enabled":true,
       "machine":{"agentId":"agent-mbp-7f3a","machineName":"Cody's MacBook Pro","online":true,"controls":"on"},
       "lastRun":{"id":"r3","startedAtMs":1763452800000,"endedAtMs":1763452900000,"status":"ok","summary":"Active workers are down 76 to 2,057, but sessions are back up to 2,174."}},
      {"id":"b-sec","name":"Security Digest","role":"Weekly summary","color":"#e9b949","avatarShape":"vault","status":"paused","enabled":false,
       "machine":{"agentId":"agent-mbp-7f3a","machineName":"Cody's MacBook Pro","online":true,"controls":"on"},
       "lastRun":{"id":"r4","startedAtMs":1763373600000,"endedAtMs":1763373700000,"status":"ok","summary":"No new advisories for the packages in this repository."}}
     ],
     "targets":[{"agentId":"cloud","machineName":"Cloud","online":true,"canCreate":true}],
     "canCreate":true}
    """#

    /// Shaped like GET /portal/api/bots/cloud/:botId.
    static let detailJSON = #"""
    {"bot":{"id":"b-chief","name":"Chief of Staff","role":"Daily briefings","color":"#f7931a","avatarShape":"coin","status":"idle","enabled":true,"runtime":"cloud","agentId":"cloud",
      "schedule":"Daily at 08:00","runsToday":2,"maxRunsPerDay":12,
      "cloud":{"compute":"auto","web":true},
      "tail":[
       {"id":"m1","role":"user","content":"How is the node doing this morning?","atMs":1763459600000},
       {"id":"m2","role":"assistant","content":"The node is healthy with 151 peers. The 24 h hashrate is 2% above the week's average, and the last block was found at 8:12.","atMs":1763459700000,
        "steps":[{"tool":"web_fetch","detail":"pool status","status":"ok"},{"tool":"web_fetch","detail":"node peers","status":"ok"}]},
       {"id":"m3","role":"user","content":"Anything odd?","atMs":1763459720000},
       {"id":"m4","role":"assistant","content":"One small oddity: the pool's status page reports a 1.5% fee, but its API shows the 0.75% intro tier. I haven't changed anything.","atMs":1763459760000}
      ]},
     "machine":null}
    """#
}
