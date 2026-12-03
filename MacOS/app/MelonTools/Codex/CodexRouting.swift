import Foundation

/// High-level pool routing strategies, inspired by the account modes other
/// Codex tools offer: auto, quota-first, plan-first, expiry-first and a
/// manual order. The planner turns the chosen mode plus per-account limits,
/// “always first” and “backup” roles into the concrete account order that
/// the gateway follows (higher priority = used sooner, next account takes
/// over automatically when the leader runs out or hits a user limit).
enum CodexRoutingStrategy: String, CaseIterable, Identifiable {
    case auto
    case quotaHighFirst
    case quotaLowFirst
    case planHighFirst
    case planLowFirst
    case expirySoonFirst
    case survivalFirst
    case scored
    case custom

    var id: String { rawValue }

    /// Migrates legacy stored values (“round-robin”, “fill-first”).
    static func migrate(_ raw: String?) -> CodexRoutingStrategy {
        switch raw {
        case "fill-first": return .custom
        case "round-robin": return .auto
        default: return raw.flatMap(CodexRoutingStrategy.init(rawValue:)) ?? .auto
        }
    }

    var title: String {
        switch self {
        case .auto: return L("Auto (recommended)")
        case .quotaHighFirst: return L("Most quota left first")
        case .quotaLowFirst: return L("Least quota left first")
        case .planHighFirst: return L("Top plan first")
        case .planLowFirst: return L("Lower plan first")
        case .expirySoonFirst: return L("Expiring soon first")
        case .survivalFirst: return L("Longest survival first")
        case .scored: return L("Scored (weight packs)")
        case .custom: return L("Manual order")
        }
    }

    var hint: String {
        switch self {
        case .auto:
            return L("The “always first” account leads; then the one with the most quota left. Backups go last.")
        case .quotaHighFirst:
            return L("The account with the most quota left is used first.")
        case .quotaLowFirst:
            return L("The account with the least quota left is used first — it drains before switching.")
        case .planHighFirst:
            return L("Higher-tier subscriptions are used first.")
        case .planLowFirst:
            return L("Lower-tier subscriptions are used first.")
        case .expirySoonFirst:
            return L("The account whose subscription ends soonest is used first.")
        case .survivalFirst:
            return L("Burn rate from quota history: the account that will last longest at its current spend goes first.")
        case .scored:
            return L("A weighted sum of factors: headroom, reset proximity, burn rate, plan tiers. Pick the weight set below.")
        case .custom:
            return L("Order is set with the arrows; limits and the backup role still apply.")
        }
    }
}

/// Weight set of the `scored` strategy — mode packs in OmniRoute terms.
/// Factors without a MelonTools signal (latency, answer quality, task fit)
/// are deliberately absent instead of guessed.
enum CodexScoringMode: String, CaseIterable, Identifiable {
    case shipFast
    case costSaver
    case qualityFirst
    case reliabilityFirst
    case chaos

    var id: String { rawValue }

    var title: String {
        switch self {
        case .shipFast: return L("Ship fast")
        case .costSaver: return L("Cost saver")
        case .qualityFirst: return L("Quality first")
        case .reliabilityFirst: return L("Reliability first")
        case .chaos: return L("Chaos")
        }
    }

    var hint: String {
        switch self {
        case .shipFast:
            return L("Keeps the current leader and only steps aside when it is actually running out.")
        case .costSaver:
            return L("Burns the windows closest to reset and the cheapest plans first, avoids hot burners.")
        case .qualityFirst:
            return L("Higher plans go first — the pack for users who route the premium accounts up front.")
        case .reliabilityFirst:
            return L("Maximum headroom and slow burn: the order rarely changes.")
        case .chaos:
            return L("A deterministic random order by id — spread the load without micro-managing.")
        }
    }
}

/// Why the planner pauses one account. The cause feeds the localized reason
/// text and the pool-wide pause banner; `blockReason` stays the display form.
enum CodexBlockCause: String, Codable, Equatable {
    case hourlyExhausted = "hourly_exhausted"
    case weeklyExhausted = "weekly_exhausted"
    case hourlyReserve = "hourly_reserve"
    case weeklyReserve = "weekly_reserve"

    var window: QuotaNotificationWindow {
        switch self {
        case .hourlyExhausted, .hourlyReserve: return .hourly
        case .weeklyExhausted, .weeklyReserve: return .weekly
        }
    }

    var isReserve: Bool {
        self == .hourlyReserve || self == .weeklyReserve
    }
}

