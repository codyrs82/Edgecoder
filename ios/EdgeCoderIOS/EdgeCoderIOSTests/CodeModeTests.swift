import Combine
import XCTest

/// PR5 Code mode: decoding the portal's and the Mac's answers, error wording, the drawer's
/// grouping, and the unified diff.
@MainActor
final class CodeModeTests: XCTestCase {
    private func decode<T: Decodable>(_ type: T.Type, _ json: String) throws -> T {
        try JSONDecoder().decode(T.self, from: Data(json.utf8))
    }

    // MARK: - Machines

    func testDecodesTheMachineFixture() throws {
        let machines = try decode(CodeMachinesResponse.self, CodeFixture.machinesJSON).machines
        XCTAssertEqual(machines.map(\.name), ["Cody's MacBook Pro", "Mac Studio", "Mac mini", "MacBook Air"])
        let mbp = machines[0]
        XCTAssertEqual(mbp.agentId, "agent-mbp-7f3a")
        XCTAssertEqual(mbp.availability, .ready)
        XCTAssertTrue(mbp.canDrive)
        XCTAssertEqual(mbp.projects.count, 3)
        XCTAssertEqual(mbp.projects[0].branch, "ios-code-mode")
        XCTAssertNil(mbp.projects[2].branch)
        XCTAssertEqual(mbp.sessions.count, 3)
        XCTAssertEqual(mbp.sessions[0].status, .waiting)
        XCTAssertEqual(mbp.sessions[0].pendingApprovals, 1)
        XCTAssertEqual(mbp.sessions[0].startedFrom, "phone")
        XCTAssertEqual(mbp.sessions[0].statusLine, "Waiting for you · 1 approval waiting")
        XCTAssertEqual(machines[1].availability, .viewOnly)
        XCTAssertFalse(machines[1].canDrive)
        XCTAssertTrue(machines[1].canRead)
        XCTAssertEqual(machines[2].availability, .off)
        XCTAssertEqual(machines[3].availability, .offline, "offline wins over controls: on")
        XCTAssertNil(machines[3].updatedAtMs)
    }

