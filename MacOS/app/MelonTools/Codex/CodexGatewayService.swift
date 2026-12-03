import Foundation
import Combine
import CryptoKit
import os

/// Manages the local Codex API gateway (CLIProxyAPI sidecar) — a single shared service.
///
/// Lifecycle rules (v1.1.0):
/// - One instance for the whole app (`shared`): dashboard, API view and menu bar all observe the same state.
/// - Before spawning, the service health-checks the port. A healthy gateway is *adopted*, not duplicated.
/// - PIDs are tracked in `gateway.pid`; stop sends SIGTERM, waits, then SIGKILL.
/// - On app quit the gateway stops only if the "stop on quit" setting is on (default off).
@MainActor
final class CodexGatewayService: ObservableObject {
    static let shared = CodexGatewayService()

    private static let logger = Logger(subsystem: "dev.melontools.app", category: "Gateway")

    enum Status: Equatable {
        case stopped
        case starting
        case running(baseURL: String)
        case failed(String)

        var label: String {
            switch self {
            case .stopped: return L("stopped")
            case .starting: return L("starting")
            case .running: return L("running")
            case .failed: return L("failed")
            }
        }
    }

    struct QoSMetric: Identifiable, Equatable {
        let id = UUID()
        let time: Date
        let auth: String
        let model: String
        let ttftMS: Int?
        let cooldownSeconds: Int?
        let strike: Int?
        let timedOut: Bool
    }

    struct UsageRecord: Identifiable, Equatable {
        let id = UUID()
        let time: Date
        let model: String
        let provider: String
        let auth: String
        let inputTokens: Int
        let outputTokens: Int
        let mode: String
        let status: Int
    }

    struct GatewayRequest: Identifiable {
        let id = UUID()
        let time: Date
        let method: String
        let path: String
        let status: Int
        let duration: String
    }

    @Published private(set) var status: Status = .stopped
    @Published private(set) var lastError: String?
    // The request journal and the log tail are NOT published: no view renders
    // them, and every publish would invalidate every observer of the service
    // on each gateway log line (dozens per second under agent load).
    private(set) var logLines: [String] = []
    private(set) var requests: [GatewayRequest] = []
    @Published private(set) var adopted = false
    @Published private(set) var lastQoS: QoSMetric?
    @Published private(set) var qosHistory: [QoSMetric] = []
    @Published private(set) var lastUsage: UsageRecord?
    @Published private(set) var usageHistory: [UsageRecord] = []
    @Published private(set) var isStarting = false
    @Published private(set) var checkResult: String?
    /// Whether the last check proved the gateway end to end. A reachable
    /// gateway whose upstream model probe failed is not a working route, so
    /// this stays false and the result line says which part failed.
    @Published private(set) var checkPassed = false
    /// True when `/v1/models` answered: the local gateway itself is healthy and
    /// only the upstream model probe failed. Kept apart from `checkPassed` so
    /// an upstream 429/402 is never reported as a broken gateway.
    @Published private(set) var checkGatewayReachable = false
    @Published private(set) var isChecking = false

    private var process: Process?
    private var healthTimer: Timer?
    private var startupProbeTask: Task<Void, Never>?
    private var logTailTimer: Timer?
    private var logReadOffset: UInt64 = 0
    private var logRemainder = ""
    private var userInitiatedStop = false
    private var rotatingLog = false
    /// Proxy URL currently written into config.yaml. The health timer compares
    /// it with the live system proxy so a PAC/VPN change is picked up without
    /// restarting the gateway.
    private var appliedProxyURL = ""

    /// Last YAML handed to the engine by this process. The engine rewrites
    /// config.yaml itself after every reload (`persistConfigAsync` replaces the
    /// plaintext management secret with its bcrypt hash), so comparing with the
    /// bytes on disk would keep restoring the plaintext version and trigger a
    /// reload storm. Compare the intent instead.
    private var lastWrittenConfig: String?
    private var configWriteWork: DispatchWorkItem?
    private static let configWriteDebounce: TimeInterval = 0.35

    // MARK: - Settings (persisted)

    @Published var port: Int = UserDefaults.standard.object(forKey: "gatewayPort") as? Int ?? 18317 {
        didSet { UserDefaults.standard.set(port, forKey: "gatewayPort") }
    }
    @Published var apiKey: String = AppRuntime.isTesting
        ? "test-gateway-key-not-persisted"
        : CodexGatewayService.loadStoredApiKey() {
        didSet {
            guard !AppRuntime.isTesting else { return }
            CodexGatewayService.saveStoredApiKey(apiKey)
        }
    }

    /// Credential selection strategy (`routing.strategy` in config.yaml).
    ///
    /// The default, “weighted-round-robin”, rotates inside the highest ready
    /// priority tier and weights the picks, so the load spreads across the
    /// whole pool instead of draining one account at a time. Tier membership
    /// and the weight per account come from the auth files that the pool
    /// planner writes (`priority` = tier, `weight` = share).
    enum GatewayStrategy: String, CaseIterable, Identifiable {
        case weighted
        case roundRobin
        case fillFirst

        var id: String { rawValue }

        var engineValue: String {
            switch self {
            case .weighted: return "weighted-round-robin"
            case .roundRobin: return "round-robin"
            case .fillFirst: return "fill-first"
            }
        }

        var title: String {
            switch self {
            case .weighted: return L("Weighted round-robin")
            case .roundRobin: return L("Round-robin")
            case .fillFirst: return L("Fill first")
            }
        }

        var detail: String {
            switch self {
            case .weighted:
                return L("Spreads requests inside the highest ready tier, weighted by each account's share.")
            case .roundRobin:
                return L("Rotates credentials in order, regardless of the cached quota.")
            case .fillFirst:
                return L("Uses the first ready credential until it fails, then moves to the next one.")
            }
        }
    }

    private static let strategyKey = "gatewayRoutingStrategy"
    private static let affinityKey = "gatewaySessionAffinity"
    private static let affinityTTLKey = "gatewaySessionAffinityTTL"
    private static let retryKey = "gatewayRequestRetry"
    private static let cooldownKey = "gatewayTransientCooldown"

    static var gatewayStrategy: GatewayStrategy {
        get {
            let raw = UserDefaults.standard.string(forKey: strategyKey) ?? ""
            return GatewayStrategy(rawValue: raw) ?? .weighted
        }
        set { UserDefaults.standard.set(newValue.rawValue, forKey: strategyKey) }
    }

    /// Engine value written to `routing.strategy`.
    static var gatewayRoutingStrategy: String { gatewayStrategy.engineValue }

    static var gatewaySessionAffinity: Bool {
        get {
            UserDefaults.standard.object(forKey: affinityKey) as? Bool ?? true
        }
        set { UserDefaults.standard.set(newValue, forKey: affinityKey) }
    }

    static var gatewaySessionAffinityTTL: String {
        get { UserDefaults.standard.string(forKey: affinityTTLKey) ?? "2h" }
        set { UserDefaults.standard.set(newValue, forKey: affinityTTLKey) }
    }

    static var gatewayRequestRetry: Int {
        get {
            guard UserDefaults.standard.object(forKey: retryKey) != nil else { return 2 }
            return UserDefaults.standard.integer(forKey: retryKey)
        }
        set { UserDefaults.standard.set(newValue, forKey: retryKey) }
    }

    static var gatewayTransientCooldown: Int {
        get {
            guard UserDefaults.standard.object(forKey: cooldownKey) != nil else { return 60 }
            return UserDefaults.standard.integer(forKey: cooldownKey)
        }
        set { UserDefaults.standard.set(newValue, forKey: cooldownKey) }
    }

    /// Writes the routing block again after the Routing screen changes it.
    func applyRoutingSettings() {
        guard isRunning else { return }
        scheduleConfigWrite(reason: "routing settings")
        auditLog("routing settings changed: strategy=\(Self.gatewayRoutingStrategy) affinity=\(Self.gatewaySessionAffinity)")
    }