/// Pure routing planner: accounts in, effective order out. No side effects so
/// the same result can feed both the gateway priorities and the UI.
enum CodexRoutingPlanner {
    struct Resolution {
        /// Account ids from the first account to the last (highest priority first).
        var orderedIds: [String]
        /// Accounts currently paused because a user limit was reached.
        var blocked: Set<String>
        /// Human-readable reason for every paused account.
        var blockReasons: [String: String]
    }

    /// Returns the cause that pauses this account, or nil when it may be used.
    /// A limit of 0 (or none) means “no limit”. Quota readings older than
    /// `quotaFreshness` never block — a stale gauge must not park an account.
    /// Exhaustion wins over a reserve: a reserve can be lifted, a zero window
    /// cannot.
    static func blockCause(_ account: CodexAccount) -> CodexBlockCause? {
        // A persisted pause is authoritative. It is cleared by the store only
        // after a fresh reading above the reserve (or a confirmed reset), so
        // stale data must never lift it by itself.
        if let block = account.quotaBlock, reserveStillEnabled(block.cause, account: account) {
            return block.cause
        }
        guard let quota = account.quota, quotaIsFresh(account) else { return nil }
        return quotaBlockCause(
            quota: quota,
            hourlyReserve: account.hourlyReservePercent,
            weeklyReserve: account.weeklyReservePercent,
            isFresh: true
        )
    }

    /// Exact gate over one quota reading. No epsilon and no hidden margin:
    /// `remaining <= reserve` pauses the account.
    static func quotaBlockCause(
        quota: CodexQuota,
        hourlyReserve: Int?,
        weeklyReserve: Int?,
        isFresh: Bool
    ) -> CodexBlockCause? {
        guard isFresh else { return nil }
        if let remaining = quota.hourlyRemainingPercent, remaining <= 0 {
            return .hourlyExhausted
        }
        if let remaining = quota.weeklyRemainingPercent, remaining <= 0 {
            return .weeklyExhausted
        }
        if let hourlyLimit = hourlyReserve, hourlyLimit > 0,
           let remaining = quota.hourlyRemainingPercent, remaining <= Double(hourlyLimit) {
            return .hourlyReserve
        }
        if let weeklyLimit = weeklyReserve, weeklyLimit > 0,
           let remaining = quota.weeklyRemainingPercent, remaining <= Double(weeklyLimit) {
            return .weeklyReserve
        }
        return nil
    }

    /// A stored reserve pause stops applying when the user removes that
    /// reserve. Exhaustion blocks stay until quota recovers.
    private static func reserveStillEnabled(_ cause: CodexBlockCause, account: CodexAccount) -> Bool {
        switch cause {
        case .hourlyReserve: return (account.hourlyReservePercent ?? 0) > 0
        case .weeklyReserve: return (account.weeklyReservePercent ?? 0) > 0
        case .hourlyExhausted, .weeklyExhausted: return true
        }
    }

    /// True when a persisted pause has recovered under a fresh reading. The
    /// store calls this before it re-enables the gateway auth file.
    static func blockRecovered(
        _ block: CodexQuotaBlock,
        quota: CodexQuota,
        hourlyReserve: Int?,
        weeklyReserve: Int?,
        isFresh: Bool
    ) -> Bool {
        guard isFresh else { return false }
        let remaining: Double?
        switch block.cause {
        case .hourlyExhausted, .hourlyReserve:
            remaining = quota.hourlyRemainingPercent
        case .weeklyExhausted, .weeklyReserve:
            remaining = quota.weeklyRemainingPercent
        }
        guard let remaining else { return false }
        let floor: Double
        switch block.cause {
        case .hourlyReserve: floor = Double(hourlyReserve ?? 0)
        case .weeklyReserve: floor = Double(weeklyReserve ?? 0)
        case .hourlyExhausted, .weeklyExhausted: floor = 0
        }
        return remaining > floor
    }

