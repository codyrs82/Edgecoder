import XCTest

/// Pairing codes: `BLEPair` (Mesh/OfflineLedger.swift) must give the same commitment and code as
/// src/mesh/ble/ble-pair.ts for every vector in tests/security/fixtures/ble-pair-code-vectors.json
/// (vitest checks the same file), so a Mac and an iPhone show the same code; and the responder
/// (`BLEPairResponder`) must commit, reveal, rate-limit and abort as the Mac's does.
final class BLEPairCodeVectorsTests: XCTestCase {
    private struct Fixture: Decodable {
        struct Vector: Decodable {
            let note: String
            let requesterKey: String
            let responderKey: String
            let na: String
            let nb: String
            let commitHex: String
            let code: String
        }
        struct ValidTask: Decodable {
            let task: String
            let step: String
            let pairId: String
            let name: String?
            let na: String?
        }
        struct Tasks: Decodable {
            let valid: [ValidTask]
            let invalid: [String]
        }
        let domain: String
        let commitDomain: String
        let vectors: [Vector]
        let tasks: Tasks
    }

    private func fixture(file: String = #filePath) throws -> Fixture {
        let url = URL(fileURLWithPath: file)
            .deletingLastPathComponent() // EdgeCoderIOSTests
            .deletingLastPathComponent() // EdgeCoderIOS
            .deletingLastPathComponent() // ios
            .deletingLastPathComponent() // repo root
            .appendingPathComponent("tests/security/fixtures/ble-pair-code-vectors.json")
        return try JSONDecoder().decode(Fixture.self, from: Data(contentsOf: url))
    }

    private func d(_ b64: String) -> Data { Data(base64Encoded: b64)! }
    private func hex(_ data: Data) -> String { data.map { String(format: "%02x", $0) }.joined() }

    func testSwiftMatchesSharedPairCodeVectors() throws {
        let f = try fixture()
        XCTAssertEqual(f.domain, BLEPair.codeDomain)
        XCTAssertEqual(f.commitDomain, BLEPair.commitDomain)
        XCTAssertGreaterThan(f.vectors.count, 5)
        for v in f.vectors {
            let (pkA, pkB, na, nb) = (d(v.requesterKey), d(v.responderKey), d(v.na), d(v.nb))
            let cb = BLEPair.commit(responderKey: pkB, requesterKey: pkA, nb: nb)
            XCTAssertEqual(hex(cb), v.commitHex, v.note)
            XCTAssertEqual(BLEPair.code(pkA, pkB, na: na, nb: nb), v.code, v.note)
            XCTAssertEqual(BLEPair.code(pkB, pkA, na: na, nb: nb), v.code, "\(v.note) (swapped)")
            XCTAssertEqual(BLEPair.finish(cb: cb, nb: nb, requesterKey: pkA, responderKey: pkB, na: na), v.code, v.note)
            var other = nb
            other[other.startIndex] ^= 1
            XCTAssertNil(BLEPair.finish(cb: cb, nb: other, requesterKey: pkA, responderKey: pkB, na: na), "\(v.note): another nonce must not open the commitment")
        }
    }

    func testParsesThePairingStepsAndNothingElse() throws {
        let f = try fixture()
        for t in f.tasks.valid {
            switch BLEPair.parseTask(t.task) {
            case let .commit(pairId, name)?:
                XCTAssertEqual(t.step, "commit")
                XCTAssertEqual(pairId, t.pairId)
                XCTAssertEqual(name, t.name)
            case let .reveal(pairId, na)?:
                XCTAssertEqual(t.step, "reveal")
                XCTAssertEqual(pairId, t.pairId)
                XCTAssertEqual(na.base64EncodedString(), t.na)
            case nil:
                XCTFail("didn't parse \(t.task)")
            }
        }
        for t in f.tasks.invalid { XCTAssertNil(BLEPair.parseTask(t), t) }
        // What this app sends parses back the same.
        let id = String(repeating: "ab", count: 16)
        XCTAssertEqual(BLEPair.parseTask(BLEPair.task(.commit(pairId: id, name: "My iPhone"))), .commit(pairId: id, name: "My iPhone"))
        XCTAssertEqual(BLEPair.parseTask(BLEPair.task(.reveal(pairId: id, na: Data(repeating: 9, count: 16)))), .reveal(pairId: id, na: Data(repeating: 9, count: 16)))
    }