    /// Auth-file collision guard: two accounts whose display names sanitize to
    /// the same string would silently overwrite each other's gateway file and
    /// drop one account from routing. The id suffix makes names unique.
    nonisolated static func authFileName(for account: CodexAccount) -> String {
        let base = account.displayName
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: ":", with: "_")
            .replacingOccurrences(of: " ", with: "_")
        let idSuffix = String(account.id.suffix(8))
        return "codex-\(base)-\(idSuffix).json"
    }

    /// Property observers do not fire during initialization, so persist the
    /// initial port explicitly. The key is persisted by its didSet-less init
    /// path via `saveStoredApiKey`.
    init() {
        // XCTest uses this executable as its host, so merely building a view
        // can construct this singleton. Tests must not rewrite the user's port,
        // key or legacy defaults; they use explicit temp configs instead.
        guard !AppRuntime.isTesting else { return }
        UserDefaults.standard.set(port, forKey: "gatewayPort")
        CodexGatewayService.saveStoredApiKey(apiKey)
        // Migrate away from the legacy UserDefaults location.
        UserDefaults.standard.removeObject(forKey: "gatewayApiKey")
        Self.migrateStreamBootstrapTimeout()
    }

    /// Stored in a dedicated 0600 file (not UserDefaults / not the world-
    /// readable plist) so the key stays off the default 0644 plist.
    static func apiKeyFile() -> URL {
        CodexStore.supportDir
            .appendingPathComponent("gateway", isDirectory: true)
            .appendingPathComponent("api-key")
    }

    static func loadStoredApiKey() -> String {
        let url = apiKeyFile()
        if let data = SecureFile.read(url),
           let value = String(data: data, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines),
           !value.isEmpty {
            return value
        }
        // One-time migration from the legacy UserDefaults location.
        if let legacy = UserDefaults.standard.string(forKey: "gatewayApiKey"), !legacy.isEmpty {
            saveStoredApiKey(legacy)
            UserDefaults.standard.removeObject(forKey: "gatewayApiKey")
            return legacy
        }
        return generateKey()
    }

    static func saveStoredApiKey(_ value: String) {
        let url = apiKeyFile()
        try? SecureFile.write(value, to: url)
    }

    /// Management API secret for the sidecar (never empty). Kept next to the
    /// access key with the same 0600 permissions.
    static func managementSecretFile() -> URL {
        CodexStore.supportDir
            .appendingPathComponent("gateway", isDirectory: true)
            .appendingPathComponent("management-secret")
    }

    static let managementSecret: String = {
        let url = managementSecretFile()
        if let data = SecureFile.read(url),
           let value = String(data: data, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines),
           !value.isEmpty {
            return value
        }
        let generated = "melon-mgmt-" + UUID().uuidString.replacingOccurrences(of: "-", with: "")
        try? SecureFile.write(generated, to: url)
        return generated
    }()

    static func generateKey() -> String {
        "melon-" + UUID().uuidString.replacingOccurrences(of: "-", with: "").prefix(24)
    }

    /// Rotate the gateway key and immediately rewrite both the engine config
    /// and the Codex provider token. Without the second write, Codex keeps the
    /// old bearer and starts returning 401.
    func rotateAPIKey() {
        let previous = apiKey
        apiKey = Self.generateKey()
        do {
            try flushConfigWrite(reason: "api key rotated")
            if codexRoute == .melon {
                _ = enableCodexRoute()
            }
            auditLog("api key rotated and config/route rewritten")
        } catch {
            apiKey = previous
            lastError = L("Could not rotate the API key") + ": \(error.localizedDescription)"
        }
    }

    var baseURL: String { "http://127.0.0.1:\(port)" }

    // MARK: - Paths

    static var gatewayDir: URL {
        let dir = CodexStore.supportDir.appendingPathComponent("gateway", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        try? FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: dir.path)
        return dir
    }

    static var authDir: URL {
        let dir = gatewayDir.appendingPathComponent("auths", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        try? FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: dir.path)
        return dir
    }

    var configPath: String { Self.gatewayDir.appendingPathComponent("config.yaml").path }
    var logPath: String { Self.gatewayDir.appendingPathComponent("gateway.log").path }
    var pidPath: String { Self.gatewayDir.appendingPathComponent("gateway.pid").path }

    /// Locate the sidecar binary: app bundle resources → extracted embedded
    /// engine → dev build → PATH.
    static func locateBinary() -> String? {
        let fm = FileManager.default
        var candidates: [String] = []
        if let resourceURL = Bundle.main.resourceURL {
            candidates.append(resourceURL.appendingPathComponent("bin/cliproxyapi").path)
        }
        if let extracted = ensureEmbeddedEngine() {
            candidates.append(extracted.path)
        }
        // Dev fallback — only meaningful on the author's machine, but harmless
        // elsewhere (the path simply will not exist).
        #if DEBUG
        candidates.append(NSString(string: "~/Projects/MelonTools/build/cliproxyapi").expandingTildeInPath)
        // A PATH fallback is a convenience for local development only. Shipping
        // it would let any writable directory earlier in PATH run as the engine,
        // and the engine receives every provider key from the config.
        if let onPath = ShellService.which("cliproxyapi") { candidates.append(onPath) }
        #endif
        return candidates.first { fm.isExecutableFile(atPath: $0) }
    }

    /// Extract the compressed universal engine into Application Support once
    /// per bundle version. The bundle stays ~24 MB instead of ~139 MB, and the
    /// extracted copy is re-hashed before every launch so a tampered or
    /// half-written engine is replaced instead of executed.
    static func ensureEmbeddedEngine() -> URL? {
        if let cached = cachedEmbeddedEngine { return cached }
        guard !AppRuntime.isTesting,
              let resourceURL = Bundle.main.resourceURL else { return nil }
        let url = extractEngine(
            gzURL: resourceURL.appendingPathComponent("bin/cliproxyapi.gz"),
            hashURL: resourceURL.appendingPathComponent("bin/cliproxyapi.sha256"),
            targetDirectory: gatewayDir.appendingPathComponent("bin", isDirectory: true)
        )
        cachedEmbeddedEngine = url
        return url
    }

    private static var cachedEmbeddedEngine: URL?

    /// Extract and verify one compressed engine. Internal so the extraction
    /// path is covered by a unit test with a small gzip payload.
    static func extractEngine(gzURL: URL, hashURL: URL, targetDirectory: URL) -> URL? {
        let fm = FileManager.default
        guard fm.fileExists(atPath: gzURL.path),
              let hashText = try? String(contentsOf: hashURL, encoding: .utf8),
              let expected = hashText.split(whereSeparator: { $0.isWhitespace }).first.map(String.init),
              expected.count == 64 else { return nil }

        try? fm.createDirectory(at: targetDirectory, withIntermediateDirectories: true)
        try? fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: targetDirectory.path)
        let target = targetDirectory.appendingPathComponent("cliproxyapi")

        if sha256Hex(at: target) == expected {
            try? fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: target.path)
            return target
        }

        // Decompress to a hidden sibling, hash it, then rename atomically.
        let temp = targetDirectory.appendingPathComponent(".cliproxyapi.\(UUID().uuidString).tmp")
        guard fm.createFile(atPath: temp.path, contents: nil, attributes: [.posixPermissions: 0o700]) else {
            return nil
        }
        defer { try? fm.removeItem(at: temp) }
        do {
            let output = try FileHandle(forWritingTo: temp)
            defer { try? output.close() }
            let process = Process()
            process.executableURL = URL(fileURLWithPath: "/usr/bin/gzip")
            process.arguments = ["-dc", gzURL.path]
            process.standardInput = FileHandle.nullDevice
            process.standardOutput = output
            process.standardError = FileHandle.nullDevice
            try process.run()
            process.waitUntilExit()
            guard process.terminationStatus == 0,
                  sha256Hex(at: temp) == expected else {
                return nil
            }
            try? fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: temp.path)
            _ = try? fm.removeItem(at: target)
            try fm.moveItem(at: temp, to: target)
            return target
        } catch {
            return nil
        }
    }

    private static func sha256Hex(at url: URL) -> String? {
        guard let handle = try? FileHandle(forReadingFrom: url) else { return nil }
        defer { try? handle.close() }
        var hasher = SHA256()
        do {
            while let chunk = try handle.read(upToCount: 1024 * 1024), !chunk.isEmpty {
                hasher.update(data: chunk)
            }
        } catch {
            return nil
        }
        return hasher.finalize().map { String(format: "%02x", $0) }.joined()
    }

    // MARK: - Config generation

    /// Rewrite config.yaml after the Network/Proxy settings change. The engine
    /// watches the file; a running service picks up the new proxy without a
    /// restart.
    /// 0 disables the first-token watchdog. The engine watches config.yaml, so
    /// a running gateway picks the new threshold up without a restart.
    /// 180 s covers a thinking model that stays silent before its first visible
    /// delta; the old 60 s default cut those requests off.
    static let defaultStreamBootstrapTimeoutSeconds = 180

    static var streamBootstrapTimeoutSeconds: Int {
        let stored = UserDefaults.standard.object(forKey: "streamBootstrapTimeoutSeconds") as? Int
        return min(300, max(0, stored ?? Self.defaultStreamBootstrapTimeoutSeconds))
    }

    /// One-shot bump of the stored default. Users who never touched the switch
    /// still carry 60 in UserDefaults, so changing the fallback alone would not
    /// reach their live config. A deliberate 0 (watchdog off) or a custom value
    /// is preserved.
    static func migrateStreamBootstrapTimeout() {
        let defaults = UserDefaults.standard
        let marker = "streamBootstrapTimeoutMigratedTo180"
        guard !defaults.bool(forKey: marker) else { return }
        defaults.set(true, forKey: marker)
        if let stored = defaults.object(forKey: "streamBootstrapTimeoutSeconds") as? Int,
           stored == 60 {
            defaults.set(defaultStreamBootstrapTimeoutSeconds, forKey: "streamBootstrapTimeoutSeconds")
        }
    }

    func applyStreamBootstrapTimeout() {
        guard isRunning else { return }
        scheduleConfigWrite(reason: "stream bootstrap timeout")
        auditLog("stream bootstrap timeout scheduled: \(Self.streamBootstrapTimeoutSeconds)s")
    }

    func applyNetworkSettings() {
        NetworkProxy.invalidate()
        guard isRunning else { return }
        scheduleConfigWrite(reason: "network proxy settings")
        auditLog("network proxy settings scheduled")
    }

    /// Rewrites config.yaml when the generated YAML differs from what this
    /// process last wrote. `force` bypasses that idempotency for an explicit
    /// local-AI publication, whose retry must replace the same generation.
    /// `reason` lands in the audit log so a reload can be traced back to the
    /// event that caused it.
    func writeConfig(reason: String = "unspecified", force: Bool = false) throws {
        // An unreadable model-sources store decodes to an empty provider list;
        // writing then would strip every external provider from the config and
        // the engine would reload an incomplete file.
        if !ModelSourcesStore.shared.isLoaded {
            // The store decodes once in `init`, so a file caught mid-rewrite by
            // a sync agent would block every later write for the whole session.
            // Retrying here heals that case; a genuinely broken file still
            // refuses below.
            ModelSourcesStore.shared.load()
        }
        // api-key and paths are escaped: a key containing quotes/colons would
        // otherwise break the YAML and the gateway would never come up.
        var yaml = """
        # Melon Tools — Codex API gateway config (CLIProxyAPI)
        config-version: 8

        server:
          host: "127.0.0.1"
          port: \(port)

        access:
          api-keys:
            - "\(ModelSourcesStore.yamlEscape(apiKey))"

        oauth:
          auth-dir: "\(ModelSourcesStore.yamlEscape(Self.authDir.path))"

        remote-management:
          allow-remote: false
          secret-key: "\(ModelSourcesStore.yamlEscape(Self.managementSecret))"
          disable-control-panel: true
          disable-auto-update-panel: true

        routing:
          strategy: "\(Self.gatewayRoutingStrategy)"
          # Keep one conversation on one account. Without this every turn may land on
          # a different credential, which splits the upstream cache and makes a single
          # conversation look like many unrelated clients.
          session-affinity: \(Self.gatewaySessionAffinity ? "true" : "false")
          session-affinity-ttl: "\(Self.gatewaySessionAffinityTTL)"
          session-affinity-subagents: \(Self.gatewaySessionAffinity ? "true" : "false")
          # Any failed attempt moves the conversation to another account. Binding
          # the rebind to quota errors only meant a plain 5xx or a timeout kept
          # the session pinned to a broken credential, and the same hiccup came
          # back on the next turn. With a retry budget of two the cost of moving
          # is one extra request, and the alternative is a visible 503.
          session-affinity-rebind-on: "any"

        # Two attempts before the client sees a failure. A single retry turned
        # any upstream hiccup into a 503, because the first failing account was
        # also the only one tried. The second attempt lands on a different
        # account and the third covers a stale credential that still looked
        # healthy. A 403 never becomes a 200 by retrying, and the auth-failure
        # cooldown below keeps repeat offenders out of the pool.
        request-retry: \(Self.gatewayRequestRetry)
        max-retry-interval: 30
        transient-error-cooldown-seconds: \(Self.gatewayTransientCooldown)

        # Fail over before the client commits when the first token is slow.
        stream-bootstrap-timeout-seconds: \(Self.streamBootstrapTimeoutSeconds)

        requests:
          proxy-url: "\(ModelSourcesStore.yamlEscape(NetworkProxy.activeURL() ?? ""))"
        """
        yaml += PluginSettings.gatewayYAML()
        // The overlay adds the Antigravity ids the official catalog misses.
        // Only referenced once the file exists: a dangling path is refused.
        yaml += ModelCatalogOverlay.gatewayYAML()
        // External model sources (OpenRouter, OpenCode) ride in the same config;
        // the running service hot-reloads the file.
        yaml += ModelSourcesStore.shared.gatewayYAML()
        let wrote: Bool
        do {
            wrote = try Self.writeConfigFile(
                yaml,
                to: URL(fileURLWithPath: configPath),
                lastWritten: lastWrittenConfig,
                force: force,
                loadedGuard: {
                    // Refuse loudly: a rotated key or a gateway start must not
                    // proceed against a config with the previous generation.
                    guard ModelSourcesStore.shared.isLoaded else {
                        throw Self.ConfigError.modelSourcesUnavailable
                    }
                    // Unreadable routing groups would generate an empty alias
                    // list and silently drop every group from the config.
                    guard RoutingGroupsStore.shared.isSafeToWrite else {
                        throw Self.ConfigError.routingGroupsUnavailable
                    }
                }
            )
        } catch {
            if let configError = error as? CodexGatewayService.ConfigError,
               case .modelSourcesUnavailable = configError {
                auditLog("config write refused (\(reason)): model sources store is not loaded")
            }
            if let configError = error as? CodexGatewayService.ConfigError,
               case .routingGroupsUnavailable = configError {
                auditLog("config write refused (\(reason)): routing groups file is unreadable")
            }
            throw error
        }
        guard wrote else {
            auditLog("config write skipped (\(reason)): unchanged")
            return
        }
        lastWrittenConfig = yaml
        appliedProxyURL = NetworkProxy.activeURL() ?? ""
        auditLog("config written (\(reason))")
    }

    /// Errors surfaced by the config writer itself (as opposed to disk errors).
    enum ConfigError: LocalizedError {
        /// `model-sources.json` exists but decodes to neither known shape, so
        /// the generated provider list would be empty.
        case modelSourcesUnavailable
        /// `routing-groups.json` is unreadable: the alias list is unknown and
        /// writing now would drop every group from the config.
        case routingGroupsUnavailable

        var errorDescription: String? {
            switch self {
            case .modelSourcesUnavailable:
                return L("Model sources could not be read - the gateway config was not written.")
            case .routingGroupsUnavailable:
                return L("Routing groups could not be read - the gateway config was not written.")
            }
        }
    }

    /// Pure predicate behind the idempotent write: a missing file always needs
    /// a write, otherwise only a changed generation counts.
    nonisolated static func configNeedsWrite(proposed: String, lastWritten: String?, fileExists: Bool) -> Bool {
        guard fileExists else { return true }
        return proposed != lastWritten
    }

    /// The actual writer shared by production and the regression tests. The
    /// caller supplies the loaded-store guard, and `force` replaces the file
    /// even when the generated generation is unchanged.
    @discardableResult
    nonisolated static func writeConfigFile(
        _ yaml: String,
        to url: URL,
        lastWritten: String?,
        force: Bool,
        loadedGuard: () throws -> Void
    ) throws -> Bool {
        try loadedGuard()
        let needsWrite = force || configNeedsWrite(
            proposed: yaml,
            lastWritten: lastWritten,
            fileExists: FileManager.default.fileExists(atPath: url.path)
        )
        guard needsWrite else { return false }
        try SecureFile.write(Data(yaml.utf8), to: url)
        return true
    }

    /// Coalesces a burst of config changes (start, routing, catalog, proxy)
    /// into one engine reload instead of one per caller.
    func scheduleConfigWrite(reason: String) {
        configWriteWork?.cancel()
        let work = DispatchWorkItem { [weak self] in
            guard let self else { return }
            do {
                try self.writeConfig(reason: reason)
            } catch {
                self.lastError = L("Config write failed") + ": " + error.localizedDescription
                self.auditLog("config write failed (\(reason)): \(error.localizedDescription)")
            }
        }
        configWriteWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + Self.configWriteDebounce, execute: work)
    }

    /// Writes any pending config change immediately. Used before spawning the
    /// engine and by actions that must surface an error synchronously.
    func flushConfigWrite(reason: String, force: Bool = false) throws {
        configWriteWork?.cancel()
        configWriteWork = nil
        try writeConfig(reason: reason, force: force)
    }

    /// The system proxy can change while the app is running (a VPN or proxy
    /// client toggles it). Rewrite config.yaml when that happens; the engine
    /// watches the file and swaps its upstream transport.
    private func refreshProxyIfNeeded() {
        guard NetworkProxy.isEnabled else { return }
        let current = NetworkProxy.activeURL() ?? ""
        guard current != appliedProxyURL else { return }
        // Coalesced with the other writers: a burst of network notifications
        // must still produce a single reload.
        scheduleConfigWrite(reason: "proxy changed")
        auditLog("network proxy changed; gateway config update scheduled")
    }

    /// The overlay carries the Antigravity ids the official catalog omits.
    /// Refreshed off the health probe path so a slow fetch never delays it;
    /// a successful refresh also rewrites the config in case the overlay file
    /// appeared after the gateway started.
    private func refreshCatalogIfNeeded() {
        guard ModelCatalogOverlay.needsRefresh() else { return }
        Task { @MainActor [weak self] in
            guard let self else { return }
            guard await ModelCatalogOverlay.refreshIfNeeded(timeout: 45) else { return }
            self.scheduleConfigWrite(reason: "catalog overlay refreshed")
            self.auditLog("model catalog overlay refreshed; config update scheduled")
        }
    }

    /// Auth files account sync owns and may delete when the vault is
    /// re-synced. Only `codex-*.json` qualifies: Claude OAuth files
    /// (`claude-*.json`) written by the engine — and any other file in the
    /// auth dir — must survive the sync.
    nonisolated static func ownedAuthFileNames(in names: [String]) -> [String] {
        names.filter { $0.hasPrefix("codex-") && $0.hasSuffix(".json") }
    }

    /// Smooth-weighted-round-robin share for one account, derived from the
    /// quota it has left. The engine reads `weight` verbatim, so keeping this
    /// a pure function of the cached reading is enough: every quota refresh
    /// re-runs the sync and rewrites the file.
    ///
    /// `remaining / 10` floors a full account to 10 and a nearly empty one to
    /// 0, and the `max(1, …)` floor keeps the last percent routable - an
    /// exhausted window is excluded by `disabled`, not by a zero weight, which
    /// would silently drop the account out of the picker.
    nonisolated static func quotaWeight(_ account: CodexAccount) -> Int {
        let hourly = account.quota?.hourlyRemainingPercent ?? 100
        let weekly = account.quota?.weeklyRemainingPercent ?? 100
        let remaining = min(max(hourly, 0.0), max(weekly, 0.0), 100.0)
        return max(1, Int(remaining / 10))
    }

    /// Write each vault account as a CLIProxyAPI codex auth file.
    /// `priorities` maps account ids to a routing priority (higher = used sooner).
    /// `poolSlugs` is the visible pool; the payload lists the models the
    /// account must not receive. `nil` reads the pool from disk.
    /// `pruneOrphans` deletes owned auth files that are absent from `accounts`;
    /// it must stay `false` unless the list is a trustworthy vault snapshot.
    func syncAccounts(
        accounts: [CodexAccount],
        priorities: [String: Int] = [:],
        weights: [String: Int]? = nil,
        poolSlugs: Set<String>? = nil,
        pruneOrphans: Bool = true
    ) throws {
        try Self.syncAccounts(
            accounts,
            priorities: priorities,
            authDir: Self.authDir,
            weights: weights,
            poolSlugs: poolSlugs,
            pruneOrphans: pruneOrphans
        )
    }

    /// Static core of the sync — the instance wrapper passes the live auth
    /// dir; tests pass a temporary directory. `weights` carries the strategy
    /// weights (scored/survival); `nil` falls back to the quota-proportional
    /// values.
    nonisolated static func syncAccounts(
        _ accounts: [CodexAccount],
        priorities: [String: Int],
        authDir directory: URL,
        weights: [String: Int]? = nil,
        poolSlugs: Set<String>? = nil,
        pruneOrphans: Bool = true
    ) throws {
        let fm = FileManager.default
        // The union is for the picker; routing exclusions are per account.
        let pool = poolSlugs ?? CodexModelCatalog.visiblePoolSnapshot()
        var desired: [(name: String, payload: [String: Any], preserveLegacyPause: Bool, knownLastRefresh: String?)] = []
        for account in accounts {
            guard let access = account.tokens.access_token, !access.isEmpty else { continue }
            let expired = account.accessTokenExpiry.map { ISO8601DateFormatter().string(from: $0) } ?? ""
            var payload: [String: Any] = [
                "id_token": account.tokens.id_token ?? "",
                "access_token": access,
                "refresh_token": account.tokens.refresh_token ?? "",
                "account_id": account.accountId ?? account.tokens.account_id ?? "",
                "last_refresh": account.lastRefresh ?? ISO8601DateFormatter().string(from: Date()),
                "email": account.email ?? "",
                "type": "codex",
                "expired": expired,
                "plan_type": account.planType ?? "free",
            ]
            if let priority = priorities[account.id], priority > 0 {
                payload["priority"] = priority
                // Explicit weight: the weighted strategy reads it from the
                // auth file, so point-of-need tuning stays a value change here
                // instead of a schema change. The share follows the quota left
                // so an account with 90% left drains ten times faster than one
                // with 9% left, instead of both taking equal traffic until the
                // weaker one hits its window. Under scored/survival the
                // packed score replaces the raw quota share.
                payload["weight"] = weights?[account.id] ?? quotaWeight(account)
            }
            // The engine routes a pool model only to accounts that allow it.
            // An empty exclusion list is omitted, not written as `[]`.
            let excluded = CodexPoolModelsStore.excludedSlugs(for: account, poolSlugs: pool)
            if !excluded.isEmpty {
                payload["excluded_models"] = excluded.sorted()
            }
            // Accounts the planner pauses — a window is exhausted or the
            // account dropped below the user's reserve — are excluded from
            // gateway routing until a fresh reading clears the block.
            if CodexRoutingPlanner.blockReason(account) != nil {
                payload["disabled"] = true
            }
            desired.append((
                name: authFileName(for: account),
                payload: payload,
                preserveLegacyPause: account.poolEnabled == nil && account.quotaBlock == nil && !CodexRoutingPlanner.quotaIsFresh(account),
                knownLastRefresh: account.lastRefresh
            ))
        }

        // Diff the directory instead of deleting every file first. The engine
        // watches this directory; rewriting unchanged credentials makes it
        // re-read tokens and can briefly race an in-flight request. Only the
        // files this sync owns are considered, and only changed ones are
        // written.
        let desiredNames = Set(desired.map(\.name))
        if pruneOrphans, let names = try? fm.contentsOfDirectory(atPath: directory.path) {
            for name in ownedAuthFileNames(in: names) where !desiredNames.contains(name) {
                try? fm.removeItem(atPath: directory.appendingPathComponent(name).path)
            }
        }
        for entry in desired {
            let fileURL = directory.appendingPathComponent(entry.name)
            var payload = entry.payload
            let existingObject = (try? Data(contentsOf: fileURL))
                .flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
            let existingDisabled = existingObject?["disabled"] as? Bool ?? false
            if entry.preserveLegacyPause && existingDisabled {
                payload["disabled"] = true
            }
            // The engine rotates OAuth tokens on its own 15-minute schedule.
            // Never overwrite a newer credential with the vault's older copy:
            // that loses the rotated refresh token and makes the engine retry
            // a token the provider has already burned (`refresh_token_reused`).
            if let existingObject,
               let existingStamp = authDate(existingObject["last_refresh"] as? String),
               existingStamp > (authDate(entry.knownLastRefresh) ?? .distantPast) {
                for key in credentialKeys {
                    if let value = existingObject[key] {
                        payload[key] = value
                    }
                }
            }
            if let existingObject, jsonPayloadsMatch(existingObject, payload) {
                continue
            }
            let data = try JSONSerialization.data(withJSONObject: payload, options: [.prettyPrinted, .sortedKeys])
            try SecureFile.write(data, to: fileURL)
        }
    }

    /// Credential fields the gateway may rotate independently of the vault.
    private nonisolated static let credentialKeys = [
        "id_token", "access_token", "refresh_token", "account_id", "last_refresh", "expired",
    ]

    /// Parse both forms used for `last_refresh`: the app writes plain ISO-8601
    /// and the engine writes RFC3339 with an offset, sometimes with fractions.
    nonisolated static func authDate(_ raw: String?) -> Date? {
        guard let raw, !raw.isEmpty else { return nil }
        if let date = ISO8601DateFormatter().date(from: raw) { return date }
        let fractional = ISO8601DateFormatter()
        fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return fractional.date(from: raw)
    }

    /// Read the credentials the engine most recently wrote for this account.
    /// The vault is not the only writer: the gateway refreshes the same token
    /// pair, so a refresh in the app must start from the newest copy on disk.
    nonisolated static func tokensFromAuthFile(
        for account: CodexAccount,
        authDir directory: URL
    ) -> (tokens: CodexTokens, lastRefresh: String?)? {
        let url = directory.appendingPathComponent(authFileName(for: account))
        guard let data = try? Data(contentsOf: url),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return nil
        }
        let tokens = CodexTokens(
            id_token: object["id_token"] as? String,
            access_token: object["access_token"] as? String,
            refresh_token: object["refresh_token"] as? String,
            account_id: object["account_id"] as? String
        )
        guard tokens.access_token != nil || tokens.refresh_token != nil else { return nil }
        return (tokens, object["last_refresh"] as? String)
    }

    /// Compares an auth file with the desired payload. An explicit
    /// `disabled: false` is equivalent to an absent key, because the
    /// management API may persist either form.
    private nonisolated static func jsonPayloadsMatch(_ existing: [String: Any], _ desired: [String: Any]) -> Bool {
        var normalized = existing
        if normalized["disabled"] as? Bool == false {
            normalized.removeValue(forKey: "disabled")
        }
        guard let left = try? JSONSerialization.data(withJSONObject: normalized, options: [.sortedKeys]),
              let right = try? JSONSerialization.data(withJSONObject: desired, options: [.sortedKeys]) else {
            return false
        }
        return left == right
    }

    // MARK: - Lifecycle

    /// Orphan pruning deletes every owned auth file that is not in `accounts`.
    /// That is only safe when the list really is the vault: a failed or
    /// newer-schema load leaves an empty array behind, and the gateway may
    /// hold the freshest rotated refresh tokens (CORE-05).
    private var mayPruneGatewayAuthFiles: Bool {
        CodexStore.shared.vaultLoadState.allowsDestructiveGatewaySync
    }

    /// Start the gateway. If a healthy gateway already owns the port, adopt it instead of spawning a duplicate.
    func start(accounts: [CodexAccount], priorities: [String: Int] = [:], force: Bool = false) async {
        guard !isStarting else { return }
        if !force, isRunning { return }
        isStarting = true
        defer { isStarting = false }
        lastError = nil
        checkResult = nil
        let pruneOrphans = mayPruneGatewayAuthFiles
        if !pruneOrphans {
            auditLog("vault not loaded — gateway mirror keeps existing auth files")
        }

        // A (forced) start must not leave the previous process running:
        // spawning again on the same port fails with “address in use”.
        if isRunning { await stop() }

        // Finish the model catalog before the config points at it. Bounded:
        // an unreachable host must not hold the gateway at `.starting`.
        await ModelCatalogOverlay.refreshIfNeeded(timeout: 8)

        // 1. Adopt an already-running gateway when it answers our key.
        if !force {
            switch await probeHealth() {
            case .ok:
                // Keep the adopted gateway aligned with the current vault and order.
                try? writeConfig(reason: "adopted running gateway")
                try? syncAccounts(accounts: accounts, priorities: priorities, pruneOrphans: pruneOrphans)
                adopted = true
                if let adoptedPID = adoptedListenerPID() {
                    writePIDFile(adoptedPID)
                }
                status = .running(baseURL: baseURL)
                auditLog(L("Adopted the running gateway."))
                startHealthCheck()
                startLogTail(replayLastBytes: true)
                Task { await PluginModelCatalog.shared.refresh() }
                return
            case .unauthorized:
                finishWithFailure(L("Port is busy: another service owns it with a different API key. Stop it first or change the port."))
                return
            case .unreachable:
                break
            }
        }

        status = .starting

        // 2. Clean up a stale child recorded in the PID file. Matching the
        // binary path reduces false matches but does not prove ownership or
        // rule out PID reuse by another process running the same binary.
        if let stale = Self.verifiedPIDFile(), stale != getpid(), Self.processAlive(stale) {
            auditLog("terminating stale gateway pid \(stale)")
            await terminateProcess(pid: stale, grace: 4)
            removePIDFile()
        } else if readPIDFile() != nil {
            // Stale PID that no longer matches our binary — just drop the file.
            removePIDFile()
        }

        // 3. Spawn.
        guard let binary = Self.locateBinary() else {
            finishWithFailure(L("The service component was not found — reinstall the app."))
            return
        }
        do {
            try flushConfigWrite(reason: "start")
            try syncAccounts(accounts: accounts, priorities: priorities, pruneOrphans: pruneOrphans)
        } catch {
            finishWithFailure(L("Config write failed") + ": " + error.localizedDescription)
            return
        }
        logLines = []
        spawn(binary: binary)
    }

    func stop() async {
        userInitiatedStop = true
        defer { userInitiatedStop = false }
        healthTimer?.invalidate()
        healthTimer = nil
        startupProbeTask?.cancel()
        startupProbeTask = nil
        logTailTimer?.invalidate()
        logTailTimer = nil
        let pid = process?.processIdentifier ?? Self.verifiedPIDFile() ?? adoptedListenerPID()
        if let pid, pid != getpid() {
            await terminateProcess(pid: pid, grace: 5)
        }
        process?.terminationHandler = nil
        process = nil
        removePIDFile()
        adopted = false
        requests = []
        status = .stopped
        Self.logger.info("gateway stopped")
    }

    /// Blocking stop used at app termination (SIGTERM → wait → SIGKILL).
    func stopSync() {
        userInitiatedStop = true
        healthTimer?.invalidate()
        healthTimer = nil
        startupProbeTask?.cancel()
        startupProbeTask = nil
        logTailTimer?.invalidate()
        logTailTimer = nil
        let pid = process?.processIdentifier ?? Self.verifiedPIDFile() ?? adoptedListenerPID()
        if let pid, pid != getpid() {
            kill(pid, SIGTERM)
            let deadline = Date().addingTimeInterval(2.5)
            while Date() < deadline, Self.processAlive(pid) {
                // Quit runs on the main thread, and the gateway's termination
                // handler is scheduled on this same run loop. A plain usleep
                // froze the UI for up to 2.5s and also kept that handler from
                // running, so the loop below waited for a process it was
                // itself preventing from reporting. Pumping the loop in
                // millisecond slices lets the app stay responsive and the
                // notification arrive.
                RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.01))
            }
            if Self.processAlive(pid) {
                kill(pid, SIGKILL)
            }
        }
        process?.terminationHandler = nil
        process = nil
        removePIDFile()
        adopted = false
        status = .stopped
        // A change made inside the debounce window would be lost on exit; keep
        // the last intent on disk for the next launch and the audit trail.
        try? flushConfigWrite(reason: "app termination")
    }

    func restart(accounts: [CodexAccount], priorities: [String: Int] = [:]) async {
        await stop()
        try? await Task.sleep(nanoseconds: 400_000_000)
        await start(accounts: accounts, priorities: priorities, force: true)
    }

    /// Rotate `gateway.log` when it grew past `maxBytes` during a long run.
    ///
    /// The child process holds the file descriptor, so a rename would keep the
    /// engine writing into the rotated inode. The only safe rotation is a
    /// restart, and it must wait for an idle pool so an active stream is never
    /// cut. `prepareLogFile()` performs the actual rename on the next spawn.
    ///
    /// The respawn reuses the config and auth files already on disk. It must
    /// not go through `start(accounts:)`: an empty `accounts` would delete
    /// every owned auth file.
    func rotateLogIfOversized(maxBytes: Int = 32 * 1024 * 1024) async {
        guard isRunning, !isStarting, !rotatingLog, requestsLastMinute == 0 else { return }
        let size = Int(Self.fileSize(logPath))
        guard size > maxBytes else { return }
        rotatingLog = true
        defer { rotatingLog = false }
        auditLog("rotating gateway log (\(size) bytes)")
        await respawnForLogRotation()
    }

    private func respawnForLogRotation() async {
        await stop()
        try? await Task.sleep(nanoseconds: 400_000_000)
        guard let binary = Self.locateBinary() else {
            finishWithFailure(L("The service component was not found — reinstall the app."))
            return
        }
        status = .starting
        logLines = []
        spawn(binary: binary)
        startHealthCheck()
        startLogTail(replayLastBytes: true)
    }

    /// Re-sync account files without stopping (the gateway hot-reloads the auth dir).
    /// `poolSlugs` is the visible pool the auth payloads exclude from; `nil`
    /// falls back to the pool on disk.
    func syncAccountsLive(
        _ accounts: [CodexAccount],
        priorities: [String: Int] = [:],
        weights: [String: Int]? = nil,
        poolSlugs: Set<String>? = nil
    ) {
        do {
            try syncAccounts(
                accounts: accounts,
                priorities: priorities,
                weights: weights,
                poolSlugs: poolSlugs,
                pruneOrphans: mayPruneGatewayAuthFiles
            )
            auditLog("accounts synced (\(accounts.count))")
        } catch {
            auditLog("account sync failed: \(error.localizedDescription)")
        }
    }

    // MARK: - Routing settings

    /// Applies the pool tiering: rewrites config.yaml (the strategy itself is
    /// fixed to “weighted-round-robin”; the tiers live in the auth-file
    /// priorities and weights) and hot-syncs the auth files. A running gateway
    /// picks the change up without a restart.
    func applyRouting(accounts: [CodexAccount], priorities: [String: Int], weights: [String: Int]? = nil) async {
        // Pool edits arrive in bursts (drag, toggle, quota re-plan); coalesce
        // the config writes and let the auth files below carry the order.
        scheduleConfigWrite(reason: "routing order")
        if isRunning {
            syncAccountsLive(accounts, priorities: priorities, weights: weights)
        } else {
            do {
                try syncAccounts(
                    accounts: accounts,
                    priorities: priorities,
                    weights: weights,
                    pruneOrphans: mayPruneGatewayAuthFiles
                )
            } catch {
                // The auth files did not accept the new order: drop the pending
                // config write so the file cannot advertise a routing state the
                // engine never received.
                configWriteWork?.cancel()
                configWriteWork = nil
                lastError = L("Routing failed") + ": " + error.localizedDescription
                return
            }
        }
        auditLog("routing applied — \(priorities.count) account(s) in the pool")
    }

    // MARK: - Codex app route (~/.codex/config.toml)

    enum CodexRoute: Equatable {
        /// No provider configured — the Codex client talks to OpenAI directly.
        case none
        /// Routed through this gateway.
        case melon
        /// Routed through another local service (for example, Cockpit Tools).
        case other(String)
    }

    nonisolated static var codexConfigPath: String {
        NSString(string: "~/.codex/config.toml").expandingTildeInPath
    }

    static var codexConfigBackupPath: String {
        codexConfigPath + ".melon-backup"
    }

    private var codexConfigText: String {
        (try? String(contentsOfFile: Self.codexConfigPath, encoding: .utf8)) ?? ""
    }

    var codexRoute: CodexRoute {
        guard let provider = CodexConfigRoute.currentProvider(in: codexConfigText) else { return .none }
        if provider == CodexConfigRoute.providerID { return .melon }
        if provider == "openai" { return .none }
        return .other(provider)
    }

    /// Points the Codex client at this gateway. The previous config is backed
    /// up once, before the first takeover. Returns true when the file changed.
    @discardableResult
    func enableCodexRoute() -> Bool {
        let fm = FileManager.default
        let current = codexConfigText
        var updated = CodexConfigRoute.upsertRoute(in: current, baseURL: baseURL + "/v1", token: apiKey)
        // The Codex app refuses to boot when `model_catalog_json` points at a
        // missing file. Route owners (e.g. Cockpit Tools) clean their catalog
        // up once their route drops, so a stale reference can turn the next
        // app start into a “configuration could not be loaded” dialog. Drop
        // the dangling key — the backup keeps the original line for “remove
        // routing”.
        if let reference = CodexConfigRoute.modelCatalogPath(in: updated), reference.isEmpty == false {
            let configDir = (Self.codexConfigPath as NSString).deletingLastPathComponent
            let resolved = reference.hasPrefix("/")
                ? reference
                : (configDir as NSString).appendingPathComponent(reference)
            if fm.fileExists(atPath: resolved) == false {
                updated = CodexConfigRoute.removingTopLevelKey("model_catalog_json", in: updated)
                auditLog("dropped dangling model_catalog_json (\(reference))")
            }
        }
        guard updated != current else { return false }
        if codexRoute != .melon, fm.fileExists(atPath: Self.codexConfigPath) {
            // Refresh the backup on every takeover so “remove routing” always
            // restores the most recent non-Melon config.
            try? fm.removeItem(atPath: Self.codexConfigBackupPath)
            try? fm.copyItem(atPath: Self.codexConfigPath, toPath: Self.codexConfigBackupPath)
            // The backup carries tokens — never leave it world-readable.
            try? fm.setAttributes([.posixPermissions: 0o600], ofItemAtPath: Self.codexConfigBackupPath)
        }
        do {
            // The config carries the gateway bearer token — 0600 from creation.
            try SecureFile.write(updated, to: URL(fileURLWithPath: Self.codexConfigPath))
        } catch {
            lastError = L("Could not update the Codex config") + ": " + error.localizedDescription
            return false
        }
        // Fresh installs have no config until the route is enabled; add the
        // catalog reference only now, and only when the catalog actually exists.
        if FileManager.default.fileExists(atPath: CodexModelCatalog.targetPath) {
            try? CodexModelCatalog.ensureConfigReference()
        }
        auditLog("codex route enabled → \(CodexConfigRoute.providerID) @ \(baseURL)")
        return true
    }

    /// Removes the Melon route while preserving every other provider table.
    /// Previous versions restored the whole backup, which discarded provider
    /// sections added after the takeover. Only Melon's top-level keys and its
    /// own provider blocks are touched now; the legacy alias stays so old
    /// chats keep resolving to the local gateway.
    @discardableResult
    func disableCodexRoute() -> Bool {
        let fm = FileManager.default
        let current = codexConfigText
        let backup = try? String(contentsOfFile: Self.codexConfigBackupPath, encoding: .utf8)
        var updated = CodexConfigRoute.removeRoute(in: current)

        // Remove only the catalog reference Melon owns.
        if let reference = CodexConfigRoute.modelCatalogPath(in: updated),
           reference.hasSuffix(CodexModelCatalog.fileName) {
            updated = CodexConfigRoute.removingTopLevelKey("model_catalog_json", in: updated)
        }
        if let backup {
            if let provider = CodexConfigRoute.currentProvider(in: backup),
               provider != CodexConfigRoute.providerID,
               provider != "melon_local_access" {
                updated = CodexConfigRoute.upsertTopLevelKey(
                    "model_provider", value: provider, in: updated
                )
            }
            if let catalog = CodexConfigRoute.modelCatalogPath(in: backup),
               !catalog.isEmpty,
               !catalog.hasSuffix(CodexModelCatalog.fileName) {
                updated = CodexConfigRoute.upsertTopLevelKey(
                    "model_catalog_json", value: catalog, in: updated
                )
            }
        }
        guard updated != current else { return false }
        if updated.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            try? fm.removeItem(atPath: Self.codexConfigPath)
        } else {
            try? SecureFile.write(updated, to: URL(fileURLWithPath: Self.codexConfigPath))
        }
        try? fm.removeItem(atPath: Self.codexConfigBackupPath)
        auditLog("codex route removed")
        return true
    }

    /// Keep the engine log private and bounded. The engine writes account
    /// identifiers and upstream errors, so 0644 or an unbounded file is not
    /// acceptable.
    private func prepareLogFile() {
        let fm = FileManager.default
        let url = URL(fileURLWithPath: logPath)
        if let attributes = try? fm.attributesOfItem(atPath: logPath),
           let size = attributes[.size] as? NSNumber,
           size.intValue > 2 * 1024 * 1024 {
            let rotated = URL(fileURLWithPath: logPath + ".1")
            try? fm.removeItem(at: rotated)
            try? fm.moveItem(at: url, to: rotated)
        }
        if !fm.fileExists(atPath: logPath) {
            fm.createFile(atPath: logPath, contents: nil)
        }
        try? fm.setAttributes([.posixPermissions: 0o600], ofItemAtPath: logPath)
    }

    private func spawn(binary: String) {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: binary)
        p.arguments = ["-config", configPath]
        var env = ProcessInfo.processInfo.environment
        env["PATH"] = (env["PATH"] ?? "") + ":/opt/homebrew/bin:/usr/local/bin"
        p.environment = env

        // Log directly to a file (not a pipe): a pipe would break when the app quits
        // and Go's runtime would kill the child with SIGPIPE on the next log write.
        prepareLogFile()
        let logHandle = FileHandle(forWritingAtPath: logPath)
        if let logHandle {
            logHandle.seekToEndOfFile()
            p.standardOutput = logHandle
            p.standardError = logHandle
        } else {
            p.standardOutput = FileHandle.nullDevice
            p.standardError = FileHandle.nullDevice
        }

        p.terminationHandler = { [weak self] proc in
            logHandle?.closeFile()
            DispatchQueue.main.async {
                guard let self else { return }
                guard !self.userInitiatedStop else { return }
                self.process = nil
                self.healthTimer?.invalidate()
                self.healthTimer = nil
                self.adopted = false
                self.removePIDFile()
                let reason = self.friendlyExitReason()
                self.lastError = reason
                self.status = .failed(reason)
            }
        }

        do {
            try p.run()
        } catch {
            finishWithFailure(L("Launch failed") + ": " + error.localizedDescription)
            return
        }
        process = p
        writePIDFile(p.processIdentifier)
        adopted = false
        auditLog("gateway spawned pid \(p.processIdentifier)")
        hardenEngineLogs()
        startHealthCheck()
        startLogTail(replayLastBytes: false)
    }

    /// The engine creates its own request/error logs with the process umask.
    /// Tighten them after startup so backups and sync tools cannot read them.
    private func hardenEngineLogs() {
        let fm = FileManager.default
        let logs = Self.authDir.appendingPathComponent("logs", isDirectory: true)
        try? fm.createDirectory(at: logs, withIntermediateDirectories: true)
        try? fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: logs.path)
        if let names = try? fm.contentsOfDirectory(atPath: logs.path) {
            for name in names {
                try? fm.setAttributes(
                    [.posixPermissions: 0o600],
                    ofItemAtPath: logs.appendingPathComponent(name).path
                )
            }
        }
    }

    private func finishWithFailure(_ message: String) {
        Self.logger.error("gateway failed: \(message, privacy: .public)")
        startupProbeTask?.cancel()
        startupProbeTask = nil
        status = .failed(message)
        lastError = message
    }

    /// Map raw exit statuses/log tails to human-readable reasons.
    private func friendlyExitReason() -> String {
        let tail = logLines.suffix(14).joined(separator: "\n").lowercased()
        if tail.contains("address already in use") {
            return L("Port is busy: another service already owns it. Try “Adopt running”.")
        }
        if tail.contains("permission denied") {
            return L("Permission denied while starting the service.")
        }
        if tail.contains("no such file") {
            return L("Service settings are missing — try “Restart”.")
        }
        if tail.contains("invalid config") || (tail.contains("config") && tail.contains("error")) {
            return L("The service rejected its settings — try “Restart”.")
        }
        return L("Service exited")
    }

    // MARK: - Health

    private enum Probe { case ok, unauthorized, unreachable }

    private func probeHealth() async -> Probe {
        var request = URLRequest(url: URL(string: "\(baseURL)/v1/models")!)
        request.setValue("Bearer \(apiKey)", forHTTPHeaderField: "Authorization")
        request.timeoutInterval = 3
        do {
            let (_, response) = try await NetworkProxy.directSession().data(for: request)
            guard let http = response as? HTTPURLResponse else { return .unreachable }
            if http.statusCode == 200 { return .ok }
            if http.statusCode == 401 || http.statusCode == 403 { return .unauthorized }
            return .unreachable
        } catch {
            return .unreachable
        }
    }

    private func startHealthCheck() {
        healthTimer?.invalidate()
        var misses = 0
        healthTimer = Timer.scheduledTimer(withTimeInterval: 30.0, repeats: true) { [weak self] _ in
            Task { @MainActor in
                guard let self else { return }
                switch await self.probeHealth() {
                case .ok:
                    misses = 0
                    if case .running = self.status {} else {
                        self.status = .running(baseURL: self.baseURL)
                    }
                    // Assign only on change: every write invalidates the views.
                    if self.lastError != nil { self.lastError = nil }
                    self.refreshProxyIfNeeded()
                    self.refreshCatalogIfNeeded()
                    await self.rotateLogIfOversized()
                case .unauthorized, .unreachable:
                    misses += 1
                    if misses >= 3 {
                        if self.process == nil, self.adopted {
                            self.healthTimer?.invalidate()
                            self.healthTimer = nil
                            self.adopted = false
                            let reason = L("The running service stopped responding.")
                            self.lastError = reason
                            self.status = .failed(reason)
                        } else if self.process != nil {
                            // Repeated 401/unreachable after spawn: do not
                            // leave a broken child advertised as starting.
                            self.finishWithFailure(
                                L("The service did not answer healthy requests.")
                            )
                            Task { await self.stop() }
                        }
                    }
                }
            }
        }
        healthTimer?.tolerance = 1.0
        // The 30-second timer alone leaves `status` at `.starting` for up to
        // half a minute after launch. The live quota guard checks `isRunning`
        // every 1.5 seconds, so probe quickly until the engine answers.
        startupProbeTask?.cancel()
        startupProbeTask = Task { @MainActor [weak self] in
            for _ in 0..<40 {
                try? await Task.sleep(nanoseconds: 500_000_000)
                guard let self, !Task.isCancelled else { return }
                if case .running = self.status { return }
                if case .ok = await self.probeHealth() {
                    self.status = .running(baseURL: self.baseURL)
                    if self.lastError != nil { self.lastError = nil }
                    Task { await PluginModelCatalog.shared.refresh() }
                    return
                }
            }
        }
    }

    /// No-op kept for call-site compatibility; health is driven by the timer.
    func healthCheck() async {
        guard isRunning else { return }
        if case .ok = await probeHealth() {
            // `@Published` publishes on every assignment, even when the value
            // is unchanged: guard so the idle 5s health probe does not
            // invalidate every gateway observer forever.
            if lastError != nil { lastError = nil }
        }
    }

    var isRunning: Bool {
        if case .running = status { return true }
        return false
    }

    /// POST /v1/* requests in the last 60 seconds — the live pool load, parsed
    /// from the gateway log tail. This is what burns the rolling windows.
    var requestsLastMinute: Int {
        let cutoff = Date().addingTimeInterval(-60)
        return requests.filter {
            $0.time >= cutoff && $0.method == "POST" && $0.path.hasPrefix("/v1/")
        }.count
    }

    // MARK: - API check + launch

    /// Sends one request and retries once when the gateway answers 401. A
    /// config hot-reload rebuilds the auth clients for a moment, and a request
    /// caught in that window must not be reported as an invalid key.
    private func sendWithAuthRetry(_ request: URLRequest) async throws -> (Data, URLResponse) {
        let first = try await NetworkProxy.directSession().data(for: request)
        guard let http = first.1 as? HTTPURLResponse, http.statusCode == 401 else { return first }
        try? await Task.sleep(nanoseconds: 1_500_000_000)
        return try await NetworkProxy.directSession().data(for: request)
    }

    /// GET /v1/models plus a tiny chat completion — proves end-to-end request handling.
    func checkAPI() async {
        guard !isChecking else { return }
        isChecking = true
        defer { isChecking = false }
        checkResult = nil
        checkPassed = false
        checkGatewayReachable = false

        guard isRunning else {
            checkResult = L("Service is not running")
            return
        }
        do {
            var listRequest = URLRequest(url: URL(string: "\(baseURL)/v1/models")!)
            listRequest.setValue("Bearer \(apiKey)", forHTTPHeaderField: "Authorization")
            listRequest.timeoutInterval = 8
            let (listData, listResponse) = try await sendWithAuthRetry(listRequest)
            guard let listHTTP = listResponse as? HTTPURLResponse, listHTTP.statusCode == 200 else {
                let code = (listResponse as? HTTPURLResponse)?.statusCode ?? -1
                checkResult = L("Check failed") + ": HTTP \(code)"
                return
            }
            // The gateway answered /v1/models, so it is up. A failure below
            // means the model request did not go through; it does not by
            // itself prove the gateway is broken.
            checkGatewayReachable = true
            let listObject = try? JSONSerialization.jsonObject(with: listData) as? [String: Any]
            let models = (listObject?["data"] as? [[String: Any]]) ?? []
            let ids = models.compactMap { $0["id"] as? String }
            // Probe a model that is actually usable right now: a Go-covered
            // OpenCode model or an OpenRouter one. Balance-only OpenCode models
            // (not covered by the Go plan) would answer 402 with an empty
            // console balance and make a healthy gateway look broken.
            let goAliases = Set(ModelSourcesStore.shared.sources
                .filter { $0.kind == .openCode }
                .flatMap { source in source.models.filter { $0.goTier == true }.map(\.alias) })
            let model = ids.first { goAliases.contains($0) }
                ?? ids.first { $0.hasPrefix("openrouter/") }
                ?? ids.first { !$0.lowercased().contains("image") }
                ?? ids.first
                ?? "gpt-5.1-codex-mini"

            let started = Date()
            var chatRequest = URLRequest(url: URL(string: "\(baseURL)/v1/chat/completions")!)
            chatRequest.httpMethod = "POST"
            chatRequest.setValue("Bearer \(apiKey)", forHTTPHeaderField: "Authorization")
            chatRequest.setValue("application/json", forHTTPHeaderField: "Content-Type")
            chatRequest.timeoutInterval = 90
            chatRequest.httpBody = try JSONSerialization.data(withJSONObject: [
                "model": model,
                "messages": [["role": "user", "content": "ping"]],
                "max_tokens": 8,
                "stream": false,
            ])
            let (chatData, chatResponse) = try await sendWithAuthRetry(chatRequest)
            let elapsedMs = Int(Date().timeIntervalSince(started) * 1000)
            guard let chatHTTP = chatResponse as? HTTPURLResponse, (200..<300).contains(chatHTTP.statusCode) else {
                let code = (chatResponse as? HTTPURLResponse)?.statusCode ?? -1
                let snippet = String(data: chatData, encoding: .utf8).map { String($0.prefix(200)) } ?? ""
                // The gateway answered /v1/models; the chat request itself
                // failed, without saying which side is at fault.
                checkResult = String(format: L("Gateway responded, the model request failed: HTTP %d · %@"), code, snippet)
                return
            }
            let usage = ((try? JSONSerialization.jsonObject(with: chatData)) as? [String: Any])?["usage"] as? [String: Any]
            let tokens = (usage?["total_tokens"] as? Int).map { " · \($0) tokens" } ?? ""
            checkPassed = true
            checkResult = L("Check passed") + " · \(ISODate.duration(elapsedMs)) · \(model)\(tokens)"
        } catch {
            // The failure might be local networking or an upstream model call.
            // Do not present it as a verdict on the whole gateway.
            if checkGatewayReachable {
                checkResult = String(format: L("Gateway responded, the model request failed: %@"), error.localizedDescription)
            } else {
                checkResult = L("Check failed") + ": " + error.localizedDescription
            }
        }
    }

    /// One-click “open Codex on this gateway”: starts the service when needed,
    /// points `~/.codex/config.toml` at it, then relaunches the Codex app so
    /// it rereads the route, applies the pool settings and attaches the
    /// composer chips through the debug port.
    ///
    /// Every launch restarts the app (like Cockpit Tools does for its default
    /// instance) — the app always comes up with the current routing.
    func launchCodexApp() async {
        let store = CodexStore.shared
        store.load()
        if !isRunning {
            await start(accounts: store.accounts, priorities: store.effectivePriorities())
        }
        guard isRunning else {
            auditLog(L("Launch failed:") + " " + (lastError ?? L("Service is not running")))
            return
        }
        enableCodexRoute()
        auditLog(L("Launching the Codex app through the service…"))
        // Opening Codex must not discard unsaved input; a route change has its
        // own explicit restart path.
        ComposerBridge.shared.launchOrActivateCodex(forceRestart: false)
    }

    /// Button wrapper for the API view and Settings.
    func launchThroughGateway() {
        Task { @MainActor in await launchCodexApp() }
    }

    // MARK: - Logs & request journal

    func auditLog(_ line: String) {
        let stamp = ISO8601DateFormatter().string(from: Date())
        logLines.append("[\(stamp)] \(line)")
        trimLog()
    }

    /// Appends a batch of gateway log lines with a single state publish.
    private func ingest(_ newLines: [String]) {
        guard !newLines.isEmpty else { return }
        logLines.append(contentsOf: newLines)
        trimLog()
        var parsed: [GatewayRequest] = []
        for line in newLines {
            if let request = Self.parseRequestLine(line) { parsed.append(request) }
            if let usage = Self.parseUsageLine(line) {
                usageHistory.insert(usage, at: 0)
                if usageHistory.count > 30 { usageHistory.removeLast(usageHistory.count - 30) }
                lastUsage = usage
                // Durable history for the Usage screen. The store de-duplicates
                // by request signature, so a replayed log tail is harmless.
                UsageStore.shared.record(usage)
                // The breaker layer consumes the same line: failures per
                // (provider, auth) feed the persisted key-health rests.
                KeyHealthStore.shared.record(usage)
            }
            if let metric = Self.parseQoSLine(line) {
                qosHistory.insert(metric, at: 0)
                if qosHistory.count > 30 { qosHistory.removeLast(qosHistory.count - 30) }
                lastQoS = metric
                if metric.timedOut {
                    auditLog("qos failover auth=\(metric.auth) model=\(metric.model) cooldown=\(metric.cooldownSeconds ?? 0)s")
                }
            }
        }
        if !parsed.isEmpty {
            requests.insert(contentsOf: parsed, at: 0)
            if requests.count > 100 {
                requests.removeLast(requests.count - 100)
            }
        }
    }

    private func trimLog() {
        if logLines.count > 800 {
            logLines.removeFirst(logLines.count - 800)
        }
    }

    // MARK: - Log tailing (gateway writes to gateway.log directly)

    /// Follow gateway.log. `replayLastBytes` reads the recent tail first (used when adopting).
    private func startLogTail(replayLastBytes: Bool) {
        logTailTimer?.invalidate()
        logTailTimer = nil
        logRemainder = ""
        let size = Self.fileSize(logPath)
        if replayLastBytes {
            logReadOffset = size > 65536 ? size - 65536 : 0
            readNewLogBytes()
        } else {
            logReadOffset = size
        }
        logTailTimer = Timer.scheduledTimer(withTimeInterval: 2.0, repeats: true) { [weak self] _ in
            Task { @MainActor in
                self?.readNewLogBytes()
            }
        }
        logTailTimer?.tolerance = 0.5
    }

    private func readNewLogBytes() {
        guard let handle = FileHandle(forReadingAtPath: logPath) else { return }
        defer { try? handle.close() }
        let size = (try? handle.seekToEnd()) ?? 0
        if size < logReadOffset {
            // Log was recreated/truncated.
            logReadOffset = 0
            logRemainder = ""
        }
        guard size > logReadOffset else { return }
        try? handle.seek(toOffset: logReadOffset)
        let data = handle.readDataToEndOfFile()
        logReadOffset = size
        guard let text = String(data: data, encoding: .utf8) else { return }
        let combined = logRemainder + text
        var lines = combined.components(separatedBy: "\n")
        logRemainder = lines.popLast() ?? ""
        let fresh = lines.filter { !$0.isEmpty }
        if !fresh.isEmpty { ingest(fresh) }
    }

    private static func fileSize(_ path: String) -> UInt64 {
        guard let attributes = try? FileManager.default.attributesOfItem(atPath: path),
              let size = attributes[.size] as? UInt64 else {
            return 0
        }
        return size
    }

    /// Parses the engine's `[usage]` telemetry lines.
    nonisolated static func parseUsageLine(_ line: String) -> UsageRecord? {
        guard line.contains("[usage]") else { return nil }
        func value(_ key: String) -> Int? {
            guard let range = line.range(of: key + "=") else { return nil }
            let rest = line[range.upperBound...]
            let digits = rest.prefix { $0.isNumber }
            return Int(digits)
        }
        func text(_ key: String) -> String? {
            guard let range = line.range(of: key + "=") else { return nil }
            let rest = line[range.upperBound...]
            let token = rest.prefix { !$0.isWhitespace && $0 != "\"" }
            return token.isEmpty ? nil : String(token)
        }
        let time: Date
        if let ts = text("timestamp"), let parsed = ISO8601DateFormatter().date(from: ts) {
            time = parsed
        } else {
            time = Date()
        }
        return UsageRecord(
            time: time,
            model: text("model") ?? "-",
            provider: text("provider") ?? "-",
            auth: text("auth") ?? "-",
            inputTokens: value("input") ?? 0,
            outputTokens: value("output") ?? 0,
            mode: text("mode") ?? "chat",
            status: value("status") ?? 200
        )
    }

    /// Parses the engine's `[qos]` telemetry lines emitted by the first-token
    /// watchdog. Logrus prefixes the message, so the parser only looks for the
    /// known key/value tokens.
    nonisolated static func parseQoSLine(_ line: String) -> QoSMetric? {
        guard line.contains("[qos]") else { return nil }
        let timedOut = line.contains("first_token_timeout")
        guard timedOut || line.contains("first_token") else { return nil }
        guard line.contains("provider=antigravity") else { return nil }
        func value(_ key: String) -> Int? {
            guard let range = line.range(of: key + "=") else { return nil }
            let rest = line[range.upperBound...]
            let digits = rest.prefix { $0.isNumber }
            return Int(digits)
        }
        func text(_ key: String) -> String? {
            guard let range = line.range(of: key + "=") else { return nil }
            let rest = line[range.upperBound...]
            let token = rest.prefix { !$0.isWhitespace && $0 != "\"" }
            return token.isEmpty ? nil : String(token)
        }
        return QoSMetric(
            time: Date(),
            auth: text("auth") ?? "—",
            model: text("model") ?? "—",
            ttftMS: value("ttft_ms"),
            cooldownSeconds: value("cooldown_s"),
            strike: value("strike"),
            timedOut: timedOut
        )
    }

    /// Parse CLIProxyAPI gin logger lines (4+ pipe-separated columns):
    /// `[...] [gin_logger.go:56] 200 | 1.05s | 127.0.0.1 | GET "/v1/models"`
    private static func parseRequestLine(_ line: String) -> GatewayRequest? {
        guard line.contains("gin_logger") || line.contains("[GIN]") else { return nil }
        let parts = line.components(separatedBy: " | ")
        guard parts.count >= 4, let requestPart = parts.last else { return nil }
        let statusToken = parts[0].split(separator: " ").last.map(String.init) ?? ""
        guard let status = Int(statusToken) else { return nil }
        let duration = parts[1].trimmingCharacters(in: .whitespaces)
        guard let firstQuote = requestPart.firstIndex(of: "\""),
              let lastQuote = requestPart.lastIndex(of: "\""),
              firstQuote < lastQuote else { return nil }
        let path = String(requestPart[requestPart.index(after: firstQuote)..<lastQuote])
        let method = String(requestPart[..<firstQuote]).trimmingCharacters(in: .whitespaces)
        guard !method.isEmpty, path.hasPrefix("/") else { return nil }
        return GatewayRequest(time: Date(), method: method, path: path, status: status, duration: duration)
    }

    // MARK: - PID helpers

    private func writePIDFile(_ pid: pid_t?) {
        guard let pid else {
            removePIDFile()
            return
        }
        try? SecureFile.write(String(pid), to: URL(fileURLWithPath: pidPath))
    }

    private func readPIDFile() -> pid_t? {
        guard let text = try? String(contentsOfFile: pidPath, encoding: .utf8) else { return nil }
        guard let value = pid_t(text.trimmingCharacters(in: .whitespacesAndNewlines)) else { return nil }
        return value
    }

    /// PID from the file only when it currently runs our binary. This rules
    /// out a different process with a reused PID, but cannot prove ownership
    /// of a shared binary path.
    private static func verifiedPIDFile() -> pid_t? {
        let path = gatewayDir.appendingPathComponent("gateway.pid").path
        guard let text = try? String(contentsOfFile: path, encoding: .utf8) else { return nil }
        guard let pid = pid_t(text.trimmingCharacters(in: .whitespacesAndNewlines)) else { return nil }
        guard isGatewayProcess(pid) else { return nil }
        return pid
    }

    private func removePIDFile() {
        try? FileManager.default.removeItem(atPath: pidPath)
    }

    /// PID of the process listening on our port (covers gateways started outside the app).
    private func listenerPID() -> pid_t? {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/sbin/lsof")
        process.arguments = ["-tiTCP:\(port)", "-sTCP:LISTEN"]
        let pipe = Pipe()
        process.standardOutput = pipe
        process.standardError = FileHandle.nullDevice
        do {
            try process.run()
        } catch {
            return nil
        }
        process.waitUntilExit()
        let data = pipe.fileHandleForReading.readDataToEndOfFile()
        guard let text = String(data: data, encoding: .utf8) else { return nil }
        guard let first = text.split(separator: "\n").first else { return nil }
        return pid_t(first.trimmingCharacters(in: .whitespaces))
    }

    private static func processAlive(_ pid: pid_t) -> Bool {
        if kill(pid, 0) == 0 { return true }
        return errno == EPERM
    }

    /// Resolves symlinks (`/var` vs `/private/var`) before comparing binary
    /// paths so a different file with the same basename is never mistaken for
    /// our gateway.
    static func sameBinaryPath(_ left: String, _ right: String) -> Bool {
        func resolved(_ path: String) -> String {
            let buffer = UnsafeMutablePointer<CChar>.allocate(capacity: Int(PATH_MAX))
            defer { buffer.deallocate() }
            guard realpath(path, buffer) != nil else {
                return URL(fileURLWithPath: path).standardizedFileURL.resolvingSymlinksInPath().path
            }
            return String(cString: buffer)
        }
        return resolved(left) == resolved(right)
    }

    /// True only when `pid` runs the exact binary this app would launch. The
    /// basename alone is not enough: a different `cliproxyapi` from another
    /// checkout must never be adopted or killed.
    static func isGatewayProcess(
        _ pid: pid_t,
        binary: String? = nil,
        pathOfPID: @MainActor (pid_t) -> String? = processPath
    ) -> Bool {
        guard pid != getpid(), let path = pathOfPID(pid) else { return false }
        guard let own = binary ?? locateBinary() else { return false }
        return sameBinaryPath(own, path)
    }

    private static func processPath(_ pid: pid_t) -> String? {
        let maxPath = 4096
        var buffer = [UInt8](repeating: 0, count: maxPath)
        let length = proc_pidpath(pid, &buffer, UInt32(maxPath))
        guard length > 0 else { return nil }
        return String(cString: buffer)
    }

    /// PID of a process listening on our port that is actually our binary.
    private func adoptedListenerPID() -> pid_t? {
        guard let pid = listenerPID(), Self.isGatewayProcess(pid) else { return nil }
        return pid
    }

    private func terminateProcess(pid: pid_t, grace: TimeInterval) async {
        kill(pid, SIGTERM)
        let deadline = Date().addingTimeInterval(grace)
        while Date() < deadline {
            if !Self.processAlive(pid) { return }
            try? await Task.sleep(nanoseconds: 150_000_000)
        }
        kill(pid, SIGKILL)
        try? await Task.sleep(nanoseconds: 200_000_000)
    }
}
