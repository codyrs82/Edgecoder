import XCTest

/// Parsing of the portal's chat stream, wallet overview and bots answers.
final class PortalAPIParsingTests: XCTestCase {
    func testChatStreamEvents() {
        XCTAssertEqual(PortalChatParser.events(fromLine: ": keepalive"), [])
        XCTAssertEqual(PortalChatParser.events(fromLine: ""), [])
        XCTAssertEqual(PortalChatParser.events(fromLine: "data: [DONE]"), [.end])
        XCTAssertEqual(PortalChatParser.events(fromLine: #"data: {"content":"Hel"}"#), [.content("Hel")])
        XCTAssertEqual(PortalChatParser.events(fromLine: #"data: {"status":"Answering with EdgeCoder's own model (free, slower)..."}"#),
                       [.status("Answering with EdgeCoder's own model (free, slower)...")])
        XCTAssertEqual(PortalChatParser.events(fromLine: #"data: {"done":true,"compute":"Network · best fit","cSatsSpent":3.4}"#),
                       [.done(cSatsSpent: 3.4, compute: "Network · best fit", calls: nil, web: nil)])
        XCTAssertEqual(PortalChatParser.events(fromLine: #"data: {"error":"Not enough cSats","code":"out_of_csats","httpStatus":402}"#),
                       [.error(message: "Not enough cSats", code: "out_of_csats", httpStatus: 402)])
        XCTAssertEqual(PortalChatParser.events(fromLine: "data: not json"), [])
    }

    func testChatRefusalBeforeStream() {
        let body = Data(#"{"error":"Not enough cSats: up to 8 cSats","code":"out_of_csats","compute":"Network · best fit"}"#.utf8)
        XCTAssertEqual(PortalChatParser.refusal(status: 402, body: body), .error(message: "Not enough cSats: up to 8 cSats", code: "out_of_csats", httpStatus: 402))
        XCTAssertEqual(PortalChatParser.refusal(status: 502, body: Data("Bad gateway".utf8)), .error(message: "Bad gateway", code: nil, httpStatus: 502))
        XCTAssertEqual(PortalChatParser.refusal(status: 500, body: Data()), .error(message: "Chat request failed: 500", code: nil, httpStatus: 500))
    }

    // MARK: Web search (docs/web-tool.md, src/portal/routes/chat.ts)

    func testChatBodyWebFlag() {
        let on = PortalChatClient.chatBody(conversationId: "c1", message: "What's new?", compute: .auto, web: true)
        XCTAssertEqual(on["web"] as? Bool, true)
        XCTAssertEqual(on["conversationId"] as? String, "c1")
        XCTAssertEqual(on["message"] as? String, "What's new?")
        XCTAssertEqual(on["compute"] as? [String: String], ["target": "auto"])
        XCTAssertNil(on["resend"])
        XCTAssertEqual(on["client"] as? String, "ios", "The portal puts the iOS app's help in the prompt")

        let off = PortalChatClient.chatBody(conversationId: "c1", message: "hi", compute: .network(model: "qwen3-coder:30b"), resend: true, web: false)
        XCTAssertNil(off["web"], "Off omits the flag, as the web page does")
        XCTAssertEqual(off["resend"] as? Bool, true)
        XCTAssertEqual(off["compute"] as? [String: String], ["target": "network", "model": "qwen3-coder:30b"])

        // It serialises to the JSON the portal's schema takes.
        let data = try! JSONSerialization.data(withJSONObject: on)
        let back = try! JSONSerialization.jsonObject(with: data) as! [String: Any]
        XCTAssertEqual(back["web"] as? Bool, true)
    }

    /// The chat's "Using the EdgeCoder app" help (src/model/app-help.ts): the model picker answer, the
    /// docs, and nothing about host earnings or payouts (App Store builds).
    func testAppHelpBlock() {
        let help = EdgeCoderAppHelp.block
        XCTAssertTrue(help.contains("tap the model picker under the message box"))
        XCTAssertTrue(help.contains("https://docs.edgecoder.io"))
        XCTAssertTrue(help.contains("don't invent settings, files or models"))
        XCTAssertTrue(EdgeCoderAppHelp.onDeviceSystemPrompt.hasSuffix(help))
        for word in ["payout", "withdraw", "earn"] {
            XCTAssertFalse(help.lowercased().contains(word), word)
        }
        XCTAssertLessThan(help.utf8.count, 1_200, "Short enough for the on-device model's context")
    }

    func testWebPreference() {
        XCTAssertTrue(WebSearchPreference.enabled(chatMode: nil, defaultOn: true))
        XCTAssertFalse(WebSearchPreference.enabled(chatMode: nil, defaultOn: false))
        XCTAssertFalse(WebSearchPreference.enabled(chatMode: "off", defaultOn: true))
        XCTAssertTrue(WebSearchPreference.enabled(chatMode: "auto", defaultOn: false))
        XCTAssertNil(WebSearchPreference.chatMode(on: true, defaultOn: true))
        XCTAssertEqual(WebSearchPreference.chatMode(on: false, defaultOn: true), "off")
        XCTAssertEqual(WebSearchPreference.chatMode(on: true, defaultOn: false), "auto")
        XCTAssertEqual(WebSearchPreference.storageKey, "edgecoder.web.auto")
    }

    func testWebProgressEvents() {
        XCTAssertEqual(PortalChatParser.events(fromLine: #"data: {"status":"Searching the web…"}"#), [.status("Searching the web…")])
        let line = #"data: {"web":{"searches":1,"pages":0,"cSats":0.5,"sources":[{"n":1,"title":"Box office","url":"https://www.example.com/film"}]}}"#
        XCTAssertEqual(PortalChatParser.events(fromLine: line),
                       [.web(PortalWebUsage(searches: 1, pages: 0, cSats: 0.5, sources: [PortalWebSource(n: 1, title: "Box office", url: "https://www.example.com/film")], footer: nil))])
        guard case let .web(w)? = PortalChatParser.events(fromLine: line).first else { return XCTFail("no web") }
        XCTAssertEqual(w.footerLine, "1 search · 0.5 cSats")
        XCTAssertEqual(w.sources.first?.host, "example.com")
    }

    func testWebOffEvent() {
        XCTAssertEqual(PortalChatParser.events(fromLine: #"data: {"webOff":{"reason":"needs_csats","message":"Web search needs cSats"}}"#),
                       [.webOff(reason: "needs_csats", message: "Web search needs cSats")])
        XCTAssertEqual(PortalChatParser.events(fromLine: #"data: {"webOff":{"reason":"rate_limited","message":""}}"#),
                       [.webOff(reason: "rate_limited", message: "")])
        XCTAssertEqual(WebSearchPreference.offNote(reason: "needs_csats", message: ""), "Web search needs cSats")
        XCTAssertEqual(WebSearchPreference.offNote(reason: "rate_limited", message: ""), "Web search's hourly limit is used up; it's back within the hour.")
        XCTAssertNil(WebSearchPreference.offNote(reason: "not_configured", message: "Web search isn't set up yet"))
        XCTAssertEqual(WebSearchPreference.offNote(reason: "free_used", message: ""), "Today's free web searches on your machine are used up")
    }

    /// On your own machine the web is free: the server sends `free: true` and the footer says so,
    /// also while the reply works (progress events carry no footer, so it's built here).
    func testFreeWebOnYourMachine() {
        let progress = #"data: {"web":{"searches":2,"pages":0,"cSats":0,"free":true,"sources":[]}}"#
        guard case let .web(w)? = PortalChatParser.events(fromLine: progress).first else { return XCTFail("no web") }
        XCTAssertEqual(w.free, true)
        XCTAssertEqual(w.footerLine, "2 searches · free (your machine)")
        let done = #"data: {"done":true,"compute":"My machines · qwen3:8b","cSatsSpent":0,"web":{"searches":1,"pages":1,"cSats":0,"free":true,"sources":[],"footer":"1 search · 1 page · free (your machine)"}}"#
        guard case let .done(_, _, _, web)? = PortalChatParser.events(fromLine: done).first, let web else { return XCTFail("no done web") }
        XCTAssertEqual(web.free, true)
        XCTAssertEqual(web.footerLine, "1 search · 1 page · free (your machine)")
        // Without the flag (older servers, network chats) nothing changes.
        guard case let .web(paid)? = PortalChatParser.events(fromLine: #"data: {"web":{"searches":1,"pages":0,"cSats":0.5,"sources":[]}}"#).first else { return XCTFail("no web") }
        XCTAssertNil(paid.free)
        XCTAssertEqual(paid.footerLine, "1 search · 0.5 cSats")
        XCTAssertEqual(PortalWebUsage.footer(searches: 1, pages: 0, cSats: 0, free: true), "1 search · free (your machine)")
        // A reply that went past the free allowance and paid shows its cSats.
        XCTAssertEqual(PortalWebUsage.footer(searches: 2, pages: 0, cSats: 0.5, free: true), "2 searches · 0.5 cSats")
    }

    func testDoneEventCarriesWebSourcesAndFooter() {
        let line = #"data: {"done":true,"compute":"Your machine","cSatsSpent":1.2,"web":{"searches":2,"pages":1,"cSats":1.2,"sources":[{"n":1,"title":"A","url":"https://a.example/x"},{"n":3,"title":"C","url":"http://c.example/"},{"n":4,"title":"Bad","url":"javascript:alert(1)"}],"footer":"2 searches · 1 page · 1.2 cSats"}}"#
        let events = PortalChatParser.events(fromLine: line)
        XCTAssertEqual(events.count, 1, "the done's web is not also a progress event")
        guard case let .done(cSats, compute, _, web)? = events.first, let web else { return XCTFail("no done web") }
        XCTAssertEqual(cSats, 1.2)
        XCTAssertEqual(compute, "Your machine")
        XCTAssertEqual(web.footerLine, "2 searches · 1 page · 1.2 cSats")
        XCTAssertEqual(web.sources.map(\.n), [1, 3, 4])
        XCTAssertEqual(web.sources.compactMap(\.link).map(\.absoluteString), ["https://a.example/x", "http://c.example/"], "only http(s) sources are links")
        // A done without the web: no web.
        guard case let .done(_, _, _, none)? = PortalChatParser.events(fromLine: #"data: {"done":true,"cSatsSpent":0}"#).first else { return XCTFail("no done") }
        XCTAssertNil(none)
    }

    func testWebFooterMatchesPortal() {
        XCTAssertEqual(PortalWebUsage.footer(searches: 0, pages: 0, cSats: 0), "")
        XCTAssertEqual(PortalWebUsage.footer(searches: 1, pages: 0, cSats: 0.5), "1 search · 0.5 cSats")
        XCTAssertEqual(PortalWebUsage.footer(searches: 2, pages: 1, cSats: 1.2), "2 searches · 1 page · 1.2 cSats")
        XCTAssertEqual(PortalWebUsage.footer(searches: 3, pages: 4, cSats: 2.3000000000000003), "3 searches · 4 pages · 2.3 cSats")
        XCTAssertEqual(PortalWebUsage.footer(searches: 2, pages: 0, cSats: 1), "2 searches · 1 cSats")
        XCTAssertEqual(PortalWebUsage.footer(searches: 0, pages: 1, cSats: 0.2), "1 page · 0.2 cSats")
    }

    func testOlderSavedMessagesDecodeWithoutWebFields() throws {
        let msg = ChatMessage(role: .assistant, content: "hi", footer: "free")
        var json = try JSONSerialization.jsonObject(with: JSONEncoder().encode(msg)) as! [String: Any]
        json.removeValue(forKey: "webSources")
        let back = try JSONDecoder().decode(ChatMessage.self, from: JSONSerialization.data(withJSONObject: json))
        XCTAssertNil(back.webSources)
        XCTAssertEqual(back.content, "hi")
    }

    func testComputeJSON() {
        XCTAssertEqual(PortalChatCompute.auto.json, ["target": "auto"])
        XCTAssertEqual(PortalChatCompute.network(model: "qwen3.5:9b").json, ["target": "network", "model": "qwen3.5:9b"])
    }

    func testWalletOverviewWithLaunchCapsOnMainnet() throws {
        let json = #"""
        {"connected":true,"network":"bitcoin","networkSource":"coordinator","accountId":"acct-u1","cSats":1200.5,"earnedSats":3,
         "recent":[{"type":"spend","cSats":3.4,"reason":"inference:abc","atMs":1700000000000}],
         "btcUsd":90000,"rateAsOfMs":1,"rateStale":false,"fees":{"purchaseFeeBps":0,"networkFeeBps":500},
         "topup":{"minSats":100,"maxSats":1000000},
         "launch":{"mode":"invite","maxBuySatsPerDay":50000,"maxBalanceSats":100000,"maxPayoutSatsPerDay":20000,"boughtWindowSats":1000},
         "classes":{"gpu":{"label":"GPU","cSatsPerSecondBaseTier":0.2}},
         "models":[{"model":"qwen3.5:9b","agents":2,"classes":["gpu"],"cSatsPerMTokens":{"input":10,"output":40}}],
         "payouts":null}
        """#
        let o = try JSONDecoder().decode(WalletOverview.self, from: Data(json.utf8))
        XCTAssertEqual(o.network, "bitcoin")
        XCTAssertFalse(NetworkInfo(o.network).isTest)
        XCTAssertEqual(NetworkInfo(o.network).short, "mainnet")
        XCTAssertEqual(o.launch?.maxBuySatsPerDay, 50_000)
        XCTAssertEqual(BuyLimits.limit(launch: o.launch, balanceCSats: o.cSats, feeBps: o.fees.purchaseFeeBps).maxSats, 49_000)
        XCTAssertTrue(NetworkInfo("signet").isTest)
    }

    func testWalletOverviewWithoutLaunch() throws {
        let json = #"{"connected":false,"network":"signet","cSats":null,"recent":[],"fees":{"purchaseFeeBps":null,"networkFeeBps":null},"topup":{"minSats":100,"maxSats":1000000},"launch":null,"classes":{},"models":[],"payouts":null}"#
        let o = try JSONDecoder().decode(WalletOverview.self, from: Data(json.utf8))
        XCTAssertNil(o.launch)
        XCTAssertNil(o.cSats)
    }

    func testBotsList() throws {
        let json = #"""
        {"machines":[{"agentId":"agent-1","machineName":"MAW-MB-02","online":true,"controls":"on","reportedAtMs":1}],
         "bots":[{"id":"b1","name":"Reviewer","role":"PR review","color":"#5aa9ff","status":"idle","enabled":true,"folderName":"repo",
                  "schedule":"","heartbeatMinutes":null,"maxRunsPerDay":10,"runsToday":2,"runCount":40,"budgetCSatsPerDay":null,"spentTodayCSats":1.5,
                  "compute":{"policy":"auto"},"triggers":[],"maxTriggerRunsPerHour":4,"pending":[{"callId":"c1","tool":"run_shell","detail":"npm test"}],
                  "queuedMessages":0,"machine":{"agentId":"agent-1","machineName":"MAW-MB-02","online":true,"controls":"on","reportedAtMs":1}}]}
        """#
        let r = try JSONDecoder().decode(BotsListResponse.self, from: Data(json.utf8))
        XCTAssertEqual(r.bots.first?.botId, "b1")
        XCTAssertEqual(r.bots.first?.machine?.canControl, true)
        XCTAssertEqual(r.bots.first?.pending?.first?.detail, "npm test")
        XCTAssertEqual(BotsFormat.status(r.bots[0]), "Idle")
        XCTAssertFalse(r.bots[0].isPaused)
    }

    func testPurchasePolicyIsSafeByDefault() {
        XCTAssertEqual(PurchaseMode(rawValue: "") ?? .none, .none)
        XCTAssertEqual(PurchasePolicy.effective(mode: .linkOutUS, storefrontCountry: "USA"), .linkOutUS)
        XCTAssertEqual(PurchasePolicy.effective(mode: .linkOutUS, storefrontCountry: "GBR"), .none)
        XCTAssertEqual(PurchasePolicy.effective(mode: .linkOutUS, storefrontCountry: nil), .none)
        XCTAssertEqual(PurchasePolicy.effective(mode: .none, storefrontCountry: "USA"), .none)
    }

    func testDoneEventCarriesUsageCalls() {
        let line = #"data: {"done":true,"compute":"Network · best fit","cSatsSpent":3.4,"usage":{"cSats":3.4,"where":"Network · best fit","calls":[{"cSats":3.4,"model":"network/qwen3-coder:30b","served":{"label":"m1","own":false,"computeClass":"gpu","tier":null,"hardware":"Datacenter GPU (x)","gpu":"2× NVIDIA A16","region":"us-central","city":"Chicago","country":"US","promptTokens":24800,"promptMs":81000,"outputTokens":312,"genMs":6500}}]}}"#
        guard case let .done(cSats, compute, calls, _)? = PortalChatParser.events(fromLine: line).first else { return XCTFail("no done") }
        XCTAssertEqual(cSats, 3.4)
        XCTAssertEqual(compute, "Network · best fit")
        XCTAssertEqual(ServedFormatter.servedLine(calls), "qwen3-coder:30b · Datacenter GPU 2×A16 · Chicago · read 24.8k tok in 81 s · wrote 312 tok in 6.5 s · 3.4 cSats")
    }

    func testWithdrawSteps() throws {
        func w(_ json: String) throws -> WithdrawResponse { try JSONDecoder().decode(WithdrawResponse.self, from: Data(json.utf8)) }
        XCTAssertEqual(WithdrawStep.classify(status: 403, response: try w(#"{"error":"two_factor_required","detail":"Enter the code from your authenticator app (or a recovery code) to continue.","methods":["totp","passkey"]}"#)),
                       .twoFactorCode("Enter the code from your authenticator app (or a recovery code) to continue."))
        XCTAssertEqual(WithdrawStep.classify(status: 403, response: try w(#"{"error":"two_factor_required","detail":"Confirm with your passkey to continue.","methods":["passkey"]}"#)), .passkeyOnWeb)
        XCTAssertEqual(WithdrawStep.classify(status: 423, response: try w(#"{"ok":false,"code":"payout_destination_cooling_off","unlocksAtMs":1,"detail":"A new payout address was added."}"#)), .held("A new payout address was added."))
        XCTAssertEqual(WithdrawStep.classify(status: 202, response: try w(#"{"verificationRequired":true,"challengeId":"c1","amountMsat":1000}"#)), .other)
    }

    func testBotsListWithPendingAndNewBotBody() throws {
        let json = ##"{"machines":[],"bots":[],"pending":[{"requestId":"req-12345678","botId":"web-1","name":"Docs","role":"","color":"#6e56cf","state":"waiting","target":null,"machineName":null,"createdAtMs":1}],"targets":[{"agentId":"a1","machineName":"Mac","online":true,"canCreate":true}],"canCreate":true}"##
        let r = try JSONDecoder().decode(BotsListResponse.self, from: Data(json.utf8))
        XCTAssertEqual(r.pending?.first.map(BotsFormat.pendingState), "Waiting for a computer to come online")
        XCTAssertEqual(r.targets?.first?.agentId, "a1")
        let body = try JSONSerialization.jsonObject(with: JSONEncoder().encode(NewBotRequest(requestId: "req-12345678", agentId: nil, bot: .init(name: "Docs", role: "", instructions: "")))) as? [String: Any]
        XCTAssertTrue(body?["agentId"] is NSNull)
        XCTAssertEqual((body?["bot"] as? [String: Any])?["name"] as? String, "Docs")
    }

    // MARK: Wallet activity (docs/wallet-activity.md)

    private let activityJSON = #"""
    {"connected":true,"network":"bitcoin","cSats":3294.84,"recent":[],"fees":{"purchaseFeeBps":0,"networkFeeBps":500},
     "topup":{"minSats":100,"maxSats":1000000},"launch":null,"classes":{"cpu":{"label":"CPU","cSatsPerSecondBaseTier":0.011},"gpu":{"label":"GPU","cSatsPerSecondBaseTier":0.2}},"models":[],"payouts":null,
     "planCSats":1000,"boughtCSats":2294.84,"workspaceCSatsPerHour":48,
     "items":[
      {"id":"task:t1","kind":"model_call","type":"spend","cSats":9.421,"reason":"inference_reserve:t1","atMs":1700000000000,"rows":2,"taskId":"t1",
       "setAsideCSats":36.449,"returnedCSats":27.028,"origin":{"kind":"chat","id":"c1","title":"BTIG proposal"},"model":"qwen3.5:9b","computeClass":"gpu",
       "where":{"label":"lin-•••3f2a","own":false,"hardware":"GPU (gpu.a16)","region":"ord","city":"Chicago"},"promptTokens":1200,"outputTokens":300,"cachedPromptTokens":800,"durationMs":4200,"basis":"tokens"},
      {"id":"task:t2","kind":"model_call","type":"spend","cSats":36.449,"reason":"inference_reserve:t2","atMs":1700000001000,"rows":1,"status":"in_progress","setAsideCSats":36.449,"origin":{"kind":"helper","id":"h1","title":"fix tests","parentId":"c2","encrypted":true}},
      {"id":"tx:w","kind":"web_search","type":"spend","cSats":0.5,"reason":"tool:web_search","atMs":1700000002000,"rows":1,"origin":{"kind":"chat","id":"c1","title":"BTIG proposal"}},
      {"id":"tx:e","kind":"entry","type":"earn","cSats":2,"reason":"compute_contribution:x","atMs":1700000003000,"rows":1},
      {"id":"bad","kind":"model_call"}
     ]}
    """#

    func testWalletOverviewDecodesActivityItemsAndPlan() throws {
        let o = try JSONDecoder().decode(WalletOverview.self, from: Data(activityJSON.utf8))
        XCTAssertEqual(o.activity?.count, 4, "an item that doesn't decode is skipped, not fatal")
        XCTAssertEqual(o.planCSats, 1000)
        XCTAssertEqual(o.boughtCSats, 2294.84)
        XCTAssertEqual(o.workspaceCSatsPerHour, 48)
        let call = o.activity![0]
        XCTAssertEqual(WalletActivity.title(call), "Model call")
        XCTAssertEqual(WalletActivity.secondary(call), "BTIG proposal · qwen3.5:9b · GPU")
        XCTAssertEqual(WalletActivity.amount(call), "−9.421")
        let d = Dictionary(uniqueKeysWithValues: WalletActivity.details(call))
        XCTAssertEqual(d["Set aside"], "36.449 cSats")
        XCTAssertEqual(d["Returned"], "27.028 cSats")
        XCTAssertEqual(d["Ran on"], "lin-•••3f2a · Chicago")
        XCTAssertEqual(d["Compute"], "GPU (gpu.a16)")
        XCTAssertEqual(d["Priced"], "by tokens")
        XCTAssertEqual(d["Tokens"], "1,200 in · 300 out · 800 cached")
        // The same rows and order as the web and desktop.
        XCTAssertEqual(WalletActivity.details(call).map(\.0), ["Used by", "Kind", "Model", "Compute", "Ran on", "Tokens", "Time", "Priced", "Set aside", "Returned"])
        XCTAssertNotNil(d["Tokens"]?.range(of: "cached"))
        XCTAssertEqual(WalletActivity.title(o.activity![2]), "Web search")
    }

    func testOlderPortalWithoutItemsFallsBack() throws {
        let json = #"{"connected":false,"network":"signet","cSats":null,"recent":[],"fees":{"purchaseFeeBps":null,"networkFeeBps":null},"topup":{"minSats":100,"maxSats":1000000},"launch":null,"classes":{},"models":[],"payouts":null}"#
        let o = try JSONDecoder().decode(WalletOverview.self, from: Data(json.utf8))
        XCTAssertNil(o.activity)
        XCTAssertNil(o.planCSats)
    }

    func testInProgressAndEncryptedHelper() throws {
        let o = try JSONDecoder().decode(WalletOverview.self, from: Data(activityJSON.utf8))
        let helper = o.activity![1]
        XCTAssertEqual(WalletActivity.amount(helper), "in progress (set aside 36.45)")
        // An encrypted chat's helper shows no task name and no chat title.
        XCTAssertEqual(WalletActivity.originTitle(helper.origin), "Helper of Encrypted chat")
        XCTAssertEqual(WalletActivity.kindLabel(helper.origin), "Helper")
        XCTAssertEqual(WalletActivity.originTitle(.init(kind: "chat", id: "x", title: nil, machine: nil, parentId: nil, parentTitle: nil, encrypted: true)), "Encrypted chat")
        // Never a machine's name.
        XCTAssertEqual(WalletActivity.kindLabel(.init(kind: "code", id: "s", title: "T", machine: "Mac Studio", parentId: nil, parentTitle: nil, encrypted: nil)), "Code")
        XCTAssertEqual(WalletActivity.originTitle(.init(kind: "code", id: "s", title: nil, machine: "Mac Studio", parentId: nil, parentTitle: nil, encrypted: nil)), "Code")
    }

    private func bitCall(_ i: Int, atMs: Double? = nil, extra: String = "") throws -> WalletActivityItem {
        let json = """
        {"id":"task:b\(i)","kind":"model_call","type":"spend","cSats":1.5,"reason":"inference_reserve","atMs":\(atMs ?? Double(100_000 - i * 5_000)),"rows":2,
         "setAsideCSats":2,"returnedCSats":0.5,"origin":{"kind":"bit","id":"bit-h","title":"Harry"},"model":"deepseek-v4","computeClass":"cloud",
         "where":{"label":"cld-1a","own":false,"hardware":"Cloud (hosted API) (cloud)"},"promptTokens":1000,"outputTokens":100,
         "routing":"routed to deepseek-v4 on cloud because agentic (cloud overflow: no machine free)","routingWhy":"Picked for agent work; no machine free"\(extra)}
        """
        return try JSONDecoder().decode(WalletActivityItem.self, from: Data(json.utf8))
    }

    func testRunsFoldABitsModelCalls() throws {
        let o = try JSONDecoder().decode(WalletOverview.self, from: Data(activityJSON.utf8))
        let chat = o.activity![0]
        let items = [try bitCall(0), try bitCall(1), try bitCall(2), try bitCall(3, atMs: -200_000)] + [chat]
        let rows = WalletActivity.foldRuns(items)
        XCTAssertEqual(rows.count, 3)
        guard case .run(let run) = rows[1] else { return XCTFail("the Bit's calls are one row") }
        XCTAssertEqual(WalletActivity.runTitle(run), "Harry")
        XCTAssertEqual(WalletActivity.runSecondary(run), "3 model calls · deepseek-v4 · Bit")
        XCTAssertEqual(WalletActivity.runAmount(run), "−4.5")
        XCTAssertEqual(run.atMs, 90_000, "dated by its first call")
        XCTAssertEqual(run.items.map(\.id), ["task:b0", "task:b1", "task:b2"])
        XCTAssertEqual(WalletActivity.runDetails(run).map(\.0), ["Calls", "Tokens", "Set aside", "Returned", "Net"])
        XCTAssertEqual(Dictionary(uniqueKeysWithValues: WalletActivity.runDetails(run))["Tokens"], "3,000 in · 300 out")
        // A cloud call names its hardware once, and Auto in a few words.
        let d = Dictionary(uniqueKeysWithValues: WalletActivity.details(run.items[0]))
        XCTAssertEqual(d["Compute"], "Cloud (hosted API)")
        XCTAssertEqual(d["Auto"], "Picked for agent work; no machine free")
        // A running call stays its own row.
        let mixed = WalletActivity.foldRuns([try bitCall(0, extra: #","status":"in_progress""#), try bitCall(1)])
        XCTAssertEqual(mixed.count, 2)
    }

    func testGroupingAndEarningsFilter() throws {
        let o = try JSONDecoder().decode(WalletOverview.self, from: Data(activityJSON.utf8))
        let visible = WalletActivity.visible(o.activity!, earningsInApp: false)
        XCTAssertEqual(visible.count, 3, "host earnings hidden when the build doesn't show them")
        let groups = WalletActivity.groups(visible)
        XCTAssertEqual(groups.first?.title, "BTIG proposal")
        XCTAssertEqual(groups.first?.count, 2)
        XCTAssertEqual(groups.first.map(WalletActivity.groupLine), "2 calls · 9.92 cSats")
    }

    func testUsagePeriodAndPlanHours() throws {
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = TimeZone(identifier: "UTC")!
        let now = Date(timeIntervalSince1970: 1_764_500_000)
        let monthStart = WalletActivity.periodStart(plan: nil, now: now, calendar: cal)
        XCTAssertEqual(cal.component(.day, from: monthStart), 1)
        let plan = try JSONDecoder().decode(WalletPlanState.self, from: Data(#"{"enabled":true,"current":{"tier":"pro","cycle":"monthly","termEndMs":1765900000000}}"#.utf8))
        let planStart = WalletActivity.periodStart(plan: plan, now: now, calendar: cal)
        XCTAssertEqual(planStart.timeIntervalSince1970, cal.date(byAdding: .month, value: -1, to: Date(timeIntervalSince1970: 1_765_900_000))!.timeIntervalSince1970)
        XCTAssertEqual(WalletActivity.hours(36, cSatsPerSecond: 0.01)!, 1, accuracy: 0.0001)
        XCTAssertNil(WalletActivity.hours(36, cSatsPerSecond: nil))
        let spend = try JSONDecoder().decode(WalletSpend.self, from: Data(#"{"sinceMs":1,"untilMs":2,"totalCSats":10,"categories":[{"key":"gpu","cSats":7,"pct":70,"count":3},{"key":"workspace","cSats":3,"pct":30,"count":1}]}"#.utf8))
        XCTAssertEqual(spend.categories?.map { WalletActivity.categoryLabel($0.key) }, ["GPU", "Cloud workspace time"])
    }

    // docs/plans-design.md step 5: the Wallet's Plan card (the portal's GET /portal/api/plans).
    func testPlanCardFromPlansAPI() throws {
        let json = #"{"enabled":true,"btcUsd":59368,"current":{"tier":"pro","label":"Pro","cycle":"monthly","termEndMs":1798675200000,"inGrace":false,"graceEndsMs":null,"next":null,"autoRenew":true,"pendingChange":null,"perks":{}},"allowance":{"planCSats":30000,"boughtCSats":5,"nextPlanExpiry":null,"monthCSats":35000,"monthEndMs":1798675200000},"notice":null,"pending":[]}"#
        let plan = try JSONDecoder().decode(WalletPlanState.self, from: Data(json.utf8))
        let card = try XCTUnwrap(WalletPlanCard.make(plan))
        XCTAssertEqual(card.title, "Pro · monthly")
        XCTAssertEqual(card.dateLine, "Renews on 2026-12-31")
        XCTAssertEqual(card.autoRenew, true)
        XCTAssertEqual(card.month, .init(usedCSats: 5_000, leftCSats: 30_000, monthCSats: 35_000, usedShare: 5_000.0 / 35_000, resetsOn: "2026-12-31"))
        // The Usage period follows the plan's month when the portal states it.
        XCTAssertEqual(WalletActivity.periodStart(plan: plan, now: Date(timeIntervalSince1970: 1_797_000_000)).timeIntervalSince1970,
                       Calendar.current.date(byAdding: .month, value: -1, to: Date(timeIntervalSince1970: 1_798_675_200))!.timeIntervalSince1970)
    }

    func testPlanCardStates() throws {
        func card(_ current: String, allowance: String = "null") throws -> WalletPlanCard? {
            WalletPlanCard.make(try JSONDecoder().decode(WalletPlanState.self, from: Data(#"{"enabled":true,"current":\#(current),"allowance":\#(allowance)}"#.utf8)))
        }
        // Rollover is spent first, so this month's allowance is untouched while it lasts.
        let rollover = try card(#"{"tier":"max","cycle":"annual","termEndMs":1801353600000,"autoRenew":false}"#, allowance: #"{"planCSats":50000,"monthCSats":35000}"#)
        XCTAssertEqual(rollover?.title, "Max · annual")
        XCTAssertEqual(rollover?.dateLine, "Ends on 2027-01-31")
        XCTAssertEqual(rollover?.month?.usedCSats, 0)
        XCTAssertEqual(rollover?.month?.leftCSats, 35_000)
        let grace = try card(#"{"tier":"pro","cycle":"monthly","termEndMs":1798675200000,"inGrace":true,"graceEndsMs":1798934400000}"#)
        XCTAssertEqual(grace?.dateLine, "Ended; renew by 2027-01-03")
        let change = try card(#"{"tier":"pro","cycle":"monthly","termEndMs":1798675200000,"autoRenew":true,"pendingChange":{"tier":"free","cycle":"monthly"}}"#)
        XCTAssertEqual(change?.dateLine, "Ends on 2026-12-31")
        XCTAssertEqual(change?.changeLine, "Changes to Free at the renewal")
        let free = try card(#"{"tier":"free","label":"Free","cycle":null,"termEndMs":null}"#, allowance: #"{"planCSats":0}"#)
        XCTAssertEqual(free, WalletPlanCard(title: "Free", dateLine: nil, autoRenew: nil, changeLine: nil, month: nil))
        // Plans off, or an older portal without the API: no card.
        XCTAssertNil(WalletPlanCard.make(try JSONDecoder().decode(WalletPlanState.self, from: Data(#"{"enabled":false,"current":{"tier":"free"}}"#.utf8))))
        XCTAssertNil(WalletPlanCard.make(nil))
    }

    /// The app never sells plans; the web link is hidden on App Store installs unless a build allows it.
    func testPlansWebLinkIsHiddenOnAppStoreByDefault() {
        XCTAssertEqual(PlansWebLink(rawValue: "") ?? .beta, .beta)
        XCTAssertFalse(PlansWebLink.allowed(.beta, isBeta: false, storefrontCountry: "USA"))
        XCTAssertTrue(PlansWebLink.allowed(.beta, isBeta: true, storefrontCountry: nil))
        XCTAssertFalse(PlansWebLink.allowed(.off, isBeta: true, storefrontCountry: "USA"))
        XCTAssertTrue(PlansWebLink.allowed(.linkOutUS, isBeta: false, storefrontCountry: "USA"))
        XCTAssertFalse(PlansWebLink.allowed(.linkOutUS, isBeta: false, storefrontCountry: "GBR"))
        XCTAssertTrue(PlansWebLink.allowed(.on, isBeta: false, storefrontCountry: nil))
    }
}