    /// Returns the reason this account is paused, or nil when it may be used.
    /// A limit of 0 (or none) means “no limit”. Quota readings older than
    /// `quotaFreshness` never block — a stale gauge must not park an account.
    static func blockReason(_ account: CodexAccount) -> String? {
        if account.poolEnabled == false { return L("Disabled from pool") }
        guard let cause = blockCause(account) else { return nil }
        // Prefer the persisted reading: it is what actually stopped routing,
        // even if the live gauge has moved a little since then.
        if let block = account.quotaBlock, block.cause == cause {
            switch cause {
            case .hourlyExhausted:
                return String(format: L("5-hour quota exhausted — stopped at %@"), block.actualText)
            case .weeklyExhausted:
                return String(format: L("weekly quota exhausted — stopped at %@"), block.actualText)
            case .hourlyReserve:
                return String(
                    format: L("5-hour quota stopped at %@ (limit %d%%)"),
                    block.actualText,
                    account.hourlyReservePercent ?? block.thresholdPercent ?? 0
                )
            case .weeklyReserve:
                return String(
                    format: L("weekly quota stopped at %@ (limit %d%%)"),
                    block.actualText,
                    account.weeklyReservePercent ?? block.thresholdPercent ?? 0
                )
            }
        }
        guard let quota = account.quota else { return nil }
        switch cause {
        case .hourlyExhausted:
            return L("5-hour quota exhausted")
        case .weeklyExhausted:
            return L("weekly quota exhausted")
        case .hourlyReserve:
            guard let remaining = quota.hourlyRemainingPercent,
                  let hourlyLimit = account.hourlyReservePercent else { return nil }
            return String(
                format: L("5-hour quota left %@ ≤ %d%%"),
                CodexQuotaBlock.percentText(remaining),
                hourlyLimit
            )
        case .weeklyReserve:
            guard let remaining = quota.weeklyRemainingPercent,
                  let weeklyLimit = account.weeklyReservePercent else { return nil }
            return String(
                format: L("weekly quota left %@ ≤ %d%%"),
                CodexQuotaBlock.percentText(remaining),
                weeklyLimit
            )
        }
    }

    /// How long a quota reading stays believable.
    static let quotaFreshness: TimeInterval = 1800

    static func quotaIsFresh(_ account: CodexAccount) -> Bool {
        guard let updated = account.quotaUpdatedAt else { return false }
        let maxAge = account.quotaSource == "gateway" ? CodexLiveQuota.maxSignalAge : quotaFreshness
        let age = Date().timeIntervalSince(updated)
        return age >= -5 && age <= maxAge
    }

    /// Degenerate variant without burn data: `survivalFirst` and `scored`
    /// then fall back to headroom-only ordering.
    static func resolve(accounts: [CodexAccount], strategy: CodexRoutingStrategy, manualOrder: [String]) -> Resolution {
        resolve(accounts: accounts, strategy: strategy, manualOrder: manualOrder, scoringMode: .shipFast, burnFactors: [:])
    }

    /// Full variant: `scoringMode` selects the weight set of the `scored`
    /// strategy, `burnFactors` carries per-account burn rates (see
    /// `BurnRate.factors`). Callers that already touch the quota history
    /// should prefer this one, so previews match the real routing order.
    static func resolve(
        accounts: [CodexAccount],
        strategy: CodexRoutingStrategy,
        manualOrder: [String],
        scoringMode: CodexScoringMode,
        burnFactors: [String: BurnRate.Factors]
    ) -> Resolution {
        let now = Date().timeIntervalSince1970
        var manualIndex: [String: Int] = [:]
        for (index, id) in manualOrder.enumerated() where manualIndex[id] == nil {
            manualIndex[id] = index
        }

        var blocked: Set<String> = []
        var reasons: [String: String] = [:]
        for account in accounts {
            if let reason = blockReason(account) {
                blocked.insert(account.id)
                reasons[account.id] = reason
            }
        }

        // Grouping (always, in every mode): usable regular accounts, then
        // usable backups, then paused regular accounts, then paused backups.
        // Paused groups sink below usable ones so limits take effect first.
        func groupKey(_ account: CodexAccount) -> Int {
            switch (account.isBackup == true, blocked.contains(account.id)) {
            case (false, false): return 0
            case (true, false): return 1
            case (false, true): return 2
            case (true, true): return 3
            }
        }

        func quotaScore(_ account: CodexAccount) -> Double {
            let hourly = account.quota?.hourlyRemainingPercent ?? 100
            let weekly = account.quota?.weeklyRemainingPercent ?? 100
            return min(hourly, weekly)
        }

        func expiryDate(_ account: CodexAccount) -> Date? {
            guard let raw = account.subscriptionActiveUntil, !raw.isEmpty else { return nil }
            return ISO8601DateFormatter().date(from: raw)
        }

        let sorted = accounts.filter { $0.poolEnabled != false }.sorted { lhs, rhs in
            let leftGroup = groupKey(lhs)
            let rightGroup = groupKey(rhs)
            if leftGroup != rightGroup { return leftGroup < rightGroup }

            if strategy != .custom {
                let leftPreferred = lhs.preferredFirst == true ? 0 : 1
                let rightPreferred = rhs.preferredFirst == true ? 0 : 1
                if leftPreferred != rightPreferred { return leftPreferred < rightPreferred }
            }

            switch strategy {
            case .custom:
                let left = manualIndex[lhs.id] ?? Int.max
                let right = manualIndex[rhs.id] ?? Int.max
                if left != right { return left < right }
            case .auto, .quotaHighFirst:
                let left = quotaScore(lhs)
                let right = quotaScore(rhs)
                if left != right { return left > right }
            case .quotaLowFirst:
                let left = quotaScore(lhs)
                let right = quotaScore(rhs)
                if left != right { return left < right }
            case .planHighFirst:
                let left = planRank(lhs.planType)
                let right = planRank(rhs.planType)
                if left != right { return left > right }
            case .planLowFirst:
                let left = planRank(lhs.planType)
                let right = planRank(rhs.planType)
                if left != right { return left < right }
            case .expirySoonFirst:
                let left = expiryDate(lhs) ?? Date.distantFuture
                let right = expiryDate(rhs) ?? Date.distantFuture
                if left != right { return left < right }
            case .survivalFirst:
                let left = survivalHours(lhs, burnFactors[lhs.id])
                let right = survivalHours(rhs, burnFactors[rhs.id])
                if left != right { return left > right }
            case .scored:
                let left = packedScore(lhs, mode: scoringMode, burn: burnFactors[lhs.id], now: now)
                let right = packedScore(rhs, mode: scoringMode, burn: burnFactors[rhs.id], now: now)
                if left != right { return left > right }
            }

            let left = manualIndex[lhs.id] ?? Int.max
            let right = manualIndex[rhs.id] ?? Int.max
            if left != right { return left < right }
            return lhs.id < rhs.id
        }

        return Resolution(orderedIds: sorted.map(\.id), blocked: blocked, blockReasons: reasons)
    }

