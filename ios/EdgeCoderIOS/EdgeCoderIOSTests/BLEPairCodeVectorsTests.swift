import XCTest

/// Pairing codes: `BLEPairCode` (Mesh/OfflineLedger.swift) must give the same code as
/// src/mesh/ble/ble-pair-code.ts for every vector in tests/security/fixtures/ble-pair-code-vectors.json
/// (vitest checks the same file), so a Mac and an iPhone show the same code.
final class BLEPairCodeVectorsTests: XCTestCase {
    private struct Fixture: Decodable {
        struct Vector: Decodable {
            let note: String
            let a: String
            let b: String
            let code: String
        }
        let domain: String
        let vectors: [Vector]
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

    func testSwiftMatchesSharedPairCodeVectors() throws {
        let f = try fixture()
        XCTAssertEqual(f.domain, BLEPairCode.domain)
        XCTAssertGreaterThan(f.vectors.count, 5)
        for v in f.vectors {
            XCTAssertEqual(BLEPairCode.code(ownSealKey: v.a, peerSealKey: v.b), v.code, v.note)
            XCTAssertEqual(BLEPairCode.code(ownSealKey: v.b, peerSealKey: v.a), v.code, "\(v.note) (swapped)")
        }
    }

    func testNilForAnythingThatIsNotASealKey() {
        let k = Data(repeating: 1, count: 32).base64EncodedString()
        XCTAssertNil(BLEPairCode.code(ownSealKey: k, peerSealKey: "short"))
        XCTAssertNil(BLEPairCode.code(ownSealKey: nil, peerSealKey: k))
        XCTAssertNil(BLEPairCode.code(Data(count: 31), Data(count: 32)))
    }
}
