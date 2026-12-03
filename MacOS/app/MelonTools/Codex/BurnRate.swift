import Foundation

/// Burn-rate: how fast an account drains its quota windows, derived from the
/// quota-history samples. The routing strategies rank accounts by what is
/// left; this module adds how fast the remainder moves and how long it will
/// last (`survivalFirst`, the burn factor of the `scored` strategy). Mirrors
/// Windows `burn_rate.rs` — keep the constants in sync.
enum BurnRate {
    /// Per-account inputs for the scored strategies: the headroom the burn
    /// refers to plus the consumption velocity per window.
    struct Factors {
        let hourlyHeadroom: Double
        let weeklyHeadroom: Double
        let hourlyPerHour: Double
        let weeklyPerHour: Double
    }

    /// A burn below this many points per hour counts as "not moving": the
    /// window outlives any planning horizon, so exhaustion is unbounded.
    static let idleBurn: Double = 0.25
    /// EMA factor over per-hour consumption rates, oldest sample first.
    private static let emaAlpha = 0.3
    /// Spans shorter than this are noise: two passive readings seconds apart
    /// would produce a wildly extrapolated rate.
    private static let minSpanSeconds: Double = 60
    /// History samples older than a day stop counting as the current
    /// headroom — a long-gone reading must not pose as fresh.
    private static let freshWindow: TimeInterval = 24 * 3600

    /// Consumption rate over `(unixSeconds, remaining)` samples, oldest
    /// first. A jump up is a window reset, not negative consumption, and is
    /// skipped; every other delta contributes `points lost per hour of the
    /// span` to an EMA, so one noisy pair cannot dominate a quiet stretch.
    static func drainPerHour(_ samples: [(Double, Double)]) -> Double {
        var ema: Double?
        for pair in zip(samples, samples.dropFirst()) {
            let span = pair.1.0 - pair.0.0
            guard span >= minSpanSeconds else { continue }
            let consumed = pair.0.1 - pair.1.1
            guard consumed > 0 else { continue }
            let rate = consumed / span * 3600
            ema = ema.map { $0 * (1 - emaAlpha) + rate * emaAlpha } ?? rate
        }
        return ema ?? 0
    }

    /// Factors for one account: rates from the history samples, headroom from
    /// the last fresh sample with the live quota reading as the fallback.
    static func factors(account: CodexAccount, samples: [QuotaHistorySample]) -> Factors {
        let now = Date().timeIntervalSince1970
        let hourly: [(Double, Double)] = samples.compactMap { sample in
            sample.hourly.map { (sample.at.timeIntervalSince1970, $0) }
        }
        let weekly: [(Double, Double)] = samples.compactMap { sample in
            sample.weekly.map { (sample.at.timeIntervalSince1970, $0) }
        }
        let last = samples.last
        let fresh = last.map { now - $0.at.timeIntervalSince1970 <= freshWindow } ?? false
        let fallbackHourly = account.quota?.hourlyRemainingPercent ?? 100
        let fallbackWeekly = account.quota?.weeklyRemainingPercent ?? 100
        return Factors(
            hourlyHeadroom: fresh ? (last?.hourly ?? fallbackHourly) : (samples.isEmpty ? fallbackHourly : 100),
            weeklyHeadroom: fresh ? (last?.weekly ?? fallbackWeekly) : (samples.isEmpty ? fallbackWeekly : 100),
            hourlyPerHour: drainPerHour(hourly),
            weeklyPerHour: drainPerHour(weekly)
        )
    }

    /// Hours until the window runs dry at the given burn rate. `nil` means
    /// the account is effectively idle or already empty.
    static func hoursToExhaustion(headroom: Double, burnPerHour: Double) -> Double? {
        guard burnPerHour >= idleBurn, headroom > 0 else { return nil }
        return headroom / burnPerHour
    }

    /// The stronger of the two window burns, in points per hour.
    static func dominant(_ factors: Factors) -> Double {
        max(factors.hourlyPerHour, factors.weeklyPerHour)
    }
}