    /// Move across enabled neighbours without losing disabled accounts' saved
    /// slots. Hidden accounts must not consume a click in the manual queue.
    static func movingPriority(_ id: String, up: Bool, order: [String], accounts: [CodexAccount]) -> [String] {
        let enabled = Set(accounts.filter { $0.poolEnabled != false }.map(\.id))
        let visible = order.filter { enabled.contains($0) }
        guard let position = visible.firstIndex(of: id) else { return order }
        let neighbour = up ? position - 1 : position + 1
        guard visible.indices.contains(neighbour),
              let source = order.firstIndex(of: id),
              let target = order.firstIndex(of: visible[neighbour]) else { return order }
        var result = order
        result.swapAt(source, target)
        return result
    }

    /// Gateway priorities encode the pool *tier*, not the position inside it.
    /// The engine always serves the highest ready tier first and only then
    /// balances inside that tier, so equal values are what let the load
    /// actually rotate. Regular accounts share the top tier, backups the one
    /// below, and accounts the planner excluded get no priority at all — they
    /// are kept out by `disabled: true` instead.
    static func priorities(from orderedIds: [String], backupIds: Set<String> = []) -> [String: Int] {
        var values: [String: Int] = [:]
        for id in orderedIds {
            values[id] = backupIds.contains(id) ? backupPriority : regularPriority
        }
        return values
    }

    /// Tier values: a higher number wins. Backups stay one step below the
    /// regular accounts so they only take traffic once that tier is exhausted.
    static let regularPriority = 2
    static let backupPriority = 1

    /// Rough subscription tiers for plan-based modes. Keep this table in
    /// sync with Windows `routing.rs::plan_rank`.
    static func planRank(_ planType: String?) -> Int {
        switch (planType ?? "").lowercased() {
        case "free": return 0
        case "go": return 1
        case "plus": return 2
        case "prolite": return 3
        case "pro": return 4
        case "team", "business", "self_serve_business_usage_based": return 5
        case "enterprise", "enterprise_cbp_automation": return 6
        case "": return 0
        default: return 2
        }
    }

    // MARK: - Scored strategy and mode packs

    /// Weight of every factor per mode, in fixed order: headroom (min
    /// hourly/weekly), weekly headroom, 5-hour reset proximity, burn safety
    /// (slow consumption), cheaper plan first, higher plan first, preferred
    /// affinity. `chaos` ignores the table and orders by a deterministic
    /// per-account jitter. Mirrors Windows `routing.rs::pack_weights`.
    static func packWeights(_ mode: CodexScoringMode) -> [Double] {
        switch mode {
        case .shipFast: return [0.6, 0.3, 0.2, 0.3, 0.0, 0.0, 0.8]
        case .costSaver: return [0.9, 0.5, 0.6, 0.7, 0.8, 0.0, 0.2]
        case .qualityFirst: return [0.4, 0.3, 0.2, 0.3, 0.0, 0.9, 0.3]
        case .reliabilityFirst: return [0.7, 0.6, 0.2, 0.8, 0.0, 0.0, 0.4]
        case .chaos: return [0, 0, 0, 0, 0, 0, 0]
        }
    }