    func testResponderCommitRevealAndAbort() throws {
        var t = Date(timeIntervalSince1970: 1_000_000)
        let own = Data(repeating: 2, count: 32)
        let mac = Data(repeating: 1, count: 32)
        let r = BLEPairResponder(ownPublicKey: own, now: { t })
        let id = { (i: Int) in String(format: "%032x", i) }

        let c = r.handle(requesterId: "mac-1", senderKey: mac, step: .commit(pairId: id(1), name: "Cody's Mac"))
        XCTAssertTrue(c.ok)
        let cb = try XCTUnwrap(Data(base64Encoded: try XCTUnwrap((try JSONSerialization.jsonObject(with: Data(c.output.utf8)) as? [String: String])?["cb"])))
        XCTAssertTrue(r.sessions.isEmpty, "no code before the reveal")
        let na = Data(repeating: 5, count: 16)
        let rev = r.handle(requesterId: "mac-1", senderKey: mac, step: .reveal(pairId: id(1), na: na))
        XCTAssertTrue(rev.ok)
        let nb = try XCTUnwrap(Data(base64Encoded: try XCTUnwrap((try JSONSerialization.jsonObject(with: Data(rev.output.utf8)) as? [String: String])?["nb"])))
        let code = try XCTUnwrap(BLEPair.finish(cb: cb, nb: nb, requesterKey: mac, responderKey: own, na: na))
        XCTAssertEqual(r.sessions.map(\.code), [code])
        XCTAssertEqual(r.sessions.first?.name, "Cody's Mac")
        XCTAssertEqual(r.sessions.first?.sealKey, mac.base64EncodedString())
        // A second reveal aborts.
        XCTAssertEqual(r.handle(requesterId: "mac-1", senderKey: mac, step: .reveal(pairId: id(1), na: na)).output, "pair_aborted")
        XCTAssertTrue(r.sessions.isEmpty)
        // A pair id is never reused.
        XCTAssertEqual(r.handle(requesterId: "mac-2", senderKey: mac, step: .commit(pairId: id(1), name: nil)).output, "pair_replayed")
        // A reveal from another key aborts.
        XCTAssertTrue(r.handle(requesterId: "mac-1", senderKey: mac, step: .commit(pairId: id(2), name: nil)).ok)
        XCTAssertEqual(r.handle(requesterId: "mac-1", senderKey: Data(repeating: 3, count: 32), step: .reveal(pairId: id(2), na: na)).output, "pair_aborted")
        XCTAssertEqual(r.handle(requesterId: "mac-1", senderKey: mac, step: .reveal(pairId: id(2), na: na)).output, "pair_unknown")
        // 3 a minute per device.
        XCTAssertTrue(r.handle(requesterId: "mac-1", senderKey: mac, step: .commit(pairId: id(3), name: nil)).ok)
        XCTAssertEqual(r.handle(requesterId: "mac-1", senderKey: mac, step: .commit(pairId: id(4), name: nil)).output, "rate_limited")
        // Timed out after 60 s.
        t = t.addingTimeInterval(61)
        XCTAssertEqual(r.handle(requesterId: "mac-1", senderKey: mac, step: .reveal(pairId: id(3), na: na)).output, "pair_unknown")
    }

    func testAtMostFourOpenAtOnce() {
        let r = BLEPairResponder(ownPublicKey: Data(repeating: 2, count: 32))
        for i in 0..<4 {
            XCTAssertTrue(r.handle(requesterId: "mac-\(i)", senderKey: Data(repeating: 1, count: 32), step: .commit(pairId: String(format: "%032x", 100 + i), name: nil)).ok)
        }
        XCTAssertEqual(r.handle(requesterId: "mac-9", senderKey: Data(repeating: 1, count: 32), step: .commit(pairId: String(format: "%032x", 200), name: nil)).output, "pair_busy")
    }
}
