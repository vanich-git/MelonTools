import Foundation

/// Key health: an escalation layer on top of the engine's own cooldowns.
///
/// The engine reroutes away from a failing credential and keeps its short
/// per-key cooldown internally. This store watches the `[usage]` telemetry
/// the gateway tail already feeds to `UsageStore`, counts failures per
/// `(provider, auth)` over a sliding window and keeps a longer, persisted
/// rest for credentials that keep tripping. It never reroutes and never
/// rewrites the config: the engine owns selection, this layer only observes,
/// escalates and reports.
///
/// State lives in `key-health.json` next to the model sources, so a rest
/// survives an app restart. Events missed while the app was down are not
/// replayed — the gateway log tail only spans the current run.
@MainActor
final class KeyHealthStore: ObservableObject {
    static let shared = KeyHealthStore()

    /// Failures older than this leave the window: fifteen minutes, the same
    /// span the routing review windows use.
    private static let windowSeconds: TimeInterval = 900
    /// Ordinary failures (429, 5xx, transport): a busy pool sees several per
    /// minute during an upstream hiccup, so the bar is high.
    private static let apiKeyThreshold = 12
    /// Subscription accounts (codex, antigravity) burn real quota on every
    /// retry.
    private static let oauthThreshold = 8
    /// 400/401/403/404 mean the credential or the model is simply wrong:
    /// three strikes are plenty.
    private static let hardThreshold = 3
    private static let hardStatuses: Set<Int> = [400, 401, 403, 404]
    /// Escalating rests: the first trip is short (the engine's own cooldown
    /// already covers a transient blip), the fourth parks the credential for
    /// half an hour.
    private static let ladder: [TimeInterval] = [60, 120, 600, 1800]
    /// One trip toast per credential per ten minutes.
    private static let toastDebounce: TimeInterval = 600
    /// Successes in a row that step the escalation level back down.
    private static let recoveryStreak = 3

    struct Entry: Codable {
        var failures: [TimeInterval] = []
        var level = 0
        var cooldownUntil: TimeInterval = 0
        var okStreak = 0
        var lastStatus = 0
        var lastModel = ""
        var lastTripAt: TimeInterval = 0
        var notifiedAt: TimeInterval = 0
        var notifiedLevel = 0
    }

    struct ModelEntry: Codable {
        var failures: [TimeInterval] = []
        var lastStatus = 0
        var lastAuth = ""
    }

    struct Snapshot: Codable {
        var entries: [String: Entry] = [:]
        var models: [String: ModelEntry] = [:]
    }

    /// One chip row for the provider pages; `auth` arrives verbatim from the
    /// telemetry, the view maps it to a friendly label by key tail.
    struct KeyChip: Identifiable, Equatable {
        let id: String
        let auth: String
        let cooling: Bool
        let secondsLeft: Int
        let failures: Int
    }

    struct Trip {
        let provider: String
        let auth: String
        let restSeconds: TimeInterval
        let failures: Int
        let escalated: Bool
    }

    /// Per-provider chips for the UI, rebuilt after every change.
    @Published private(set) var providers: [String: [KeyChip]] = [:]

    private var snapshot = Snapshot()
    private var pendingTrips: [Trip] = []
    private var loaded = false
    private var dirty = false
    private let storeURL: URL

    /// `storeURL` is injectable so tests can use an isolated file.
    init(storeURL: URL? = nil) {
        self.storeURL = storeURL ?? CodexStore.supportDir.appendingPathComponent("key-health.json")
    }

    // MARK: - Feeding

    /// One finished request from the gateway log tail. Cheap and incremental:
    /// the log tail calls this right next to `UsageStore.record`.
    func record(_ record: CodexGatewayService.UsageRecord) {
        loadIfNeeded()
        apply(record: record, now: Date().timeIntervalSince1970)
        dirty = true
    }

    /// The quota-scheduler pass: prunes the window, persists dirty state,
    /// publishes the chips and drains the trip buffer into the opt-in toast.
    /// Rides the same cadence as the quota refresh, so notifications fire
    /// even when the window sits in the tray.
    func tick() {
        loadIfNeeded()
        let now = Date().timeIntervalSince1970
        prune(now: now)
        if dirty {
            persist()
            dirty = false
            publish()
        }
        postToasts(now: now)
    }

    // MARK: - State machine