    /// Closeness of the next 5-hour reset: the closer it is, the more of the
    /// window can still be spent before it evaporates. `0.0` when unknown.
    static func resetProximity(_ account: CodexAccount, now: Double) -> Double {
        guard let resetAt = account.quota?.hourlyResetAt?.timeIntervalSince1970 else { return 0 }
        let hoursUntil = (resetAt - now) / 3600
        guard hoursUntil > 0 else { return 0 }
        return max(0, 1 - min(hoursUntil / 5, 1))
    }

    /// Deterministic 0…1 jitter from the account id (FNV-1a, the same table
    /// Windows hashes with): the chaos pack needs a stable rotation that
    /// survives re-renders, not a new lottery per pass.
    static func chaosJitter(_ id: String) -> Double {
        var hash: UInt64 = 0xcbf2_9ce4_8422_2325
        for byte in id.utf8 {
            hash ^= UInt64(byte)
            hash = hash &* 0x1000_0000_01b3
        }
        return Double(hash >> 11) / Double(1 << 53)
    }

    /// Hours left before the tighter of the two windows runs dry. `nil`
    /// (idle burn or nothing left) sorts as unbounded survival.
    static func survivalHours(_ account: CodexAccount, _ factors: BurnRate.Factors?) -> Double {
        let (hourly, weekly): (Double, Double) = factors.map { ($0.hourlyHeadroom, $0.weeklyHeadroom) }
            ?? (quotaHeadroom(account), quotaHeadroom(account))
        let rate = factors.map(BurnRate.dominant) ?? 0
        let hourlyLeft = BurnRate.hoursToExhaustion(headroom: hourly, burnPerHour: rate)
        let weeklyLeft = BurnRate.hoursToExhaustion(headroom: weekly, burnPerHour: rate)
        switch (hourlyLeft, weeklyLeft) {
        case let (a?, b?): return min(a, b)
        case let (a?, nil): return a
        case let (nil, b?): return b
        case (nil, nil): return Double.infinity
        }
    }

    /// The weighted factors of the `scored` strategy, normalized by the
    /// weight sum so adding a factor to a pack never rescales the others.
    static func packedScore(
        _ account: CodexAccount,
        mode: CodexScoringMode,
        burn: BurnRate.Factors?,
        now: Double
    ) -> Double {
        if mode == .chaos {
            return chaosJitter(account.id)
        }
        let weights = packWeights(mode)
        let burnSafety = burn.map { 1 - min(BurnRate.dominant($0) / 10, 1) } ?? 1
        let headroom = quotaHeadroom(account) / 100
        let weekly = (account.quota?.weeklyRemainingPercent ?? 100) / 100
        let values: [Double] = [
            headroom,
            weekly,
            resetProximity(account, now: now),
            burnSafety,
            1 - Double(planRank(account.planType)) / 6,
            Double(planRank(account.planType)) / 6,
            account.preferredFirst == true ? 1 : 0,
        ]
        let total = weights.reduce(0, +)
        guard total > 0 else { return headroom }
        return zip(values, weights).map(*).reduce(0, +) / total
    }

    /// Engine weight under the active strategy: classic strategies keep the
    /// quota-proportional weight; scored/survival replace it with the packed
    /// score or survival time, so the weighted-round-robin actually follows
    /// the pack instead of the raw remaining quota.
    static func engineWeight(
        _ account: CodexAccount,
        strategy: CodexRoutingStrategy,
        scoringMode: CodexScoringMode,
        burn: [String: BurnRate.Factors]
    ) -> Int {
        switch strategy {
        case .scored:
            let score = packedScore(account, mode: scoringMode, burn: burn[account.id], now: Date().timeIntervalSince1970)
            return max(1, Int((score * 10).rounded()))
        case .survivalFirst:
            let hours = survivalHours(account, burn[account.id])
            guard hours.isFinite else { return 10 }
            return max(1, Int((min(hours, 24) / 24 * 10).rounded()))
        default:
            return CodexGatewayService.quotaWeight(account)
        }
    }

    /// Remaining share of the tighter window, in points (0…100).
    private static func quotaHeadroom(_ account: CodexAccount) -> Double {
        let hourly = account.quota?.hourlyRemainingPercent ?? 100
        let weekly = account.quota?.weeklyRemainingPercent ?? 100
        return min(hourly, weekly)
    }
}