    func testMachinesDecodeLeniently() throws {
        let json = #"""
        {"machines":[
          {"agentId":"a1","online":true,"controls":"sideways","projects":[{"name":"no id"}, {"projectId":"p1"}],
           "sessions":[{"sessionId":"s1","status":"thinking","title":""}, {"title":"no id"}], "extra":{"x":1}},
          {"name":"no agent id"},
          "garbage"
        ]}
        """#
        let machines = try decode(CodeMachinesResponse.self, json).machines
        XCTAssertEqual(machines.count, 1, "items that don't decode are skipped")
        let m = machines[0]
        XCTAssertEqual(m.name, "Computer")
        XCTAssertEqual(m.controls, .off, "an unknown controls value is treated as off")
        XCTAssertEqual(m.projects.map(\.projectId), ["p1"])
        XCTAssertEqual(m.sessions.count, 1)
        XCTAssertEqual(m.sessions[0].status, .idle)
        XCTAssertEqual(m.sessions[0].title, "Untitled session")
        XCTAssertEqual(m.sessions[0].startedFrom, "mac")
        XCTAssertTrue(try decode(CodeMachinesResponse.self, "{}").machines.isEmpty)
    }

    func testMachineHints() {
        let off = CodeMachine(agentId: "a", name: "A", online: true, controls: .off)
        let view = CodeMachine(agentId: "b", name: "B", online: true, controls: .view)
        let gone = CodeMachine(agentId: "c", name: "C", online: false, controls: .on)
        let on = CodeMachine(agentId: "d", name: "D", online: true, controls: .on)
        XCTAssertEqual(CodeMachineCopy.status(off), "Off")
        XCTAssertEqual(CodeMachineCopy.status(view), "View only")
        XCTAssertEqual(CodeMachineCopy.status(gone), "Away")
        XCTAssertTrue(CodeMachineCopy.hint(off)!.contains("Code from your phone"))
        XCTAssertTrue(CodeMachineCopy.hint(view)!.contains("Code from your phone"))
        XCTAssertNil(CodeMachineCopy.hint(on))
    }

    // MARK: - Snapshot

    func testDecodesTheSnapshotFixture() throws {
        let s = try decode(CodeSessionSnapshot.self, CodeFixture.snapshotJSON)
        XCTAssertEqual(s.session.title, "Fix flaky wallet test")
        XCTAssertEqual(s.session.projectName, "Edgecoder")
        XCTAssertEqual(s.session.mode, "ask")
        XCTAssertEqual(s.seq, 42)
        XCTAssertEqual(s.status, .waiting, "a pending approval means waiting")
        XCTAssertEqual(s.running?.steps.count, 3)
        XCTAssertEqual(s.running?.steps.last?.status, "pending")
        XCTAssertEqual(s.pending.count, 1)
        let p = s.pending[0]
        XCTAssertEqual(p.callId, "call_9")
        XCTAssertEqual(p.tool, "run_shell")
        XCTAssertTrue(p.approvable)
        XCTAssertEqual(p.fullText, "npm test -- src/wallet/ledger.test.ts --reporter=verbose", "the card shows the whole command")
        XCTAssertEqual(s.tail.map(\.role), ["note", "user", "assistant", "user"])
        let reply = s.tail[2]
        XCTAssertEqual(reply.steps.map(\.tool), ["grep", "read_file", "edit_file"])
        XCTAssertEqual(reply.changedFiles, ["<project>/src/wallet/ledger.test.ts"])
        XCTAssertEqual(s.lastTurnId, "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d")
        XCTAssertFalse(s.awaitingPlanApproval)
    }

    func testSnapshotStatusAndPlanApproval() throws {
        let idlePlan = #"""
        {"session":{"id":"s","mode":"plan","running":false},"running":null,"pending":[],"tail":[
          {"id":"1","role":"user","content":"plan it"},
          {"id":"2","role":"assistant","content":"1. do x","plan":true,"turnId":"t1"}]}
        """#
        let s = try decode(CodeSessionSnapshot.self, idlePlan)
        XCTAssertEqual(s.status, .idle)
        XCTAssertTrue(s.awaitingPlanApproval)
        XCTAssertTrue(s.queue.isEmpty)

        let running = #"{"session":{"running":true},"tail":[{"id":"1","role":"assistant","turnId":"t1","undone":true}]}"#
        let r = try decode(CodeSessionSnapshot.self, running)
        XCTAssertEqual(r.status, .running)
        XCTAssertNil(r.lastTurnId, "an undone turn isn't undone again")
        XCTAssertEqual(r.session.title, "Untitled session")
    }

    // MARK: - A reply's work (one line, the answer full size)

    func testReplyNotesFoldAndTheAnswerStaysFull() throws {
        let json = #"""
        {"session":{"running":true},"running":{"turnId":"t2","text":"Let me look:\n\nLet me re-read b.swift:","answerAt":12,
          "steps":[{"tool":"read_file","detail":"a.swift","status":"ok"}]},"pending":[],"tail":[
          {"id":"1","role":"user","content":"where?","at":1000},
          {"id":"2","role":"assistant","content":"Let me search:\n\nLet me read a.swift:\n\nIt's in a.swift.","answerAt":36,"at":131000,
           "steps":[{"tool":"search_files","detail":"Tab","status":"ok"},{"tool":"read_file","detail":"a.swift","status":"ok"},
                    {"tool":"edit_file","detail":"a.swift","status":"ok"},{"tool":"read_file","detail":"gone.swift","status":"error"}]},
          {"id":"3","role":"assistant","content":"Older Mac: all of it is the answer."}]}
        """#
        let s = try decode(CodeSessionSnapshot.self, json)
        let done = s.tail[1].parts
        XCTAssertEqual(done.notes, "Let me search:\n\nLet me read a.swift:")
        XCTAssertEqual(done.answer.trimmingCharacters(in: .whitespacesAndNewlines), "It's in a.swift.")
        XCTAssertEqual(s.tail[2].parts.answer, "Older Mac: all of it is the answer.")
        XCTAssertEqual(s.tail[2].parts.notes, "")
        // Edits and failures stay in view.
        XCTAssertEqual(s.tail[1].steps.filter(CodeWork.keptOut).map(\.detail), ["a.swift", "gone.swift"])
        let seconds = CodeWork.turnSeconds(s.tail, 1)
        XCTAssertEqual(seconds, 130)
        XCTAssertEqual(CodeWork.line(steps: s.tail[1].steps, running: false, seconds: seconds),
                       "Worked for 2m 10s \u{00B7} read 2 files, searched 1 time, edited 1 file, 1 failed")
        XCTAssertEqual(CodeWork.line(steps: s.tail[1].steps, running: false), "Read 2 files, searched 1 time, edited 1 file, 1 failed")

        // Running: the trailing note before the next step is the live line, not the answer.
        let run = try XCTUnwrap(s.running).parts
        XCTAssertEqual(run.answer, "")
        XCTAssertEqual(run.live, "Let me re-read b.swift:")
        XCTAssertEqual(CodeWork.line(steps: s.running!.steps, running: true), "Working\u{2026} \u{00B7} read 1 file")
        XCTAssertEqual(CodeWork.duration(45), "45s")
        XCTAssertEqual(CodeWork.duration(3_900), "1h 5m")
    }

    func testApprovalTooLongForThePhone() throws {
        let json = #"{"callId":"c1","tool":"run_shell","detail":"long","command":"echo …","approvable":false,"message":"This command is too long to check on the phone. Approve it on the Mac."}"#
        let a = try decode(CodeApproval.self, json)
        XCTAssertFalse(a.approvable)
        XCTAssertEqual(a.message, "This command is too long to check on the phone. Approve it on the Mac.")
        let edit = try decode(CodeApproval.self, #"{"callId":"c2","tool":"edit_file","detail":"<project>/a.ts"}"#)
        XCTAssertEqual(edit.fullText, "<project>/a.ts")
        XCTAssertFalse(edit.approvable, "missing approvable: approve on the Mac")
    }

    // MARK: - Changes and the diff

    func testDecodesTheChangesFixture() throws {
        let c = try decode(CodeChanges.self, CodeFixture.changesJSON)
        XCTAssertEqual(c.total, 2)
        XCTAssertFalse(c.truncated)
        XCTAssertEqual(c.items.map(\.kind), ["Modified", "Added"])
        XCTAssertNil(c.items[1].before)
        XCTAssertFalse(c.items[0].cut)
    }

    func testUnifiedDiffOfAnEdit() {
        let before = "a\nb\nc\nd\ne\nf\ng\nh\n"
        let after = "a\nb\nc\nD\ne\nf\ng\nh\ni\n"
        let lines = UnifiedDiff.diff(before: before, after: after, context: 1)
        XCTAssertEqual(lines.map(\.rendered), [
            "@@ -3,3 +3,3 @@", " c", "-d", "+D", " e",
            "@@ -8,1 +8,2 @@", " h", "+i",
        ])
        let counts = UnifiedDiff.counts(lines)
        XCTAssertEqual(counts.added, 2)
        XCTAssertEqual(counts.removed, 1)
        XCTAssertEqual(lines[2].old, 4)
        XCTAssertNil(lines[2].new)
        XCTAssertEqual(lines[3].new, 4)
    }

    func testUnifiedDiffOfANewAndADeletedFile() {
        let added = UnifiedDiff.diff(before: nil, after: "x\ny\n")
        XCTAssertEqual(added.map(\.rendered), ["@@ -0,0 +1,2 @@", "+x", "+y"])
        let deleted = UnifiedDiff.diff(before: "x\n", after: nil)
        XCTAssertEqual(deleted.map(\.rendered), ["@@ -1,1 +0,0 @@", "-x"])
        XCTAssertTrue(UnifiedDiff.diff(before: "same\n", after: "same\n").isEmpty)
    }

    func testUnifiedDiffOfTheFixtureFile() throws {
        let file = try decode(CodeChanges.self, CodeFixture.changesJSON).items[0]
        let lines = UnifiedDiff.diff(before: file.before, after: file.after)
        let counts = UnifiedDiff.counts(lines)
        XCTAssertEqual(counts.added, 4)
        XCTAssertEqual(counts.removed, 1)
        XCTAssertEqual(lines.first?.kind, .hunk)
    }

    // MARK: - Command results and errors

    func testCommandOutcomeUnwrapsTheMacsData() throws {
        let done = try decode(CodeCommandState.self, #"{"status":"done","result":{"status":"done","data":{"sessionId":"s9"}}}"#)
        let created = try done.outcome().get().decode(CodeCreated.self)
        XCTAssertEqual(created.sessionId, "s9")

        let bare = try decode(CodeCommandState.self, #"{"status":"done","result":{"sessionId":"s8"}}"#)
        XCTAssertEqual(try bare.outcome().get().decode(CodeCreated.self).sessionId, "s8", "a portal that passes only data through")

        let refused = try decode(CodeCommandState.self, #"{"status":"done","result":{"status":"refused","error":"auto_on_mac","message":"Auto mode is turned on from the Mac."}}"#)
        XCTAssertEqual(refused.outcome().failureValue?.sentence, "Auto mode is turned on from the Mac.")

        let failed = try decode(CodeCommandState.self, #"{"status":"failed","error":"approve_on_mac"}"#)
        XCTAssertEqual(failed.outcome().failureValue?.sentence, "This command is too long to check on the phone. Approve it on the Mac.")

        let failedRelay = try decode(CodeCommandState.self, #"{"status":"failed","error":"relay_off"}"#)
        XCTAssertEqual(failedRelay.outcome().failureValue, .relayOff)

        let unreachable = try decode(CodeCommandState.self, #"{"status":"failed","error":"provider_unreachable"}"#)
        XCTAssertTrue(unreachable.outcome().failureValue!.sentence.contains("isn't answering"))

        let expired = try decode(CodeCommandState.self, #"{"status":"expired"}"#)
        XCTAssertEqual(expired.outcome().failureValue, .expired)
        XCTAssertFalse(try decode(CodeCommandState.self, #"{"status":"pending"}"#).isFinished)
    }

    func testErrorCodesMapToPlainSentences() {
        XCTAssertEqual(CodeError.from(code: "agent_not_connected", message: nil, status: 409), .offline)
        XCTAssertEqual(CodeError.from(code: "relay_off", message: nil, status: 409), .relayOff)
        XCTAssertEqual(CodeError.from(code: "view_only", message: nil, status: 409), .viewOnly)
        XCTAssertEqual(CodeError.from(code: "rate_limited", message: nil, status: 429), .rateLimited)
        XCTAssertEqual(CodeError.from(code: "not_your_machine", message: nil, status: 403), .notYourMachine)
        XCTAssertEqual(CodeError.from(code: nil, message: nil, status: 401), .signedOut)
        XCTAssertEqual(CodeError.from(code: "unknown_command", message: nil, status: 404), .expired)
        XCTAssertEqual(CodeError.from(code: nil, message: nil, status: 429), .rateLimited, "the status alone is enough")

        XCTAssertEqual(CodeError.offline.sentence, "That computer is away; this can run once it's back online.")
        XCTAssertEqual(CodeError.relayOff.sentence, "Code from your phone looks off on this computer, or it just reconnected. Try again in a minute, or turn on 'Code from your phone' in the EdgeCoder desktop app.")
        XCTAssertTrue(CodeError.viewOnly.sentence.contains("View only"))
        XCTAssertTrue(CodeError.rateLimited.sentence.contains("Wait a few seconds"))
        XCTAssertEqual(CodeError.notYourMachine.sentence, "That computer belongs to another account.")
        XCTAssertTrue(CodeError.expired.sentence.contains("Try again"))
    }

    func testAServerMessageIsPreferredExceptForRelayOff() {
        let e = CodeError.from(code: "view_only", message: "This Mac is set to view only.", status: 409)
        XCTAssertEqual(e.kind, .viewOnly)
        XCTAssertEqual(e.sentence, "This Mac is set to view only.")
        let relay = CodeError.from(code: "relay_off", message: "relay is off", status: 409)
        XCTAssertEqual(relay, .relayOff, "a just-restarted coordinator says relay_off for a Mac that is on")
        XCTAssertEqual(CodeError.from(code: "rate_limited", message: "  ", status: 429), .rateLimited, "a blank message is ignored")
    }

    func testPortalErrorBodies() {
        let body = Data(#"{"error":"view_only","message":null}"#.utf8)
        XCTAssertEqual(PortalCodeBackend.error(status: 409, data: body), .viewOnly)
        XCTAssertEqual(PortalCodeBackend.error(status: 409, data: Data("not json".utf8)), .offline)
        XCTAssertEqual(PortalCodeBackend.error(status: 401, data: Data()), .signedOut)
    }

    // MARK: - Modes and session allowances

    func testModeLabels() {
        XCTAssertEqual(CodeMode.allCases.map(\.label), ["Manual", "Accept edits", "Plan", "Auto", "Full access"])
        XCTAssertEqual(CodeMode.allCases.map(\.rawValue), ["ask", "auto-edits", "plan", "auto", "full"], "raw values unchanged")
        XCTAssertEqual(CodeMode.basic, [.ask, .autoEdits, .plan])
        XCTAssertEqual(CodeMode.choices(remoteModes: false), [.ask, .autoEdits, .plan], "an older Mac: no Auto or Full access")
        XCTAssertEqual(CodeMode.choices(remoteModes: true), CodeMode.allCases)
        XCTAssertEqual(CodeMode.label(for: "ask"), "Manual")
        // The session's own setting, not the Mac's (owner, 2026-12-02): no "(set on the Mac)".
        XCTAssertEqual(CodeMode.label(for: "auto"), "Auto")
        XCTAssertEqual(CodeMode.label(for: "full"), "Full access")
        XCTAssertEqual(CodeMode.label(for: "auto", remoteModes: true), "Auto")
        XCTAssertEqual(CodeMode.label(for: "full", remoteModes: true), "Full access")
        XCTAssertEqual(CodeMode.label(for: "weird"), "Weird")
    }

    func testSnapshotFixtureCarriesRemoteModesAndAllowances() throws {
        let s = try decode(CodeSessionSnapshot.self, CodeFixture.snapshotJSON)
        XCTAssertTrue(s.session.remoteModes)
        XCTAssertEqual(s.session.allowances, ["edits inside the project"])
        XCTAssertEqual(s.session.allowancesLine, "Allowed this session: edits inside the project")
        XCTAssertEqual(s.session.modeLabel, "Manual")
        XCTAssertEqual(s.pending[0].allowSession, "npm test commands")
        XCTAssertEqual(s.pending[0].allowSessionCaption, "Also runs npm test commands without asking until this session ends.")
    }

    func testOlderMacSnapshotHasNoRemoteModes() throws {
        let json = #"{"session":{"id":"s","mode":"auto","allowances":"nope"},"pending":[{"callId":"c","tool":"run_shell","detail":"x","approvable":true,"allowSession":"  "}]}"#
        let s = try decode(CodeSessionSnapshot.self, json)
        XCTAssertFalse(s.session.remoteModes)
        XCTAssertTrue(s.session.allowances.isEmpty, "a malformed list is ignored")
        XCTAssertNil(s.session.allowancesLine)
        XCTAssertEqual(s.session.modeLabel, "Auto")
        XCTAssertNil(s.pending[0].allowSession, "a blank label offers no session button")
        XCTAssertNil(s.pending[0].allowSessionCaption)
    }

    func testMachineListSessionModes() throws {
        let mbp = try decode(CodeMachinesResponse.self, CodeFixture.machinesJSON).machines[0]
        XCTAssertEqual(mbp.sessions.map(\.mode), ["ask", "auto", "auto-edits"])
        XCTAssertEqual(mbp.sessions.map(\.modeLabel), ["Manual", "Auto", "Accept edits"])
        let studio = try decode(CodeMachinesResponse.self, CodeFixture.machinesJSON).machines[1]
        XCTAssertNil(studio.sessions[0].mode, "older portals send no mode")
        XCTAssertNil(studio.sessions[0].modeLabel)
    }

    func testApproveAndSettingsArgs() async throws {
        let fake = RecordingCodeBackend()
        let api = CodeAPI(backend: fake)
        try await api.approve(agentId: "a", sessionId: "s", callId: "c", approved: true)
        try await api.approve(agentId: "a", sessionId: "s", callId: "c", approved: true, forSession: true)
        try await api.approve(agentId: "a", sessionId: "s", callId: "c", approved: false, forSession: true)
        try await api.setMode(agentId: "a", sessionId: "s", mode: .auto)
        try await api.setMode(agentId: "a", sessionId: "s", mode: .full, confirmFull: true)
        try await api.setMode(agentId: "a", sessionId: "s", mode: .full)
        try await api.setMode(agentId: "a", sessionId: "s", mode: .plan, confirmFull: true)
        XCTAssertEqual(fake.calls.map(\.action), ["approve", "approve", "approve", "settings", "settings", "settings", "settings"])
        XCTAssertEqual(fake.calls[0].args, ["sessionId": .string("s"), "callId": .string("c"), "approved": .bool(true)], "plain Allow sends no scope")
        XCTAssertEqual(fake.calls[1].args, ["sessionId": .string("s"), "callId": .string("c"), "approved": .bool(true), "scope": .string("session")])
        XCTAssertNil(fake.calls[2].args["scope"], "a deny is never session-wide")
        XCTAssertEqual(fake.calls[3].args, ["sessionId": .string("s"), "mode": .string("auto")], "Auto needs no confirm")
        XCTAssertEqual(fake.calls[4].args, ["sessionId": .string("s"), "mode": .string("full"), "confirmFull": .bool(true)])
        XCTAssertNil(fake.calls[5].args["confirmFull"], "Full access without the confirm sends none")
        XCTAssertNil(fake.calls[6].args["confirmFull"], "only Full access carries confirmFull")
    }

    func testFullAccessConfirmCopy() {
        XCTAssertEqual(CodeMode.fullAccessConfirmTitle, "Turn on Full access?")
        XCTAssertTrue(CodeMode.fullAccessConfirmMessage.hasPrefix("Full access runs every command without asking, except hard refusals"))
        XCTAssertTrue(CodeMode.fullAccessConfirmMessage.hasSuffix("noted in the session with who turned it on."))
    }

    func testRemoteModeErrorsReadAsSentences() {
        XCTAssertEqual(CodeError.from(code: "confirm_full", message: nil).sentence, "Full access needs a confirmation. Pick it again and confirm.")
        XCTAssertEqual(CodeError.from(code: "not_owner", message: nil).sentence, "Only the session's owner can do that.")
        let tooOld = PortalCodeBackend.error(status: 409, data: Data(#"{"error":"update_mac"}"#.utf8))
        XCTAssertEqual(tooOld, .refused(code: "update_mac", message: nil), "update_mac is not 'offline' even with 409")
        XCTAssertTrue(tooOld.sentence.hasPrefix("Update the EdgeCoder app on this Mac"))
        let withMessage = PortalCodeBackend.error(status: 409, data: Data(#"{"error":"update_mac","message":"Update this Mac."}"#.utf8))
        XCTAssertEqual(withMessage.sentence, "Update this Mac.")
        // EC-01: a missing step-up (403) is the portal's sentence, not "another account".
        let stepUp = PortalCodeBackend.error(status: 403, data: Data(#"{"error":"step_up_required","message":"Confirm it's you."}"#.utf8))
        XCTAssertEqual(stepUp, .refused(code: "step_up_required", message: "Confirm it's you."))
        XCTAssertEqual(stepUp.sentence, "Confirm it's you.")
        let refused = CodeCommandState(status: "done", result: .object(["status": .string("refused"), "error": .string("not_owner")]))
        XCTAssertEqual(refused.outcome().failureValue?.sentence, "Only the session's owner can do that.")
    }

    // MARK: - Bots: Allow for this run

    func testBotPendingCallAllowRun() throws {
        let call = try decode(BotPendingCall.self, #"{"callId":"k1","tool":"run_shell","detail":"npm test","allowRun":"npm test commands"}"#)
        XCTAssertEqual(call.allowRun, "npm test commands")
        XCTAssertEqual(call.allowRunCaption, "Also runs npm test commands without asking until this run ends.")
        XCTAssertEqual(call.approveArgs(approved: true, forRun: true)["scope"] as? String, "run")
        XCTAssertNil(call.approveArgs(approved: true)["scope"], "plain Approve sends no scope")
        XCTAssertNil(call.approveArgs(approved: false, forRun: true)["scope"])
        let old = try decode(BotPendingCall.self, #"{"callId":"k2","tool":"run_shell","detail":"x"}"#)
        XCTAssertNil(old.allowRun)
        XCTAssertNil(old.allowRunCaption)
    }

    // MARK: - Drawer

    func testDrawerGroupsSessionsByProjectWithoutMachineNames() throws {
        let machines = try decode(CodeMachinesResponse.self, CodeFixture.machinesJSON).machines
        let sections = CodeDrawerSource.sections(machines, query: "")
        XCTAssertEqual(sections.map(\.title), ["Edgecoder", "portfolio-site", "ml-pipeline"],
                       "one section per project, the newest session first; never a machine's name")
        XCTAssertTrue(sections.flatMap(\.rows).allSatisfy { $0.icon == nil })
        XCTAssertEqual(sections[0].rows.map(\.title), ["Fix flaky wallet test", "Add dark mode to settings"], "newest first")
        XCTAssertEqual(sections[0].rows[0].id, "agent-mbp-7f3a/3f1c2a4e-8b7d-4c1e-9a2f-5d6e7f8a9b0c")
        XCTAssertEqual(sections[0].rows[0].subtitle, "Waiting for you · 1 approval waiting")
        XCTAssertNotNil(sections[0].rows[0].date)
    }

    /// A desktop app is a machine like any other ("app-<deviceId>"): its sessions group by project
    /// with the rest, with no machine name and no Bits section on the Code drawer.
    func testDrawerTreatsDesktopAppMachinesLikeAnyOther() {
        let app = CodeMachine(agentId: "app-dev-studio01", name: "Mac Studio", online: true, controls: .on,
                              projects: [CodeProject(projectId: "p", name: "Edgecoder")],
                              sessions: [CodeSessionSummary(sessionId: "s1", projectId: "p", title: "Fix login", updatedAtMs: 5)])
        let agent = CodeMachine(agentId: "agent-mbp", name: "MacBook", online: true, controls: .on,
                                projects: [CodeProject(projectId: "q", name: "edgecoder")],
                                sessions: [CodeSessionSummary(sessionId: "s2", projectId: "q", title: "Docs", updatedAtMs: 3)])
        let sections = CodeDrawerSource.sections([app, agent], query: "")
        XCTAssertEqual(sections.map(\.title), ["Edgecoder"], "one project section across both, never a machine's name")
        XCTAssertFalse(sections.contains { $0.title == "Bits" || $0.id.hasPrefix("bits") })
        XCTAssertEqual(sections[0].rows.map(\.id), ["app-dev-studio01/s1", "agent-mbp/s2"])
        XCTAssertEqual(CodeDrawerSource.parse("app-dev-studio01/s1")?.agentId, "app-dev-studio01")
        for row in sections.flatMap(\.rows) {
            for name in ["Mac Studio", "MacBook"] {
                XCTAssertFalse(row.title.contains(name))
                XCTAssertFalse((row.subtitle ?? "").contains(name))
            }
        }
        XCTAssertFalse(WorkspaceMode.code.showsBits, "the Code drawer has no Bits section")
    }

    func testDrawerSearchAndOfflineMachines() {
        let m = CodeMachine(agentId: "a", name: "Laptop", online: false, controls: .on,
                            projects: [CodeProject(projectId: "p", name: "app")],
                            sessions: [
                                CodeSessionSummary(sessionId: "s1", projectId: "p", title: "Fix login", updatedAtMs: 2),
                                CodeSessionSummary(sessionId: "s2", projectId: "gone", title: "Old thing", updatedAtMs: 1),
                            ])
        let all = CodeDrawerSource.sections([m], query: "")
        XCTAssertEqual(all.map(\.title), ["app", "Other project"])
        XCTAssertEqual(all[0].rows[0].subtitle, "Idle", "the session's own status: never \"Offline\", a waiting line or the machine's name (docs/cloud-workspaces.md)")
        let fromPortal = CodeMachine(agentId: "a", name: "Laptop", online: false, controls: .on,
                                     projects: [CodeProject(projectId: "p", name: "app")],
                                     sessions: [CodeSessionSummary(sessionId: "s1", projectId: "p", title: "Fix login", updatedAtMs: 2, runnerState: "waiting", runnerText: "Runs when its computer is back: this folder isn't on GitHub", canMessage: true),
                                                CodeSessionSummary(sessionId: "s4", projectId: "p", title: "In the cloud", updatedAtMs: 1, runnerState: "cloud", runnerText: "Running in the cloud", canMessage: true)],
                                     runnerText: "Runs when its computer is back: this folder isn't on GitHub")
        let rows = CodeDrawerSource.sections([fromPortal], query: "")[0].rows
        XCTAssertEqual(rows.map(\.subtitle), ["Idle", "Running in the cloud"], "no waiting line in the list")
        XCTAssertTrue(fromPortal.canMessage("s1"), "messages are kept for it while it's away")
        XCTAssertFalse(m.canMessage("s1"), "an older portal says nothing: not taken")
        XCTAssertEqual(CodeDrawerSource.sections([m], query: "LOGIN").flatMap(\.rows).map(\.title), ["Fix login"])
        XCTAssertTrue(CodeDrawerSource.sections([m], query: "laptop").isEmpty, "the computer's name isn't shown, so it doesn't match")
        // The same project on two computers is one section.
        let other = CodeMachine(agentId: "b", name: "Studio", online: true, controls: .on,
                                projects: [CodeProject(projectId: "q", name: "app")],
                                sessions: [CodeSessionSummary(sessionId: "s3", projectId: "q", title: "Newest", updatedAtMs: 3)])
        let merged = CodeDrawerSource.sections([m, other], query: "")
        XCTAssertEqual(merged.map(\.title), ["app", "Other project"])
        XCTAssertEqual(merged[0].rows.map(\.id), ["b/s3", "a/s1"])
        XCTAssertTrue(CodeDrawerSource.sections([m], query: "zzz").isEmpty)
    }

    func testDrawerRowIdsRoundTrip() {
        let id = CodeDrawerSource.rowId(agentId: "agent-1", sessionId: "s-2")
        let parsed = CodeDrawerSource.parse(id)
        XCTAssertEqual(parsed?.agentId, "agent-1")
        XCTAssertEqual(parsed?.sessionId, "s-2")
        XCTAssertNil(CodeDrawerSource.parse("nothing"))
        XCTAssertNil(CodeDrawerSource.parse("a/"))
    }

    func testDrawerSourceFollowsThePublisher() {
        let subject = CurrentValueSubjectBox()
        let src = CodeDrawerSource(machines: subject.publisher)
        subject.send([CodeMachine(agentId: "a", name: "A", online: true, controls: .on,
                                  projects: [CodeProject(projectId: "p", name: "proj")],
                                  sessions: [CodeSessionSummary(sessionId: "s", projectId: "p", title: "T")])])
        let exp = expectation(description: "published")
        DispatchQueue.main.async { exp.fulfill() }
        wait(for: [exp], timeout: 1)
        XCTAssertEqual(src.sections(matching: "").flatMap(\.rows).map(\.id), ["a/s"])
    }
}

/// Records each command instead of reaching a computer.
private final class RecordingCodeBackend: CodeBackend {
    private(set) var calls: [(action: String, args: [String: CodeJSON])] = []
    func machines() async throws -> [CodeMachine] { [] }
    func run(agentId: String, action: String, args: [String: CodeJSON]) async throws -> CodeJSON {
        calls.append((action, args))
        return .object([:])
    }
}

private final class CurrentValueSubjectBox {
    private let subject = CurrentValueSubject<[CodeMachine], Never>([])
    var publisher: AnyPublisher<[CodeMachine], Never> { subject.eraseToAnyPublisher() }
    func send(_ m: [CodeMachine]) { subject.send(m) }
}

private extension Result {
    var failureValue: Failure? {
        if case .failure(let f) = self { return f }
        return nil
    }
}

/// Nobody picks a computer (owner, 2026-12-01; src/portal/run-routing.ts): a new session runs in the
/// cloud, a session in a project runs on a connected desktop that has it, the most recent first.
@MainActor
final class CodeRoutingTests: XCTestCase {
    private func mac(_ id: String, online: Bool = true, at: Double, projects: [CodeProject] = []) -> CodeMachine {
        CodeMachine(agentId: id, name: "Name of \(id)", online: online, controls: .on, projects: projects, updatedAtMs: at)
    }
    private let cloud = CodeMachine(agentId: "cloud-workspaces", name: "Cloud", online: true, controls: .on, isCloud: true)

    func testNoDesktopAttachedRunsInTheCloud() {
        XCTAssertEqual(CodeRouting.pick(machines: [cloud], projectKey: nil, hasCloud: true), .cloud)
        XCTAssertEqual(CodeRouting.pick(machines: [cloud, mac("a", online: false, at: 1)], projectKey: "", hasCloud: true), .cloud)
        XCTAssertEqual(CodeRouting.pick(machines: [], projectKey: nil, hasCloud: false), .none)
    }

    func testNoProjectStaysInTheCloudEvenWithDesktopsAttached() {
        XCTAssertEqual(CodeRouting.pick(machines: [cloud, mac("a", at: 5)], projectKey: nil, hasCloud: true), .cloud)
    }

    func testOneAttachedDesktopWithTheProjectRunsIt() {
        let ms = [cloud, mac("a", at: 5, projects: [CodeProject(projectId: "pa", name: "app")]), mac("b", online: false, at: 9, projects: [CodeProject(projectId: "pb", name: "app")])]
        let key = CodeRouting.projectChoices(ms).first?.key
        XCTAssertEqual(CodeRouting.pick(machines: ms, projectKey: key, hasCloud: true), .desktop(agentId: "a", projectId: "pa"))
    }

    func testTwoAttachedThePhoneIsNeverTheDeviceSoTheMostRecentWithTheProjectRunsIt() {
        let ms = [mac("old", at: 1, projects: [CodeProject(projectId: "p1", name: "app")]), mac("new", at: 9, projects: [CodeProject(projectId: "p2", name: "app")])]
        let choices = CodeRouting.projectChoices(ms)
        XCTAssertEqual(choices.count, 1, "one row per project, whichever desktops have it")
        XCTAssertEqual(choices[0].label, "app")
        XCTAssertEqual(CodeRouting.pick(machines: ms, projectKey: choices[0].key, hasCloud: true), .desktop(agentId: "new", projectId: "p2"))
        // Its desktop detached: nothing can run that project now.
        let away = [mac("old", online: false, at: 1, projects: [CodeProject(projectId: "p1", name: "app")])]
        XCTAssertEqual(CodeRouting.pick(machines: away, projectKey: choices[0].key, hasCloud: true), .none)
    }

    func testWithoutTheCloudANewFolderOnTheMostRecentDesktop() {
        XCTAssertEqual(CodeRouting.pick(machines: [mac("a", at: 1), mac("b", at: 2)], projectKey: nil, hasCloud: false), .desktop(agentId: "b", projectId: ""))
    }

    func testNotesNeverNameAMachine() {
        for d in [CodeRouting.Decision.cloud, .desktop(agentId: "a", projectId: ""), .none] {
            XCTAssertFalse(CodeRouting.note(d).contains("Name of"))
        }
        XCTAssertEqual(CodeRouting.note(.cloud), "Runs in the cloud. Uses a connected desktop app when it needs one.")
    }

    func testAProjectsOwnNewSessionPreselectsIt() {
        let ms = [mac("a", at: 1, projects: [CodeProject(projectId: "pa", name: "site", parent: "work")])]
        XCTAssertEqual(CodeRouting.choiceKey(machines: ms, agentId: "a", projectId: "pa"), CodeRouting.projectChoices(ms).first?.key)
        XCTAssertNil(CodeRouting.choiceKey(machines: ms, agentId: "a", projectId: nil))
    }

    func testANewBitIsSentToTheCloudOrLeftToThePortal() {
        XCTAssertEqual(BitRouting.newBitTarget(hasCloud: true), BotTarget.cloudId)
        XCTAssertNil(BitRouting.newBitTarget(hasCloud: false))
        XCTAssertEqual(BitRouting.newBitNote(hasCloud: true), "Runs in the cloud. Uses a connected desktop app when it needs one.")
    }
}

/// "Ran on Desktop" / "Ran in the cloud" under each reply (the portal's run-routing.ts ranNote).
final class RanNoteTests: XCTestCase {
    private func message(_ json: String) throws -> CodeMessage {
        try JSONDecoder().decode(CodeMessage.self, from: Data(json.utf8))
    }

    func testBitReplies() {
        XCTAssertEqual(RanNote.forBitReply(agentId: BotTarget.cloudId, messageId: "m1"), "Ran in the cloud")
        XCTAssertEqual(RanNote.forBitReply(agentId: "agent-mac", messageId: "cloud-42"), "Ran in the cloud")
        XCTAssertEqual(RanNote.forBitReply(agentId: "agent-mac", messageId: "m1"), "Ran on Desktop")
    }

    func testDecodesRanIn() throws {
        XCTAssertEqual(try message(#"{"id":"a","role":"assistant","content":"hi","at":1,"ranIn":"cloud"}"#).ranIn, "cloud")
        XCTAssertNil(try message(#"{"id":"a","role":"assistant","content":"hi","at":1}"#).ranIn)
    }

    func testCodeReplies() throws {
        let mac = try message(#"{"id":"a","role":"assistant","content":"hi","at":1}"#)
        let cloudTurn = try message(#"{"id":"b","role":"assistant","content":"hi","at":1,"ranIn":"cloud"}"#)
        let cloudId = try message(#"{"id":"cloud-1","role":"assistant","content":"hi","at":1}"#)
        XCTAssertEqual(RanNote.forCodeReply(agentId: "agent-mac", machineIsCloud: false, message: mac), "Ran on Desktop")
        XCTAssertEqual(RanNote.forCodeReply(agentId: "agent-mac", machineIsCloud: false, message: cloudTurn), "Ran in the cloud")
        XCTAssertEqual(RanNote.forCodeReply(agentId: "agent-mac", machineIsCloud: false, message: cloudId), "Ran in the cloud")
        XCTAssertEqual(RanNote.forCodeReply(agentId: CodeCloud.agentId, machineIsCloud: false, message: mac), "Ran in the cloud")
        XCTAssertEqual(RanNote.forCodeReply(agentId: "hosted", machineIsCloud: true, message: mac), "Ran in the cloud")
    }
}

/// Sessions load from the account's copy (owner, 2026-12-02: "These should be in the cloud and not
/// on the machine alone"): at once, whether the Mac answers or not; earlier pages come from it too.
@MainActor
final class CodeAccountCopyTests: XCTestCase {
    static let sid = "11111111-1111-4111-8111-111111111111"
    static let accountJSON = #"{"seq":1,"session":{"id":"11111111-1111-4111-8111-111111111111","title":"Set up X conversion tracking","projectId":"p","projectName":"site","model":"network/qwen3-coder:30b","mode":"auto","running":false,"pending":0,"queued":0,"cSats":0,"updatedAt":1,"accountCopy":true},"tail":[{"id":"m1","role":"user","content":"Add the pixel","at":10},{"id":"m2","role":"assistant","content":"Added it.","at":11,"turnId":"t1"}],"pending":[],"queue":[],"more":true,"synced":true}"#

    func testAccountReadDecodesTheSessionItsSettingsAndPaging() throws {
        let read = try JSONDecoder().decode(CodeAccountRead.self, from: Data(Self.accountJSON.utf8))
        XCTAssertTrue(read.more)
        XCTAssertTrue(read.synced)
        XCTAssertEqual(read.snapshot.session.title, "Set up X conversion tracking")
        XCTAssertEqual(read.snapshot.session.modeLabel, "Auto", "the session's mode, not \"set on the Mac\"")
        XCTAssertEqual(read.snapshot.tail.map(\.id), ["m1", "m2"])
    }

    func testAMacThatNeverAnswersDoesNotHoldUpTheSession() async throws {
        let backend = AccountBackend(macAnswers: false)
        let api = CodeAPI(backend: backend)
        let start = Date()
        let read = try await api.accountSnapshot(agentId: "app-mac", sessionId: Self.sid)
        XCTAssertEqual(read?.snapshot.tail.count, 2)
        // The live snapshot is given up after its bound; the account's copy stays.
        let live = try await api.liveSnapshot(agentId: "app-mac", sessionId: Self.sid, within: 0.3)
        XCTAssertNil(live)
        XCTAssertLessThan(Date().timeIntervalSince(start), 3)
    }

    func testEarlierMessagesComeFromTheAccountNotTheMac() async throws {
        let backend = AccountBackend(macAnswers: true)
        let page = try await CodeAPI(backend: backend).earlierMessages(agentId: "app-mac", sessionId: Self.sid, beforeId: "m1")
        XCTAssertEqual(page.items.map(\.id), ["m0"])
        XCTAssertFalse(page.more)
        XCTAssertEqual(backend.accountReads, ["m1"])
        XCTAssertTrue(backend.macActions.isEmpty, "the Mac isn't asked for earlier messages")
    }

    func testABackendWithoutAnAccountCopyFallsBackToTheMac() async throws {
        let backend = RecordingCodeBackend()
        let api = CodeAPI(backend: backend)
        let read = try await api.accountSnapshot(agentId: "a", sessionId: Self.sid)
        XCTAssertNil(read)
        _ = try? await api.earlierMessages(agentId: "a", sessionId: Self.sid, beforeId: "m1")
        XCTAssertEqual(backend.calls.map(\.action), ["messages"])
    }

    func testTheThreadMergesTheAccountCopyAndTheMacsNewestOnceEach() {
        func msg(_ id: String, _ at: Double, _ text: String = "x") -> CodeMessage {
            try! JSONDecoder().decode(CodeMessage.self, from: Data(#"{"id":"\#(id)","role":"user","content":"\#(text)","at":\#(at)}"#.utf8))
        }
        let merged = CodeTranscript.merged(older: [msg("a", 1)], account: [msg("b", 2), msg("c", 3, "old")], live: [msg("c", 3, "new"), msg("d", 4)])
        XCTAssertEqual(merged.map(\.id), ["a", "b", "c", "d"])
        XCTAssertEqual(merged[2].content, "new", "the Mac's newest copy of a message wins")
    }
}

/// The portal's account copy, and a Mac that answers (or never does).
private final class AccountBackend: CodeBackend {
    let macAnswers: Bool
    private(set) var accountReads: [String] = []
    private(set) var macActions: [String] = []
    init(macAnswers: Bool) { self.macAnswers = macAnswers }
    func machines() async throws -> [CodeMachine] { [] }
    func run(agentId: String, action: String, args: [String: CodeJSON]) async throws -> CodeJSON {
        macActions.append(action)
        if !macAnswers { try await Task.sleep(nanoseconds: 30_000_000_000) }
        return .object([:])
    }
    func account(agentId: String, sessionId: String, beforeId: String?) async throws -> Data? {
        if let beforeId {
            accountReads.append(beforeId)
            return Data(#"{"items":[{"id":"m0","role":"user","content":"First","at":5}],"more":false}"#.utf8)
        }
        return Data(CodeAccountCopyTests.accountJSON.utf8)
    }
}

/// End-to-end encrypted Code session copies (docs/chat-e2e.md): the Mac's app seals each message
/// and the title like a synced chat; the iPhone opens them with the chat keys it holds.
final class CodeSessionE2ETests: XCTestCase {
    private let sid = "3f2a1c9e-1111-4222-8333-444455556666"

    /// A message as the Mac's app seals it: `{content, extra}` under the chat message AAD.
    private func sealed(_ key: ChatE2EKey, id: String, role: String, t: Int64, content: String, extra: String) throws -> String {
        let body = Data(#"{"content":\#(try String(data: JSONEncoder().encode(content), encoding: .utf8)!),"extra":\#(extra)}"#.utf8)
        let aad = ChatE2ECrypto.messageAad(conversationId: sid, messageId: id, updatedAtMs: t, role: role, kid: key.kid)
        let (n, c) = try ChatE2ECrypto.seal(key.enc, body, aad: aad)
        return #"{"v":1,"kid":"\#(key.kid)","t":\#(t),"n":"\#(n)","c":"\#(c)"}"#
    }

    private func snapshotJSON(_ key: ChatE2EKey) throws -> String {
        let title = try ChatE2ECrypto.encryptField(key, conversationId: sid, field: "title", value: "Fix the login bug")
        let titleJSON = String(data: try JSONEncoder().encode(title), encoding: .utf8)!
        let user = try sealed(key, id: "u-1", role: "user", t: 1_000, content: "Fix it", extra: #"{"ranIn":"mac","by":"phone","turnId":"turn-1"}"#)
        let reply = try sealed(key, id: "a-1", role: "assistant", t: 2_000, content: "Done. Fixed.", extra: #"{"ranIn":"mac","turnId":"turn-1","steps":[{"tool":"edit_file","detail":"login.ts","status":"ok"}],"changedFiles":["login.ts",7],"answerAt":6}"#)
        let note = try sealed(key, id: "n-1", role: "system", t: 3_000, content: "Started from iPhone", extra: #"{"ranIn":"mac","note":true}"#)
        let p = "[End-to-end encrypted: open this chat in the EdgeCoder app on one of your devices]"
        return """
        {"conversationId":"\(sid)","session":{"id":"\(sid)","title":"Encrypted chat","projectId":"p","model":"auto","mode":"ask","running":false,"pending":0,"queued":1,"updatedAt":5,"e2e":true,"e2eTitle":\(titleJSON)},
         "seq":1,"running":null,"pending":[],"queue":[],
         "tail":[{"id":"u-1","role":"user","content":"\(p)","at":1000,"e2e":\(user),"e2eRole":"user"},
                 {"id":"a-1","role":"assistant","content":"\(p)","at":2000,"e2e":\(reply),"e2eRole":"assistant"},
                 {"id":"n-1","role":"event","content":"\(p)","at":3000,"e2e":\(note),"e2eRole":"system"},
                 {"id":"plain-1","role":"user","content":"plain","at":4000}],
         "more":false,"synced":true}
        """
    }

    func testOpensASessionCopyLikeAChat() throws {
        let key = try ChatE2EKey.generate()
        let read = try JSONDecoder().decode(CodeAccountRead.self, from: Data(try snapshotJSON(key).utf8))
        XCTAssertTrue(read.snapshot.session.e2e)
        let s = CodeSessionE2E.open(read.snapshot, keys: { $0 == key.kid ? key : nil })
        XCTAssertEqual(s.session.title, "Fix the login bug")
        XCTAssertEqual(s.tail.map(\.content), ["Fix it", "Done. Fixed.", "Started from iPhone", "plain"])
        XCTAssertEqual(s.tail.map(\.role), ["user", "assistant", "event", "user"])
        XCTAssertEqual(s.tail[0].by, "phone")
        XCTAssertEqual(s.tail[0].turnId, "turn-1")
        XCTAssertEqual(s.tail[1].steps.map(\.tool), ["edit_file"])
        XCTAssertEqual(s.tail[1].changedFiles, ["login.ts"])
        XCTAssertEqual(s.tail[1].answerAt, 6)
        XCTAssertEqual(s.tail[1].at, 2000)
        XCTAssertEqual(s.lastTurnId, "turn-1")
    }

    func testWithoutTheKeyThePlaceholdersStay() throws {
        let key = try ChatE2EKey.generate()
        let other = try ChatE2EKey.generate()
        let read = try JSONDecoder().decode(CodeAccountRead.self, from: Data(try snapshotJSON(key).utf8))
        for ring in [{ (_: String) -> ChatE2EKey? in nil }, { (_: String) in other }] {
            let s = CodeSessionE2E.open(read.snapshot, keys: ring)
            XCTAssertEqual(s.session.title, "Encrypted chat")
            XCTAssertEqual(s.tail.prefix(3).map(\.content), Array(repeating: "[End-to-end encrypted: open this chat in the EdgeCoder app on one of your devices]", count: 3))
            XCTAssertEqual(s.tail.last?.content, "plain")
        }
    }

    func testAMessageToAPageIsOpenedWithItsConversation() throws {
        let key = try ChatE2EKey.generate()
        let env = try sealed(key, id: "u-2", role: "user", t: 9, content: "Older", extra: "null")
        let page = try JSONDecoder().decode(CodeMessagesPage.self, from: Data(#"{"conversationId":"\#(sid)","items":[{"id":"u-2","role":"user","content":"x","at":9,"e2e":\#(env),"e2eRole":"user"}],"more":true}"#.utf8))
        XCTAssertEqual(CodeSessionE2E.open(page, keys: { _ in key }).items.map(\.content), ["Older"])
        // Bound to its conversation: the same envelope under another id doesn't open.
        XCTAssertNil(CodeSessionE2E.openOne(page.items[0], conversationId: "another-conversation", keys: { _ in key }))
    }

    func testAMessageForTheAwayMacIsSealedLikeAChatMessage() throws {
        let key = try ChatE2EKey.generate()
        let args = try CodeSessionE2E.messageArgs(key: key, sessionId: sid, conversationId: sid, text: "Run the tests", nowMs: 1_733_000_000_123, messageId: "cq-test-0001")
        XCTAssertNil(args["text"], "no plaintext goes to the portal")
        guard case .object(let e2e)? = args["e2e"], case .object(let envJSON)? = e2e["envelope"] else { return XCTFail("no e2e") }
        XCTAssertEqual(e2e["messageId"], .string("cq-test-0001"))
        XCTAssertEqual(e2e["createdAtMs"], .number(1_733_000_000_123))
        let env = try JSONDecoder().decode(ChatE2EEnvelope.self, from: JSONEncoder().encode(CodeJSON.object(envJSON)))
        XCTAssertEqual(env.t, 1_733_000_000_123)
        let opened = try ChatE2ECrypto.decryptMessage(keys: { _ in key }, conversationId: sid, messageId: "cq-test-0001", role: "user", envelope: env)
        XCTAssertEqual(opened.body.content, "Run the tests")
        // The body on the wire has no text field and round-trips through JSON.
        let wire = try JSONEncoder().encode(CodeJSON.object(args))
        XCTAssertFalse(String(data: wire, encoding: .utf8)!.contains("Run the tests"))
    }

    func testATitleIsSealedForItsSession() throws {
        let key = try ChatE2EKey.generate()
        let args = try CodeSessionE2E.titleArgs(key: key, sessionId: sid, conversationId: sid, title: "New name")
        XCTAssertNil(args["title"])
        guard let t = args["e2eTitle"] else { return XCTFail("no e2eTitle") }
        let env = try JSONDecoder().decode(ChatE2EEnvelope.self, from: JSONEncoder().encode(t))
        let data = try ChatE2ECrypto.decryptField(keys: { _ in key }, conversationId: sid, field: "title", envelope: env)
        XCTAssertEqual(try JSONDecoder().decode(String.self, from: data), "New name")
    }

    // MARK: cloud turns (docs/chat-e2e.md "Cloud turns")

    private func msg(_ id: String, _ role: String, _ content: String, at: Double = 1) throws -> CodeMessage {
        let c = String(data: try JSONEncoder().encode(content), encoding: .utf8)!
        return try JSONDecoder().decode(CodeMessage.self, from: Data(#"{"id":"\#(id)","role":"\#(role)","content":\#(c),"at":\#(at)}"#.utf8))
    }

    func testACloudReplyOpensInTheSessionCopy() throws {
        let v = try JSONDecoder().decode(ChatE2ECloudTurnTests.Vector.self, from: Data(ChatE2ECloudTurnTests.vectorJSON.utf8))
        let chat = try ChatE2EKey(kid: v.chatKid, raw: ChatE2ECrypto.fromB64u(v.chatRaw))
        let env = String(data: try JSONEncoder().encode(v.envelope), encoding: .utf8)!
        let page = try JSONDecoder().decode(CodeMessagesPage.self, from: Data(#"{"conversationId":"\#(v.conversationId)","items":[{"id":"\#(v.messageId)","role":"assistant","content":"[End-to-end encrypted: x]","at":9,"e2e":\#(env),"e2eRole":"assistant"}],"more":false}"#.utf8))
        XCTAssertEqual(page.items[0].e2e?.w?.kid, chat.kid)
        let opened = CodeSessionE2E.open(page, keys: { $0 == chat.kid ? chat : nil }).items[0]
        XCTAssertEqual(opened.content, v.content)
        XCTAssertEqual(opened.ranIn, "cloud")
        XCTAssertEqual(opened.turnId, "turn-9")
        XCTAssertNil(CodeSessionE2E.openOne(page.items[0], conversationId: "another-conversation", keys: { $0 == chat.kid ? chat : nil }))
    }

    func testAMessageTheCloudRunsCarriesATurnKeyAndHistory() throws {
        let key = try ChatE2EKey.generate()
        let tail = [try msg("u-1", "user", "Fix it"), try msg("a-1", "assistant", "Fixed."), try msg("n-1", "event", "Started")]
        let cloud = try CodeSessionE2E.cloudTurn(key: key, conversationId: sid, tail: tail, text: "Now the tests")
        let args = try CodeSessionE2E.messageArgs(key: key, sessionId: sid, conversationId: sid, text: "Now the tests", nowMs: 1_733_000_000_123, messageId: "cq-test-0002", cloud: cloud)
        guard case .object(let c)? = args["cloud"], case .string(let turnKid)? = c["turnKid"], case .string(let turnKey)? = c["turnKey"],
              case .array(let history)? = c["history"], let wrapJSON = c["wrap"] else { return XCTFail("no cloud") }
        XCTAssertEqual(Set(c.keys), ["turnKid", "turnKey", "wrap", "history"])
        XCTAssertTrue(ChatE2ECrypto.isTurnKid(turnKid))
        XCTAssertEqual(turnKey.count, 43)
        XCTAssertEqual(history, [
            .object(["role": .string("user"), "content": .string("Fix it")]),
            .object(["role": .string("assistant"), "content": .string("Fixed.")]),
            .object(["role": .string("user"), "content": .string("Now the tests")]),
        ])
        let wrap = try JSONDecoder().decode(ChatE2ETurnKeyWrap.self, from: JSONEncoder().encode(wrapJSON))
        let turn = try ChatE2ECrypto.unwrapTurnKey(keys: { $0 == key.kid ? key : nil }, conversationId: sid, turnKid: turnKid, wrap: wrap)
        XCTAssertEqual(ChatE2ECrypto.b64u(turn.raw), turnKey)
        // The person's own message stays sealed under the chat key, with no wrap.
        guard case .object(let e2e)? = args["e2e"], case .object(let envJSON)? = e2e["envelope"] else { return XCTFail("no e2e") }
        XCTAssertEqual(envJSON["kid"], .string(key.kid))
        XCTAssertNil(envJSON["w"])
        // Without `cloud`: kept for the Mac as before.
        XCTAssertNil(try CodeSessionE2E.messageArgs(key: key, sessionId: sid, conversationId: sid, text: "x", nowMs: 1).keys.first { $0 == "cloud" })
    }

    func testCloudHistoryLimits() throws {
        let p = "[End-to-end encrypted: open this chat in the EdgeCoder app on one of your devices]"
        // Placeholders, empty and still-sealed items, and events stay out; each is cut to 32,000.
        let sealedJSON = #"{"id":"s-1","role":"assistant","content":"x","at":1,"e2e":{"v":1,"kid":"k_x","t":1,"n":"AAAAAAAAAAAAAAAA","c":"AAAAAAAAAAAAAAAAAAAAAA"},"e2eRole":"assistant"}"#
        let sealed = try JSONDecoder().decode(CodeMessage.self, from: Data(sealedJSON.utf8))
        let h = CodeSessionE2E.cloudHistory([try msg("u", "user", p), try msg("e", "user", ""), sealed, try msg("n", "note", "x"), try msg("a", "assistant", String(repeating: "a", count: 40_000))], text: "go")
        XCTAssertEqual(h.map(\.role), ["assistant", "user"])
        XCTAssertEqual(h[0].content.utf16.count, 32_000)
        XCTAssertEqual(h[1].content, "go")
        // The last 40, newest last.
        let many = try (0..<60).map { try msg("m\($0)", $0 % 2 == 0 ? "user" : "assistant", "m\($0)") }
        let h40 = CodeSessionE2E.cloudHistory(many, text: "last")
        XCTAssertEqual(h40.count, 40)
        XCTAssertEqual(h40.first?.content, "m21")
        XCTAssertEqual(h40.last?.content, "last")
        // Then the oldest dropped while over 400,000 characters (UTF-16, as the portal counts).
        let big = try (0..<20).map { try msg("b\($0)", "assistant", String(repeating: "\u{1F600}", count: 16_000)) } // 32,000 UTF-16 each
        let hb = CodeSessionE2E.cloudHistory(big, text: "q")
        XCTAssertEqual(hb.count, 13)
        XCTAssertLessThanOrEqual(hb.reduce(0) { $0 + $1.content.utf16.count }, 400_000)
        XCTAssertEqual(hb.last?.content, "q")
        // A long emoji text is cut on a character, never inside one.
        let cut = CodeSessionE2E.cloudHistory([], text: String(repeating: "\u{1F600}", count: 16_001))
        XCTAssertEqual(cut[0].content.utf16.count, 32_000)
    }

    func testTheSessionSaysWhenTheCloudRunsSealedTurns() throws {
        let s = try JSONDecoder().decode(CodeSessionInfo.self, from: Data(#"{"id":"x","title":"t","e2e":true,"e2eCloud":true}"#.utf8))
        XCTAssertTrue(s.e2eCloud)
        XCTAssertFalse(try JSONDecoder().decode(CodeSessionInfo.self, from: Data(#"{"id":"x","title":"t","e2e":true}"#.utf8)).e2eCloud)
    }

    func testTheAwayLineSaysOnlyABillingOrAbuseLimit() throws {
        let dec = { (json: String) throws -> CodeSessionInfo in try JSONDecoder().decode(CodeSessionInfo.self, from: Data(json.utf8)) }
        // The cloud runs it (owner, 2026-12-15): no line at all, whatever an older portal said.
        XCTAssertNil(CodeSessionE2E.awayLine(for: try dec(#"{"id":"x","title":"t","e2e":true,"e2eCloud":true}"#)))
        XCTAssertNil(CodeSessionE2E.awayLine(for: try dec(#"{"id":"x","title":"t","e2e":true}"#)))
        XCTAssertNil(CodeSessionE2E.awayLine(for: try dec(#"{"id":"x","title":"t","e2e":true,"e2eAway":"End-to-end encrypted: new turns run when its computer is back."}"#)))
        // A billing limit: the portal's line with its fix, while devices still seal with a turn key.
        let unfunded = try dec(#"{"id":"x","title":"t","e2e":true,"e2eCloud":true,"e2eCloudBlock":"unfunded","e2eAway":"Add cSats to continue in the cloud."}"#)
        XCTAssertEqual(CodeSessionE2E.awayLine(for: unfunded), "Add cSats to continue in the cloud.")
        XCTAssertFalse(CodeSessionE2E.needsGitHub(unfunded))
        let old = try dec(#"{"id":"x","title":"t","e2e":true,"e2eAway":"  "}"#)
        XCTAssertNil(old.e2eAway)
    }

    func testAMessageKeptByALimitReadsAsKeptNeverWaitingForItsComputer() throws {
        XCTAssertEqual(CodeTurnWatch.waitingText(queued: true, forComputer: true), CodeTurnWatch.keptText)
        XCTAssertEqual(CodeTurnWatch.keptText, "Kept: it runs in the cloud once that's fixed.")
        XCTAssertEqual(CodeTurnWatch.waitingText(queued: true), "Queued: it starts shortly\u{2026}")
        for t in [CodeTurnWatch.keptText, CodeTurnWatch.stalledText(queued: true), CodeTurnWatch.stalledText(queued: false)] {
            XCTAssertFalse(t.contains("its computer"), t)
            XCTAssertFalse(t.lowercased().contains("offline"), t)
        }
        // A session its computer never synced reads with no waiting line (the cloud runs it).
        let read = try JSONDecoder().decode(CodeAccountRead.self, from: Data(#"{"conversationId":"c","session":{"id":"x","title":"what open PRs do we have?","e2e":true,"e2eCloud":true,"queued":0},"tail":[],"pending":[],"running":null,"synced":false,"more":false}"#.utf8))
        XCTAssertFalse(read.synced)
        XCTAssertNil(CodeSessionE2E.awayLine(for: read.snapshot.session))
    }

    func testWhileItsMacIsAwayAMessageIsAlwaysSealedAndSentAsACloudTurn() throws {
        // TestFlight 75: the session read "e2eCloudBlock":"no_token" (no e2eCloud), and the app kept the
        // message for the Mac. Now it always seals and sends a cloud turn, whatever the read said.
        let key = try ChatE2EKey.generate()
        let tail = [try msg("u-1", "user", "Earlier question"), try msg("a-1", "assistant", "Earlier answer.")]
        let args = try CodeSessionE2E.awayArgs(key: key, sessionId: sid, conversationId: sid, text: "what open PRs do we have?", nowMs: 1_733_000_000_123, transcript: tail)
        XCTAssertNil(args["text"], "no plaintext message to keep")
        guard case .object(let e2e)? = args["e2e"], case .string(let messageId)? = e2e["messageId"], case .object(let envJSON)? = e2e["envelope"] else { return XCTFail("not sealed") }
        let env = try JSONDecoder().decode(ChatE2EEnvelope.self, from: JSONEncoder().encode(CodeJSON.object(envJSON)))
        XCTAssertEqual(try ChatE2ECrypto.decryptMessage(keys: { _ in key }, conversationId: sid, messageId: messageId, role: "user", envelope: env).body.content, "what open PRs do we have?")
        guard case .object(let c)? = args["cloud"], case .string(let turnKid)? = c["turnKid"], case .array(let history)? = c["history"] else { return XCTFail("no cloud turn") }
        XCTAssertTrue(ChatE2ECrypto.isTurnKid(turnKid))
        XCTAssertEqual(history.last, .object(["role": .string("user"), "content": .string("what open PRs do we have?")]))
        XCTAssertEqual(history.count, 3)
        // A session never synced (nothing opened here yet): still a cloud turn, with the message alone.
        guard case .object(let c0)? = try CodeSessionE2E.awayArgs(key: key, sessionId: sid, conversationId: sid, text: "hi", nowMs: 1, transcript: [])["cloud"], case .array(let h0)? = c0["history"] else { return XCTFail("no cloud turn") }
        XCTAssertEqual(h0, [.object(["role": .string("user"), "content": .string("hi")])])
    }

    func testTheMacIsBackRefusal() {
        XCTAssertTrue(CodeSessionE2E.macIsBack(PortalCodeBackend.error(status: 409, data: Data(#"{"error":"agent_connected","message":"It's back."}"#.utf8))))
        XCTAssertFalse(CodeSessionE2E.macIsBack(PortalCodeBackend.error(status: 409, data: Data(#"{"error":"agent_not_connected"}"#.utf8))))
    }
}
