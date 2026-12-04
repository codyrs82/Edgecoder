import XCTest

/// The app never uses a coordinator's Fly origin (*.fly.dev refuses internet requests behind the
/// origin lock), and finds its way back after a coordinator turns an address away.
final class CoordinatorURLPolicyTests: XCTestCase {
    private let bootstrap = URL(string: "https://coordinator.edgecoder.io")!

    func testSeedOriginsBecomeTheirPublicNames() {
        XCTAssertEqual(CoordinatorURLPolicy.normalized("https://edgecoder-seed.fly.dev", bootstrap: bootstrap), "https://coordinator.edgecoder.io")
        XCTAssertEqual(CoordinatorURLPolicy.normalized("https://edgecoder-seed-eu.fly.dev/", bootstrap: bootstrap), "https://coordinator-eu.edgecoder.io")
        XCTAssertEqual(CoordinatorURLPolicy.normalized(" HTTPS://EDGECODER-SEED.FLY.DEV:443 ", bootstrap: bootstrap), "https://coordinator.edgecoder.io")
        XCTAssertEqual(CoordinatorURLPolicy.normalized("http://edgecoder-seed-eu.fly.dev/register", bootstrap: bootstrap), "https://coordinator-eu.edgecoder.io")
    }

    func testAnyOtherFlyOriginBecomesTheBootstrap() {
        for raw in ["https://edgecoder-coordinator.fly.dev", "https://edgecoder-control-plane.fly.dev", "https://edgecoder-portal.fly.dev", "https://x.y.fly.dev"] {
            XCTAssertEqual(CoordinatorURLPolicy.normalized(raw, bootstrap: bootstrap), bootstrap.absoluteString, raw)
        }
    }

    func testOtherAddressesAreLeftAlone() {
        for raw in ["https://coordinator.edgecoder.io", "https://coordinator-eu.edgecoder.io", "http://127.0.0.1:4301", "http://192.168.1.10:4301", "https://notfly.dev", "https://e", ""] {
            XCTAssertEqual(CoordinatorURLPolicy.normalized(raw, bootstrap: bootstrap), raw, raw)
        }
    }

    func testFlyOriginMatchesOnlyTheFlyDomain() {
        XCTAssertTrue(CoordinatorURLPolicy.isFlyOrigin("edgecoder-seed.fly.dev"))
        XCTAssertTrue(CoordinatorURLPolicy.isFlyOrigin("EDGECODER-SEED-EU.FLY.DEV"))
        XCTAssertFalse(CoordinatorURLPolicy.isFlyOrigin("coordinator.edgecoder.io"))
        XCTAssertFalse(CoordinatorURLPolicy.isFlyOrigin("myfly.dev"))
    }

    func testProductionAndStagingNeverStartOnAFlyOrigin() {
        for config in [AppConfig.production, AppConfig.staging] {
            for url in [config.coordinatorBootstrapURL, config.controlPlaneBaseURL, config.portalBaseURL] {
                XCTAssertFalse(CoordinatorURLPolicy.isFlyOrigin(url.host ?? ""), url.absoluteString)
            }
        }
    }

    func testRefusedAddressAnswers() {
        XCTAssertTrue(CoordinatorURLPolicy.isRefusedAddress(status: 421, error: "origin_locked"))
        XCTAssertTrue(CoordinatorURLPolicy.isRefusedAddress(status: 421, error: nil))
        XCTAssertTrue(CoordinatorURLPolicy.isRefusedAddress(status: 403, error: "origin_locked"))
        // A proxy's page (no coordinator error).
        XCTAssertTrue(CoordinatorURLPolicy.isRefusedAddress(status: 403, error: nil))
        // A coordinator refusing the agent is about the agent, not the address.
        XCTAssertFalse(CoordinatorURLPolicy.isRefusedAddress(status: 403, error: "node_owned_by_another_user"))
        XCTAssertFalse(CoordinatorURLPolicy.isRefusedAddress(status: 401, error: nil))
        XCTAssertFalse(CoordinatorURLPolicy.isRefusedAddress(status: 500, error: nil))
    }

    func testAddressAfterRefusalPrefersADifferentDiscoveredCoordinator() {
        let eu = "https://coordinator-eu.edgecoder.io"
        XCTAssertEqual(CoordinatorURLPolicy.addressAfterRefusal(refused: "https://coordinator.edgecoder.io", discovered: eu, bootstrap: bootstrap), eu)
        // Discovery offering a Fly origin still lands on the public name.
        XCTAssertEqual(CoordinatorURLPolicy.addressAfterRefusal(refused: "https://edgecoder-seed.fly.dev", discovered: "https://edgecoder-seed-eu.fly.dev", bootstrap: bootstrap), eu)
    }

    func testAddressAfterRefusalFallsBackToTheBootstrap() {
        let refused = "https://edgecoder-seed-eu.fly.dev"
        XCTAssertEqual(CoordinatorURLPolicy.addressAfterRefusal(refused: refused, discovered: nil, bootstrap: bootstrap), bootstrap.absoluteString)
        XCTAssertEqual(CoordinatorURLPolicy.addressAfterRefusal(refused: "https://coordinator-eu.edgecoder.io", discovered: "https://coordinator-eu.edgecoder.io/", bootstrap: bootstrap), bootstrap.absoluteString)
        XCTAssertEqual(CoordinatorURLPolicy.addressAfterRefusal(refused: refused, discovered: "https://edgecoder-coord-sin.example", bootstrap: bootstrap), bootstrap.absoluteString)
    }

    func testDefunctCoordinators() {
        XCTAssertTrue(CoordinatorURLPolicy.isDefunct("https://control.edgecoder.io"))
        XCTAssertTrue(CoordinatorURLPolicy.isDefunct("https://edgecoder-coord-sin.fly.dev"))
        XCTAssertFalse(CoordinatorURLPolicy.isDefunct("https://coordinator.edgecoder.io"))
    }
}
