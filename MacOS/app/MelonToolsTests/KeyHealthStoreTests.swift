import XCTest
@testable import MelonTools

/// The key-health breaker: sliding window, hard-status fast trips, the
/// escalation ladder, recovery streaks and the persisted state.
@MainActor
final class KeyHealthStoreTests: XCTestCase {
    private func makeStore() -> KeyHealthStore {
        KeyHealthStore(storeURL: FileManager.default.temporaryDirectory
            .appendingPathComponent("key-health-\(UUID().uuidString).json"))
    }

    private func record(provider: String, auth: String, status: Int, secondsAgo: TimeInterval, now: Date = Date()) -> CodexGatewayService.UsageRecord {
        CodexGatewayService.UsageRecord(
            time: now.addingTimeInterval(-secondsAgo),
            model: "vendor/model",
            provider: provider,
            auth: auth,
            inputTokens: 1,
            outputTokens: 1,
            mode: "stream",
            status: status
        )
    }

    private func failures(_ store: KeyHealthStore, count: Int, provider: String = "zai", auth: String = "k", status: Int = 503) {
        for index in 0..<count {
            store.record(record(provider: provider, auth: auth, status: status, secondsAgo: TimeInterval(60 - index)))
        }
    }

    func testOrdinaryFailuresTripTheFirstLadderStep() {
        let store = makeStore()
        failures(store, count: 12)
        store.tick()
        let chips = store.providers["zai"] ?? []
        XCTAssertEqual(chips.count, 1)
        XCTAssertTrue(chips[0].cooling, "12 failures in the window must trip the breaker")
        XCTAssertEqual(chips[0].failures, 12)
    }

    func testHardStatusesTripAfterThree() {
        let store = makeStore()
        failures(store, count: 3, status: 401)
        store.tick()
        let chips = store.providers["zai"] ?? []
        XCTAssertEqual(chips.count, 1, "401 is a broken credential, not a hiccup")
        XCTAssertTrue(chips[0].cooling)
    }

    func testEventsWithoutAuthAndStaleEventsAreIgnored() {
        let store = makeStore()
        store.record(record(provider: "zai", auth: "none", status: 500, secondsAgo: 5))
        store.record(record(provider: "zai", auth: "", status: 500, secondsAgo: 5))
        store.record(record(provider: "zai", auth: "k", status: 500, secondsAgo: 10 * 60 * 60))
        XCTAssertEqual(store.providers["zai"] ?? [], [])
    }

    func testSuccessesKeepTheCredentialHealthy() {
        let store = makeStore()
        failures(store, count: 11)
        for _ in 0..<5 {
            store.record(record(provider: "zai", auth: "k", status: 200, secondsAgo: 10))
        }
        store.tick()
        let chips = store.providers["zai"] ?? []
        XCTAssertEqual(chips.count, 1)
        XCTAssertFalse(chips[0].cooling, "eleven failures stay under the threshold")
    }

    func testStateSurvivesAStoreRestart() throws {
        let url = FileManager.default.temporaryDirectory
            .appendingPathComponent("key-health-\(UUID().uuidString).json")
        let store = KeyHealthStore(storeURL: url)
        failures(store, count: 12)
        store.tick()

        let revived = KeyHealthStore(storeURL: url)
        revived.tick()
        let chips = revived.providers["zai"] ?? []
        XCTAssertEqual(chips.count, 1)
        XCTAssertTrue(chips[0].cooling, "a rest must survive an app restart")
    }
}