    private func apply(record: CodexGatewayService.UsageRecord, now: TimeInterval) {
        guard !record.auth.isEmpty, record.auth != "none", now - record.time.timeIntervalSince1970 <= Self.windowSeconds else { return }
        let key = "\(record.provider)|\(record.auth)"
        var entry = snapshot.entries[key] ?? Entry()
        entry.lastStatus = record.status
        entry.lastModel = record.model
        if (200..<300).contains(record.status) {
            // A live credential answers: every full streak of successes after
            // the rest expired steps one ladder level down.
            entry.okStreak += 1
            if entry.okStreak >= Self.recoveryStreak, now >= entry.cooldownUntil {
                entry.level = max(0, entry.level - 1)
                entry.okStreak = 0
            }
            snapshot.entries[key] = entry
            return
        }
        entry.okStreak = 0
        entry.failures.append(record.time.timeIntervalSince1970)
        pruneFailures(&entry.failures, now: now)
        if entry.failures.count >= Self.threshold(provider: record.provider, status: record.status),
           now >= entry.cooldownUntil {
            let index = min(entry.level, Self.ladder.count - 1)
            let rest = Self.ladder[index]
            entry.cooldownUntil = now + rest
            entry.lastTripAt = now
            pendingTrips.append(Trip(
                provider: record.provider,
                auth: record.auth,
                restSeconds: rest,
                failures: entry.failures.count,
                escalated: entry.level > 0
            ))
            entry.level = min(entry.level + 1, Self.ladder.count)
        }
        snapshot.entries[key] = entry
        if !record.model.isEmpty {
            let modelKey = "\(record.provider)|\(record.model)"
            var model = snapshot.models[modelKey] ?? ModelEntry()
            model.lastStatus = record.status
            model.lastAuth = record.auth
            model.failures.append(record.time.timeIntervalSince1970)
            pruneFailures(&model.failures, now: now)
            snapshot.models[modelKey] = model
        }
    }

    private func prune(now: TimeInterval) {
        for key in snapshot.entries.keys {
            var entry = snapshot.entries[key] ?? Entry()
            pruneFailures(&entry.failures, now: now)
            snapshot.entries[key] = entry
        }
        for key in snapshot.models.keys {
            var model = snapshot.models[key] ?? ModelEntry()
            pruneFailures(&model.failures, now: now)
            snapshot.models[key] = model
        }
        // Forget credentials with nothing to report for a day.
        snapshot.entries = snapshot.entries.filter { _, entry in
            entry.level > 0 || now < entry.cooldownUntil || !entry.failures.isEmpty
                || now - entry.lastTripAt <= 24 * 3600
        }
        snapshot.models = snapshot.models.filter { _, model in !model.failures.isEmpty }
    }

    private func pruneFailures(_ failures: inout [TimeInterval], now: TimeInterval) {
        failures.removeAll { now - $0 > Self.windowSeconds }
    }

    private static func threshold(provider: String, status: Int) -> Int {
        if hardStatuses.contains(status) { return hardThreshold }
        switch provider {
        case "codex", "antigravity":
            return oauthThreshold
        default:
            return apiKeyThreshold
        }
    }

    // MARK: - Toasts

    private func postToasts(now: TimeInterval) {
        guard !pendingTrips.isEmpty else { return }
        let trips = pendingTrips
        pendingTrips.removeAll()
        guard UserDefaults.standard.bool(forKey: "keyHealthNotifications") else { return }
        for trip in trips where shouldNotify(trip: trip, now: now) {
            markNotified(trip: trip, now: now)
            let minutes = max(1, Int(trip.restSeconds / 60))
            let tail = String(trip.auth.suffix(6))
            Task { await MTNotificationCenter.requestAuthorizationIfNeeded() }
            MTNotificationCenter.post(
                title: L("Provider key cooling down"),
                body: String(
                    format: L("%@ · key %@… rests %d min after %d failures"),
                    trip.provider, tail, minutes, trip.failures
                ),
                identifier: "key-health-\(trip.provider)-\(trip.auth)-\(Int(now))"
            )
            return
        }
    }

    private func shouldNotify(trip: Trip, now: TimeInterval) -> Bool {
        let key = "\(trip.provider)|\(trip.auth)"
        guard let entry = snapshot.entries[key] else { return false }
        return now - entry.notifiedAt >= Self.toastDebounce || trip.escalated
    }

    private func markNotified(trip: Trip, now: TimeInterval) {
        let key = "\(trip.provider)|\(trip.auth)"
        var entry = snapshot.entries[key] ?? Entry()
        entry.notifiedAt = now
        entry.notifiedLevel = entry.level
        snapshot.entries[key] = entry
        dirty = true
    }

    // MARK: - Persistence and UI

    private func publish() {
        let now = Date().timeIntervalSince1970
        var grouped: [String: [KeyChip]] = [:]
        for (key, entry) in snapshot.entries {
            let parts = key.split(separator: "|", maxSplits: 1)
            guard parts.count == 2 else { continue }
            let provider = String(parts[0])
            let auth = String(parts[1])
            let cooling = now < entry.cooldownUntil
            let chip = KeyChip(
                id: key,
                auth: auth,
                cooling: cooling,
                secondsLeft: cooling ? Int(entry.cooldownUntil - now) : 0,
                failures: entry.failures.count
            )
            grouped[provider, default: []].append(chip)
        }
        providers = grouped.mapValues { $0.sorted { $0.auth < $1.auth } }
    }

    private func loadIfNeeded() {
        guard !loaded else { return }
        loaded = true
        if let data = try? Data(contentsOf: storeURL),
           let decoded = try? JSONDecoder().decode(Snapshot.self, from: data) {
            snapshot = decoded
            // Publish immediately: after a restart the persisted rests must be
            // visible without waiting for the first new telemetry line.
            publish()
        }
    }

    private func persist() {
        guard let data = try? JSONEncoder().encode(snapshot) else { return }
        let directory = storeURL.deletingLastPathComponent()
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        do {
            try data.write(to: storeURL, options: .atomic)
            try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: storeURL.path)
        } catch {
            // Health tracking is diagnostic; a failed write must never take
            // the gateway down with it.
        }
    }
}
