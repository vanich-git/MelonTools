import XCTest
@testable import MelonTools

/// Burn-rate math and the scored/survival strategies that consume it.
/// The EMA numbers mirror the Windows `burn_rate.rs` tests on purpose: one
/// implementation, one behaviour, two platforms.
final class BurnRateTests: XCTestCase {
    // MARK: - Burn rate

    func testQuietHistoryYieldsNoBurn() {
        XCTAssertEqual(BurnRate.drainPerHour([(0, 90), (3600, 90)]), 0)
        XCTAssertEqual(BurnRate.drainPerHour([]), 0)
    }

    func testSteadyConsumptionIsExtrapolatedPerHour() {
        // One point per minute: 60 points per hour.
        let samples: [(Double, Double)] = (0...30).map { (Double($0) * 60, 90 - Double($0)) }
        let rate = BurnRate.drainPerHour(samples)
        XCTAssertLessThan(abs(rate - 60), 1.0, "rate = \(rate)")
    }

    func testAWindowResetIsNotConsumption() {
        let samples: [(Double, Double)] = [(0, 90), (3600, 30), (7200, 95), (10800, 94)]
        let rate = BurnRate.drainPerHour(samples)
        let expected = 60 * 0.7 + 1 * 0.3
        XCTAssertLessThan(abs(rate - expected), 0.01, "rate = \(rate)")
    }

    func testExhaustionTimeReflectsTheBurn() {
        XCTAssertNil(BurnRate.hoursToExhaustion(headroom: 80, burnPerHour: 0.1))
        XCTAssertNil(BurnRate.hoursToExhaustion(headroom: 0, burnPerHour: 50))
        XCTAssertEqual(BurnRate.hoursToExhaustion(headroom: 80, burnPerHour: 20) ?? 0, 4, accuracy: 1e-9)
    }

    func testFactorsFallBackToQuotaWithoutHistory() {
        var account = CodexAccount(tokens: CodexTokens())
        var quota = CodexQuota()
        quota.hourlyRemainingPercent = 70
        quota.weeklyRemainingPercent = 55
        account.quota = quota
        let factors = BurnRate.factors(account: account, samples: [])
        XCTAssertEqual(factors.hourlyHeadroom, 70)
        XCTAssertEqual(factors.weeklyHeadroom, 55)
        XCTAssertEqual(factors.hourlyPerHour, 0, "no samples yet: no burn")

        // A stale last sample must not pose as the current headroom.
        let stale = QuotaHistorySample(
            at: Date().addingTimeInterval(-25 * 3600),
            hourly: 5,
            weekly: 5
        )
        let staleFactors = BurnRate.factors(account: account, samples: [stale])
        XCTAssertEqual(staleFactors.hourlyHeadroom, 100)
    }

    // MARK: - Scored and survival routing

    private func account(id: String, plan: String?, hourly: Double = 60, weekly: Double = 60) -> CodexAccount {
        var account = CodexAccount(tokens: CodexTokens())
        account.id = id
        account.planType = plan
        var quota = CodexQuota()
        quota.hourlyRemainingPercent = hourly
        quota.weeklyRemainingPercent = weekly
        account.quota = quota
        return account
    }

    private func factors(hourlyHeadroom: Double, rate: Double) -> BurnRate.Factors {
        BurnRate.Factors(
            hourlyHeadroom: hourlyHeadroom,
            weeklyHeadroom: hourlyHeadroom,
            hourlyPerHour: rate,
            weeklyPerHour: rate
        )
    }

    func testSurvivalFirstPutsTheLongestLivingAccountFirst() {
        let hot = account(id: "hot", plan: "plus")
        let calm = account(id: "calm", plan: "plus")
        let burn: [String: BurnRate.Factors] = [
            "calm": factors(hourlyHeadroom: 40, rate: 2),
            "hot": factors(hourlyHeadroom: 40, rate: 20),
        ]
        let scored = CodexRoutingPlanner.resolve(
            accounts: [hot, calm],
            strategy: .survivalFirst,
            manualOrder: [],
            scoringMode: .shipFast,
            burnFactors: burn
        )
        XCTAssertEqual(scored.orderedIds, ["calm", "hot"])

        // Without burn data every account survives unboundedly; Swift's sort
        // is not stable, so the planner's final id tie-break decides.
        let plain = CodexRoutingPlanner.resolve(accounts: [hot, calm], strategy: .survivalFirst, manualOrder: [])
        XCTAssertEqual(plain.orderedIds, ["calm", "hot"], "equal headroom falls back to the id order")
    }

    func testCostSaverAndQualityFirstDisagreeAboutPlans() {
        let pro = account(id: "pro", plan: "pro")
        let cheap = account(id: "cheap", plan: "free")
        let costSaver = CodexRoutingPlanner.resolve(
            accounts: [pro, cheap],
            strategy: .scored,
            manualOrder: [],
            scoringMode: .costSaver,
            burnFactors: [:]
        )
        XCTAssertEqual(costSaver.orderedIds, ["cheap", "pro"])
        let qualityFirst = CodexRoutingPlanner.resolve(
            accounts: [pro, cheap],
            strategy: .scored,
            manualOrder: [],
            scoringMode: .qualityFirst,
            burnFactors: [:]
        )
        XCTAssertEqual(qualityFirst.orderedIds, ["pro", "cheap"])
    }

    func testChaosOrdersDeterministicallyById() {
        XCTAssertEqual(
            CodexRoutingPlanner.chaosJitter("alpha"),
            CodexRoutingPlanner.chaosJitter("alpha")
        )
        XCTAssertNotEqual(
            CodexRoutingPlanner.chaosJitter("alpha"),
            CodexRoutingPlanner.chaosJitter("beta")
        )
        let alpha = account(id: "alpha", plan: "plus", hourly: 30, weekly: 30)
        let beta = account(id: "beta", plan: "plus", hourly: 90, weekly: 90)
        let first = CodexRoutingPlanner.resolve(
            accounts: [alpha, beta],
            strategy: .scored,
            manualOrder: [],
            scoringMode: .chaos,
            burnFactors: [:]
        ).orderedIds
        let second = CodexRoutingPlanner.resolve(
            accounts: [alpha, beta],
            strategy: .scored,
            manualOrder: [],
            scoringMode: .chaos,
            burnFactors: [:]
        ).orderedIds
        XCTAssertEqual(first, second)
    }

    func testEngineWeightFollowsTheActiveStrategy() {
        let hot = account(id: "hot", plan: "plus", hourly: 90, weekly: 90)
        // Classic strategies keep the quota-proportional weight.
        XCTAssertEqual(
            CodexRoutingPlanner.engineWeight(hot, strategy: .auto, scoringMode: .shipFast, burn: [:]),
            CodexGatewayService.quotaWeight(hot)
        )
        // A hot burner scores lower under costSaver than the same quota at a
        // gentle burn.
        let calmWeight = CodexRoutingPlanner.engineWeight(
            hot,
            strategy: .scored,
            scoringMode: .costSaver,
            burn: ["hot": factors(hourlyHeadroom: 90, rate: 1)]
        )
        let hotWeight = CodexRoutingPlanner.engineWeight(
            hot,
            strategy: .scored,
            scoringMode: .costSaver,
            burn: ["hot": factors(hourlyHeadroom: 90, rate: 9)]
        )
        XCTAssertGreaterThan(calmWeight, hotWeight)
        // An idle account under survivalFirst is effectively unbounded.
        XCTAssertEqual(
            CodexRoutingPlanner.engineWeight(hot, strategy: .survivalFirst, scoringMode: .shipFast, burn: [:]),
            10
        )
    }
}
