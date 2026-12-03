import Foundation
import Combine

/// A model source is an upstream provider registered in the Melon gateway
/// (`api-keys.openai-compatibility`). Key-based sources are OpenRouter,
/// OpenCode, CommandCode, DeepInfra and the Vercel AI Gateway.
///
/// OpenCode Console serves every model family (GPT, Claude, Gemini, GLM, …)
/// through its OpenAI-compatible surface, so one upstream entry is enough.
struct ModelSource: Identifiable, Codable, Equatable {
    /// Wire protocol of a user-defined provider. Built-in sources keep their
    /// historical routing and leave this empty.
    enum APIProtocol: String, Codable, CaseIterable, Identifiable {
        case openAIChat = "openai-chat"
        case openAIResponses = "openai-responses"
        case anthropic
        case gemini

        var id: String { rawValue }

        var title: String {
            switch self {
            case .openAIChat: return L("OpenAI Chat Completions")
            case .openAIResponses: return L("OpenAI Responses")
            case .anthropic: return L("Anthropic Messages")
            case .gemini: return L("Gemini API")
            }
        }

        /// What the gateway appends to the base URL, shown under the field so
        /// a custom endpoint is entered at the right depth.
        var baseURLHint: String {
            switch self {
            case .openAIChat: return L("API root including the version, for example https://gateway.example/v1. /chat/completions is appended.")
            case .openAIResponses: return L("API root including the version, for example https://gateway.example/v1. /responses is appended.")
            case .anthropic: return L("API root without /v1, for example https://api.anthropic.com. /v1/messages is appended.")
            case .gemini: return L("API root without /v1beta, for example https://generativelanguage.googleapis.com. /v1beta/models is appended.")
            }
        }
    }

    enum Kind: String, Codable {
        case openRouter
        case openCode
        /// CommandCode provider API: the OpenAI-compatible models ride
        /// `openai-compatibility`, the Claude ids served only through
        /// `/messages` ride `api-keys.claude`.
        case commandCode
        case deepInfra
        case nvidia
        case vercel
        /// Z.ai GLM Coding Plan: OpenAI-compatible Coding endpoint with an
        /// API key from Personal Coding Plan → Plan Overview.
        case zai
        /// Anthropic Claude: served from the engine OAuth account by default
        /// (no key); `apiKey` holds the optional API-key fallback.
        case claude
        /// Google Antigravity: OAuth-only (no key, no gateway config block);
        /// the engine serves the models from its own auth file.
        case antigravity
        /// Local AI: local inference engine (llama-server) providing GGUF models.
        case localAI
        /// User-defined provider: any endpoint speaking one of the four
        /// supported protocols. The identifier doubles as the model prefix.
        case custom
        /// Native plugin provider. These rows are synthetic: they give the
        /// Codex picker the models a plugin executor registered, but they are
        /// never persisted and never emitted into `api-keys`.
        case plugin
    }

    var id: String
    var kind: Kind
    var title: String
    var baseURL: String
    var apiKey: String
    var enabled: Bool
    var models: [SourceModel]
    /// Set for `.custom` sources; empty for built-ins.
    var apiProtocol: APIProtocol? = nil
    /// Engine selection tier for this provider. Higher wins: the engine picks
    /// the highest tier that still has a healthy credential before it falls
    /// back to a lower one, so a fast provider can be preferred over a slow
    /// neighbour without removing the neighbour from the failover chain. Zero
    /// means "no preference" and is left out of the file.
    var priority: Int? = nil
    /// Extra headers sent upstream. Some providers sit behind Cloudflare and
    /// refuse the engine's default Go user agent with `error code: 1010`, and
    /// others need a protocol version pinned. Empty means "send nothing extra".
    var headers: [String: String]? = nil
    /// Extra API keys beyond `apiKey`. The canonical pool is the merge of
    /// both forms (primary first, deduplicated), see `keyPool`; the engine
    /// receives the whole pool in the provider's `keys:` list and rotates it
    /// with the configured routing strategy.
    var extraKeys: [String]? = nil

    var selectedModels: [SourceModel] { models.filter(\.enabled) }

    /// The canonical API-key pool: the primary key first, then the extras,
    /// trimmed, deduplicated, order preserved. Empty and duplicate entries
    /// never reach the gateway config.
    var keyPool: [String] {
        var keys: [String] = []
        let primary = apiKey.trimmingCharacters(in: .whitespacesAndNewlines)
        if !primary.isEmpty { keys.append(primary) }
        for key in extraKeys ?? [] {
            let value = key.trimmingCharacters(in: .whitespacesAndNewlines)
            if !value.isEmpty, !keys.contains(value) { keys.append(value) }
        }
        return keys
    }

    var effectiveProtocol: APIProtocol { apiProtocol ?? .openAIChat }
}

/// One model inside a source. `id` is the upstream model name; `alias` is the
/// name the Codex app uses (and which the gateway maps back to `id`).
struct SourceModel: Identifiable, Codable, Equatable {
    var id: String
    var display: String
    var contextLength: Int?
    var enabled: Bool
    var alias: String
    /// Free-tier OpenCode models are blocked outside the OpenCode app itself.
    var freeTier: Bool?
    /// USD per token from the provider model list (OpenRouter exposes these).
    var promptPerToken: Double?
    var completionPerToken: Double?
    var cacheReadPerToken: Double?
    /// OpenCode: the model is served by the Go subscription endpoints.
    var goTier: Bool?
    /// CommandCode: the model is served only through the Anthropic
    /// `/messages` endpoint, so it cannot ride `openai-compatibility`.
    var anthropicOnly: Bool?
    /// Whether the upstream model accepts image input. `nil` means unknown
    /// (stores written before this field); the Codex catalog treats unknown
    /// as text-only.
    var supportsImages: Bool?
    /// Provider routing configuration
    var provider: String? = nil
    var sortOrder: String? = nil
    var fallback: Bool? = nil
    var isFloorModel: Bool? = nil
    var isNitroModel: Bool? = nil

    var isOpenRouterFree: Bool {
        id.hasSuffix(":free") || (promptPerToken == 0 && completionPerToken == 0)
    }
}

/// One model from the Z.ai Coding Plan `/models` response, or from the
/// built-in fallback catalog when that endpoint is unavailable.
struct ZaiModel: Equatable {
    var id: String
    var display: String
    var contextLength: Int?
    var supportsImages: Bool?
}

/// Registry ids served by Antigravity (CLIProxyAPI `models.json`). Used in two
/// places: as the Antigravity allowlist when `/v1/models` omits ownership, and
/// as the subtraction set for the Claude loader. Top-level (not actor-bound)
/// so the ownership predicates stay `nonisolated` and testable.
enum AntigravityModelRegistry {
    static let ids: Set<String> = [
        "claude-opus-4-6-thinking",
        "claude-sonnet-4-6",
        "claude-opus-5-5-high",
        "claude-sonnet-5-5-high",
        "gemini-4-argon-high",
        "gemini-3.8-flash-high",
        "gemini-3.8-flash-low",
        "gemini-3.8-flash-medium",
        "gemini-2.5-pro",
        "gemini-3-flash",
        "gemini-3.1-flash-image",
        "gpt-oss-120b-medium",
        "gemini-3.1-flash-lite",
        "gemini-3.5-flash-lite",
    ]
}

struct OpenRouterConfig: Codable {
    var key: String
    var enabled: Bool
    var providerSettings: [String: String]
    var defaultStrategy: String
}

/// Model sources: OpenRouter, OpenCode, DeepInfra and the Vercel AI Gateway,
/// all key-based. Persists user choices in
/// `~/Library/Application Support/MelonTools/model-sources.json` (0600) and
/// renders the gateway `api-keys.openai-compatibility` block.
@MainActor
final class ModelSourcesStore: ObservableObject {
    static let shared = ModelSourcesStore()

    // OpenCode Console: the account model list and the OpenAI-compatible
    // inference surface that fronts every model family.
    static let openCodeModelsURL = "https://opencode.ai/inference/v1/models"
    static let openCodeBaseURL = "https://opencode.ai/inference/openai/v1"
    /// Go subscription surface: models listed here are billed against the Go
    /// plan instead of the console balance, and the endpoint requires the
    /// `x-opencode-session` header.
    static let openCodeGoModelsURL = "https://opencode.ai/inference/go/v1/models"
    static let openCodeGoBaseURL = "https://opencode.ai/inference/go/openai/v1"
    static let openRouterModelsURL = "https://openrouter.ai/api/v1/models"
    static let openRouterBaseURL = "https://openrouter.ai/api/v1"
    /// CommandCode provider API: one base URL serves both surfaces, and
    /// `/models` is public (the key is validated by a completion call).
    static let commandCodeBaseURL = "https://api.commandcode.ai/provider/v1"
    static let commandCodeModelsURL = "https://api.commandcode.ai/provider/v1/models"
    /// Every CommandCode model is aliased with this prefix.
    static let commandCodeAliasPrefix = "commandcode/"
    static let appUserAgent = "MelonTools/1.4"
    /// DeepInfra's OpenAI-compatible surface. The model list is public, but the
    /// key is validated against `/v1/me` before it is saved.
    static let deepInfraModelsURL = "https://api.deepinfra.com/v1/openai/models"
    static let deepInfraBaseURL = "https://api.deepinfra.com/v1/openai"
    static let deepInfraMeURL = "https://api.deepinfra.com/v1/me"
    static let nvidiaBaseURL = "https://integrate.api.nvidia.com/v1"
    static let nvidiaModelsURL = "https://integrate.api.nvidia.com/v1/models"
    /// Vercel AI Gateway. `/v1/credits` validates the key and returns the
    /// team-level balance; `/v1/models` is public.
    static let vercelModelsURL = "https://ai-gateway.vercel.sh/v1/models"
    static let vercelBaseURL = "https://ai-gateway.vercel.sh/v1"
    static let vercelCreditsURL = "https://ai-gateway.vercel.sh/v1/credits"
    /// Z.ai GLM Coding Plan. The Coding-only endpoint is required for plan
    /// quota; the general `/api/paas/v4` endpoint is a pay-as-you-go surface.
    static let zaiBaseURL = "https://api.z.ai/api/coding/paas/v4"
    static let zaiModelsURL = "https://api.z.ai/api/coding/paas/v4/models"
    static let zaiAliasPrefix = "zai/"

    @Published private(set) var sources: [ModelSource] = [] {
        didSet { priceIndex = nil }
    }
    @Published var openRouterConfig: OpenRouterConfig = OpenRouterConfig(key: "", enabled: true, providerSettings: [:], defaultStrategy: "price")
    @Published var openRouterKey: String = ""
    @Published var openCodeKey: String = ""
    @Published var commandCodeKey: String = ""
    @Published var deepInfraKey: String = ""
    @Published var nvidiaKey: String = ""
    @Published var vercelKey: String = ""
    @Published var zaiKey: String = ""
    /// Optional Anthropic API key (fallback when no OAuth account is used).
    @Published var claudeKey: String = ""
    /// Extra API keys per provider (`openRouterKeys`, `zaiKeys`, ...). The
    /// single-key fields above stay the primary key; the canonical pool is
    /// the merge of both forms, and `save()` mirrors the pool into the
    /// matching source — the same bookkeeping `nvidiaKey` and `claudeKey`
    /// already have.
    @Published var openRouterKeys: [String] = []
    @Published var openCodeKeys: [String] = []
    @Published var commandCodeKeys: [String] = []
    @Published var deepInfraKeys: [String] = []
    @Published var nvidiaKeys: [String] = []
    @Published var vercelKeys: [String] = []
    @Published var zaiKeys: [String] = []
    /// Anthropic console API keys beyond `claudeKey`.
    @Published var claudeKeys: [String] = []
    @Published private(set) var note: String?
    @Published private(set) var isBusy = false
    @Published private(set) var lastApply: String?

    private let fm = FileManager.default
    private var lastPriceHydration = Date.distantPast
    private var lastGoAccessRefresh = Date.distantPast

    let storeURL: URL

    private struct Persisted: Codable {
        var openRouterKey: String?
        var openCodeKey: String?
        var commandCodeKey: String?
        var deepInfraKey: String?
        var nvidiaKey: String?
        var vercelKey: String?
        var zaiKey: String?
        var claudeKey: String?
        var sources: [ModelSource]?
    }
    private struct PersistedNew: Codable {
        var openRouterConfig: OpenRouterConfig?
        var openRouterKey: String?
        var openCodeKey: String?
        var commandCodeKey: String?
        var deepInfraKey: String?
        var nvidiaKey: String?
        var vercelKey: String?
        var zaiKey: String?
        var claudeKey: String?
        var openRouterKeys: [String]?
        var openCodeKeys: [String]?
        var commandCodeKeys: [String]?
        var deepInfraKeys: [String]?
        var nvidiaKeys: [String]?
        var vercelKeys: [String]?
        var zaiKeys: [String]?
        var claudeKeys: [String]?
        var sources: [ModelSource]?
    }

    /// Fallback that keeps the pasted keys when an older store cannot decode.
    private struct PersistedKeys: Codable {
        var openRouterKey: String?
        var openCodeKey: String?
        var commandCodeKey: String?
        var deepInfraKey: String?
        var nvidiaKey: String?
        var vercelKey: String?
        var zaiKey: String?
        var claudeKey: String?
    }

    /// `storeURL` is injectable so tests can use an isolated store file.
    init(storeURL: URL? = nil) {
        self.storeURL = storeURL ?? CodexStore.supportDir.appendingPathComponent("model-sources.json")
        load()
    }

    // MARK: - Persistence

    /// True once the store was read successfully, or when no store exists yet.
    /// A file that exists but decodes to neither known shape leaves this false:
    /// writing the gateway config from an empty in-memory list would strip
    /// every external provider.
    private(set) var isLoaded = false

    func load() {
        guard FileManager.default.fileExists(atPath: storeURL.path) else {
            isLoaded = true
            return
        }
        guard let data = try? Data(contentsOf: storeURL) else { return }

        // Attempt to decode as PersistedNew (current format)
        if let persisted = try? JSONDecoder().decode(PersistedNew.self, from: data) {
            let key = persisted.openRouterKey ?? persisted.openRouterConfig?.key ?? ""
            openRouterKey = key
            openRouterConfig = persisted.openRouterConfig ?? OpenRouterConfig(key: key, enabled: true, providerSettings: [:], defaultStrategy: "price")
            openRouterConfig.key = key
            openCodeKey = persisted.openCodeKey ?? ""
            commandCodeKey = persisted.commandCodeKey ?? ""
            deepInfraKey = persisted.deepInfraKey ?? ""
            nvidiaKey = persisted.nvidiaKey ?? persisted.sources?.first { $0.kind == .nvidia }?.apiKey ?? ""
            vercelKey = persisted.vercelKey ?? ""
            zaiKey = persisted.zaiKey ?? persisted.sources?.first { $0.kind == .zai }?.apiKey ?? ""
            claudeKey = persisted.claudeKey ?? persisted.sources?.first { $0.kind == .claude }?.apiKey ?? ""
            openRouterKeys = persisted.openRouterKeys ?? []
            openCodeKeys = persisted.openCodeKeys ?? []
            commandCodeKeys = persisted.commandCodeKeys ?? []
            deepInfraKeys = persisted.deepInfraKeys ?? []
            nvidiaKeys = persisted.nvidiaKeys ?? []
            vercelKeys = persisted.vercelKeys ?? []
            zaiKeys = persisted.zaiKeys ?? []
            claudeKeys = persisted.claudeKeys ?? []
            sources = persisted.sources ?? []
            isLoaded = true
            let backfilled = backfillImageCapabilities()
            let migrated = migrateOpenRouterAliases()
            if backfilled || migrated { save() }
            return
        }

        // Fallback to legacy Persisted (old format)
        if let persisted = try? JSONDecoder().decode(Persisted.self, from: data) {
            let key = persisted.openRouterKey ?? ""
            openRouterKey = key
            openRouterConfig = OpenRouterConfig(key: key, enabled: true, providerSettings: [:], defaultStrategy: "price")
            openCodeKey = persisted.openCodeKey ?? ""
            commandCodeKey = persisted.commandCodeKey ?? ""
            deepInfraKey = persisted.deepInfraKey ?? ""
            nvidiaKey = persisted.nvidiaKey ?? persisted.sources?.first { $0.kind == .nvidia }?.apiKey ?? ""
            vercelKey = persisted.vercelKey ?? ""
            zaiKey = persisted.zaiKey ?? persisted.sources?.first { $0.kind == .zai }?.apiKey ?? ""
            claudeKey = persisted.claudeKey ?? persisted.sources?.first { $0.kind == .claude }?.apiKey ?? ""
            sources = persisted.sources ?? []
            isLoaded = true
            let backfilled = backfillImageCapabilities()
            let migrated = migrateOpenRouterAliases()
            if backfilled || migrated { save() }
            return
        }

        // Minimal fallback for raw key files
        if let keys = try? JSONDecoder().decode(PersistedKeys.self, from: data) {
            let key = keys.openRouterKey ?? ""
            openRouterKey = key
            openRouterConfig = OpenRouterConfig(key: key, enabled: true, providerSettings: [:], defaultStrategy: "price")
            openCodeKey = keys.openCodeKey ?? ""
            commandCodeKey = keys.commandCodeKey ?? ""
            deepInfraKey = keys.deepInfraKey ?? ""
            nvidiaKey = keys.nvidiaKey ?? ""
            vercelKey = keys.vercelKey ?? ""
            zaiKey = keys.zaiKey ?? ""
            claudeKey = keys.claudeKey ?? ""
            isLoaded = true
        }
    }

    /// Debounced auto-apply. Selecting a model must reach `/v1/models`
    /// without a manual "Apply": the engine hot-reloads `config.yaml`, so the
    /// only missing piece was writing it after every change.
    private var autoApplyWork: DispatchWorkItem?
    private var isApplying = false

    /// Users can turn it off in Settings; on by default.
    static var autoApplyEnabled: Bool {
        get {
            UserDefaults.standard.object(forKey: "azureModelAutoApply") as? Bool ?? true
        }
        set { UserDefaults.standard.set(newValue, forKey: "azureModelAutoApply") }
    }

    private func scheduleAutoApply() {
        guard Self.autoApplyEnabled, !isApplying else { return }
        autoApplyWork?.cancel()
        let work = DispatchWorkItem { [weak self] in
            guard let self else { return }
            Task { @MainActor in
                guard !self.isApplying else { return }
                self.isApplying = true
                await self.apply()
                self.isApplying = false
            }
        }
        autoApplyWork = work
        // Coalesce a burst of clicks into one gateway rewrite.
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.6, execute: work)
    }

    func save() {
        if let index = sources.firstIndex(where: { $0.kind == .nvidia }) {
            sources[index].apiKey = nvidiaKey.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        // The fallback key lives in two places by design: the editable field
        // and the claude source (`api-keys.claude` needs it on the source).
        if let index = sources.firstIndex(where: { $0.kind == .claude }) {
            sources[index].apiKey = claudeKey.trimmingCharacters(in: .whitespacesAndNewlines)
        } else if !claudeKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            // A pasted fallback key must survive even before the model list
            // is loaded — create the source so the gateway config can use it.
            let claudeExtras = extraKeys(for: .claude)
            sources.append(ModelSource(
                id: "claude",
                kind: .claude,
                title: "Claude",
                baseURL: Self.claudeBaseURL,
                apiKey: claudeKey.trimmingCharacters(in: .whitespacesAndNewlines),
                enabled: true,
                models: [],
                extraKeys: claudeExtras.isEmpty ? nil : claudeExtras
            ))
        }
        syncKeyPoolsIntoSources()

        var persistedOpenRouterConfig = openRouterConfig
        persistedOpenRouterConfig.key = openRouterKey
        let persisted = PersistedNew(
            openRouterConfig: persistedOpenRouterConfig,
            openRouterKey: openRouterKey,
            openCodeKey: openCodeKey,
            commandCodeKey: commandCodeKey,
            deepInfraKey: deepInfraKey,
            nvidiaKey: nvidiaKey,
            vercelKey: vercelKey,
            zaiKey: zaiKey,
            claudeKey: claudeKey,
            openRouterKeys: openRouterKeys,
            openCodeKeys: openCodeKeys,
            commandCodeKeys: commandCodeKeys,
            deepInfraKeys: deepInfraKeys,
            nvidiaKeys: nvidiaKeys,
            vercelKeys: vercelKeys,
            zaiKeys: zaiKeys,
            claudeKeys: claudeKeys,
            sources: sources
        )
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        guard let data = try? encoder.encode(persisted) else { return }
        try? SecureFile.write(data, to: storeURL)
        scheduleAutoApply()
    }

    /// Stores written before 1.4.1 kept the raw OpenRouter id as the alias; the
    /// `openrouter/` prefix is what routes those models to the price sorting
    /// rule in the gateway config.
    @discardableResult
    private func migrateOpenRouterAliases() -> Bool {
        guard let index = sources.firstIndex(where: { $0.kind == .openRouter }) else { return false }
        var source = sources[index]
        var changed = false
        for modelIndex in source.models.indices {
            let model = source.models[modelIndex]
            guard !model.alias.hasPrefix(Self.openRouterAliasPrefix) else { continue }
            source.models[modelIndex].alias = Self.openRouterAlias(model.id)
            changed = true
        }
        guard changed else { return false }
        sources[index] = source
        return true
    }

    /// Fills `supportsImages` for stores written before the flag existed.
    /// Claude and Antigravity have deterministic defaults; OpenRouter/OpenCode
    /// stay unknown until a model-list reload or the picker toggle sets them.
    @discardableResult
    private func backfillImageCapabilities() -> Bool {
        var changed = false
        for sourceIndex in sources.indices {
            let kind = sources[sourceIndex].kind
            for modelIndex in sources[sourceIndex].models.indices {
                guard sources[sourceIndex].models[modelIndex].supportsImages == nil else { continue }
                let id = sources[sourceIndex].models[modelIndex].id
                let images: Bool?
                switch kind {
                case .claude:
                    images = true
                case .antigravity:
                    images = Self.antigravitySupportsImages(id)
                case .zai:
                    images = Self.zaiSupportsImages(id)
                case .openRouter, .openCode, .commandCode, .deepInfra, .nvidia, .vercel, .custom, .plugin:
                    images = nil
                case .localAI:
                    images = false
                }
                guard let images else { continue }
                sources[sourceIndex].models[modelIndex].supportsImages = images
                changed = true
            }
        }
        return changed
    }

    // MARK: - Queries

    var openRouterSource: ModelSource? { sources.first { $0.id == "openrouter" } }

    var openCodeSource: ModelSource? { sources.first { $0.id == "opencode" } }

    var commandCodeSource: ModelSource? { sources.first { $0.id == "commandcode" } }

    var deepInfraSource: ModelSource? { sources.first { $0.id == "deepinfra" } }

    var nvidiaSource: ModelSource? { sources.first { $0.id == "nvidia" } }

    var vercelSource: ModelSource? { sources.first { $0.id == "vercel" } }

    var zaiSource: ModelSource? { sources.first { $0.id == "zai" } }

    var claudeSource: ModelSource? { sources.first { $0.id == "claude" } }

    var antigravitySource: ModelSource? { sources.first { $0.id == "antigravity" } }

    /// The local AI source as it appears to the gateway. Pure so the Ready
    /// filter, canonical alias, relay URL, per-slot context and token can be
    /// regression-tested without touching the user's registry.
    nonisolated static func localAISource(
        models: [LocalModel],
        port: Int,
        token: String,
        slots: Int
    ) -> ModelSource? {
        // Only a model that is actually served right now may be advertised:
        // `/v1/models` listed installed-but-stopped models, and every request to
        // one of them failed with a raw connection error (§14.2).
        let ready = models.filter { $0.runtimeStatus == .ready }
        guard !ready.isEmpty else { return nil }
        // The relay, not the router: it forwards every call and merges the
        // model's system prompt into the request body on the way through.
        let sourceModels = ready.map { model in
            let alias = model.id.hasPrefix("local/") ? model.id : "local/\(model.id)"
            // Per-slot context: `--parallel` splits the window, and clients that
            // size their prompts from this number must see the truth.
            return SourceModel(
                id: model.id,
                display: model.displayName,
                contextLength: model.effectiveContext(parallelSlots: slots),
                enabled: true,
                alias: alias,
                supportsImages: model.capabilities.contains(.vision)
            )
        }
        return ModelSource(
            id: "melon-local-ai",
            kind: .localAI,
            title: "Local AI",
            baseURL: "http://127.0.0.1:\(port)/v1",
            apiKey: token,
            enabled: true,
            models: sourceModels
        )
    }

    /// Appends the local source to a base list. `effectiveSources` is only the
    /// live wrapper; tests call this with an isolated model list.
    nonisolated static func effectiveSources(
        base: [ModelSource],
        localModels: [LocalModel],
        port: Int,
        token: String,
        slots: Int
    ) -> [ModelSource] {
        var result = base
        if let local = localAISource(models: localModels, port: port, token: token, slots: slots) {
            result.append(local)
        }
        return result
    }

    @MainActor
    var effectiveSources: [ModelSource] {
        Self.effectiveSources(
            base: sources,
            localModels: LocalModelStore.shared.models,
            port: LocalInferenceService.shared.publishedPort,
            token: LocalInferenceService.shared.internalToken,
            slots: LocalInferenceService.parallelRequests
        )
    }


    func source(id: String) -> ModelSource? { sources.first { $0.id == id } }

    // MARK: - Key pools

    /// The store-level extras of a built-in provider, trimmed and deduplicated.
    func extraKeys(for kind: ModelSource.Kind) -> [String] {
        let raw: [String]
        switch kind {
        case .openRouter: raw = openRouterKeys
        case .openCode: raw = openCodeKeys
        case .commandCode: raw = commandCodeKeys
        case .deepInfra: raw = deepInfraKeys
        case .nvidia: raw = nvidiaKeys
        case .vercel: raw = vercelKeys
        case .zai: raw = zaiKeys
        case .claude: raw = claudeKeys
        default: raw = []
        }
        var seen = Set<String>()
        var keys: [String] = []
        for key in raw {
            let value = key.trimmingCharacters(in: .whitespacesAndNewlines)
            if !value.isEmpty, seen.insert(value).inserted { keys.append(value) }
        }
        return keys
    }

    /// Persists edited extras and mirrors them into the matching source, so
    /// the gateway config picks them up without re-running "Load models".
    func setExtraKeys(_ keys: [String], for kind: ModelSource.Kind) {
        let cleaned: [String] = {
            var seen = Set<String>()
            var values: [String] = []
            for key in keys {
                let value = key.trimmingCharacters(in: .whitespacesAndNewlines)
                if !value.isEmpty, seen.insert(value).inserted { values.append(value) }
            }
            return values
        }()
        switch kind {
        case .openRouter: openRouterKeys = cleaned
        case .openCode: openCodeKeys = cleaned
        case .commandCode: commandCodeKeys = cleaned
        case .deepInfra: deepInfraKeys = cleaned
        case .nvidia: nvidiaKeys = cleaned
        case .vercel: vercelKeys = cleaned
        case .zai: zaiKeys = cleaned
        case .claude: claudeKeys = cleaned
        default: return
        }
        save()
    }

    /// Mirrors the store-level key pools into their sources: the source
    /// carries `extraKeys` into the gateway config render, exactly like the
    /// primary `nvidiaKey`/`claudeKey` sync above.
    private func syncKeyPoolsIntoSources() {
        let pools: [(kind: ModelSource.Kind, keys: [String])] = [
            (.openRouter, extraKeys(for: .openRouter)),
            (.openCode, extraKeys(for: .openCode)),
            (.commandCode, extraKeys(for: .commandCode)),
            (.deepInfra, extraKeys(for: .deepInfra)),
            (.nvidia, extraKeys(for: .nvidia)),
            (.vercel, extraKeys(for: .vercel)),
            (.zai, extraKeys(for: .zai)),
            (.claude, extraKeys(for: .claude)),
        ]
        for pool in pools {
            if let index = sources.firstIndex(where: { $0.kind == pool.kind }) {
                sources[index].extraKeys = pool.keys.isEmpty ? nil : pool.keys
            }
        }
    }

    // MARK: - Custom providers

    var customSources: [ModelSource] { sources.filter { $0.kind == .custom } }

    /// Identifiers the gateway already owns or emits itself. A custom provider
    /// may not reuse them: the model name is the routing key.
    nonisolated static let reservedCustomIdentifiers: Set<String> = [
        "openrouter", "opencode", "commandcode", "deepinfra", "nvidia",
        "vercel", "zai", "claude", "antigravity", "local", "melon-local-ai",
    ]

    /// Empty when valid, otherwise a localized reason the form can show.
    nonisolated static func customIdentifierProblem(
        _ raw: String,
        sources: [ModelSource],
        excluding: String? = nil
    ) -> String? {
        let value = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if value.isEmpty { return L("Enter a provider identifier.") }
        let pattern = "^[a-z][a-z0-9-]{1,31}$"
        guard value.range(of: pattern, options: .regularExpression) != nil else {
            return L("Use 2-32 lowercase letters, digits or hyphens, starting with a letter.")
        }
        if reservedCustomIdentifiers.contains(value) {
            return L("This identifier is reserved by a built-in provider.")
        }
        if sources.contains(where: { $0.kind == .custom && $0.id == value && $0.id != excluding }) {
            return L("A provider with this identifier already exists.")
        }
        return nil
    }

    /// Trims, drops the trailing slash and rejects anything that is not a
    /// plain http(s) URL with a host.
    nonisolated static func normalizedBaseURL(_ raw: String) -> String? {
        var value = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        while value.hasSuffix("/") { value.removeLast() }
        guard !value.isEmpty,
              let components = URLComponents(string: value),
              let scheme = components.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              let host = components.host, !host.isEmpty,
              components.query == nil, components.fragment == nil else { return nil }
        return value
    }

    nonisolated static func customAlias(identifier: String, modelID: String) -> String {
        let prefix = identifier.trimmingCharacters(in: .whitespacesAndNewlines)
        let model = modelID.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !prefix.isEmpty else { return model }
        return model.hasPrefix(prefix + "/") ? model : "\(prefix)/\(model)"
    }

    /// Writes a provider model row and maps that back to the stored canonical
    /// alias, so a renamed identifier cannot leave stale routing keys behind.
    nonisolated static func normalizedCustomModels(
        identifier: String,
        models: [SourceModel]
    ) -> [SourceModel] {
        var seen = Set<String>()
        return models.compactMap { model in
            let id = model.id.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !id.isEmpty, seen.insert(id).inserted else { return nil }
            var copy = model
            copy.id = id
            copy.alias = customAlias(identifier: identifier, modelID: id)
            return copy
        }
    }

    func saveCustomSource(
        originalID: String?,
        identifier rawIdentifier: String,
        title rawTitle: String,
        baseURL rawBaseURL: String,
        apiProtocol: ModelSource.APIProtocol,
        apiKey rawKey: String,
        priority: Int? = nil,
        models: [SourceModel],
        extraKeys rawExtraKeys: [String] = []
    ) -> String? {
        let identifier = rawIdentifier.trimmingCharacters(in: .whitespacesAndNewlines)
        if let problem = Self.customIdentifierProblem(identifier, sources: sources, excluding: originalID) {
            return problem
        }
        let title = rawTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !title.isEmpty else { return L("Enter a display name.") }
        guard let baseURL = Self.normalizedBaseURL(rawBaseURL) else {
            return L("Enter a valid http or https base URL.")
        }
        let key = rawKey.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !key.isEmpty else { return L("Enter an API key.") }
        let normalizedModels = Self.normalizedCustomModels(identifier: identifier, models: models)
        guard normalizedModels.contains(where: \.enabled) else {
            return L("Enable at least one model.")
        }

        let existingIndex = originalID.flatMap { original in
            sources.firstIndex { $0.kind == .custom && $0.id == original }
        }
        // Same cleaning as the store-level pools: trimmed, deduplicated, no
        // empty lines, and the primary key never rides along as an extra.
        var cleanedExtras: [String] = []
        for raw in rawExtraKeys {
            let value = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            if !value.isEmpty, value != key, !cleanedExtras.contains(value) {
                cleanedExtras.append(value)
            }
        }
        let source = ModelSource(
            id: identifier,
            kind: .custom,
            title: title,
            baseURL: baseURL,
            apiKey: key,
            enabled: existingIndex.map { sources[$0].enabled } ?? true,
            models: normalizedModels,
            apiProtocol: apiProtocol,
            priority: priority,
            extraKeys: cleanedExtras.isEmpty ? nil : cleanedExtras
        )
        if let index = existingIndex {
            sources[index] = source
        } else {
            sources.append(source)
        }
        save()
        scheduleAutoApply()
        return nil
    }

    func removeCustomSource(id: String) {
        guard sources.contains(where: { $0.kind == .custom && $0.id == id }) else { return }
        sources.removeAll { $0.kind == .custom && $0.id == id }
        save()
        scheduleAutoApply()
    }

    func setCustomSourceEnabled(_ id: String, enabled: Bool) {
        guard let index = sources.firstIndex(where: { $0.kind == .custom && $0.id == id }) else { return }
        sources[index].enabled = enabled
        save()
        scheduleAutoApply()
    }

    enum CustomProviderError: LocalizedError {
        case message(String)
        var errorDescription: String? {
            switch self {
            case .message(let text): return text
            }
        }
    }

    /// `/models` URL for the plain protocols, with the version segment the
    /// protocol's gateway entry expects stripped or added as needed.
    nonisolated static func customModelsURL(
        baseURL: String,
        apiProtocol: ModelSource.APIProtocol
    ) -> URL? {
        guard var base = normalizedBaseURL(baseURL) else { return nil }
        if base.hasSuffix("/models") { return URL(string: base) }
        switch apiProtocol {
        case .openAIChat, .openAIResponses:
            base += "/models"
        case .anthropic:
            base += base.hasSuffix("/v1") ? "/models" : "/v1/models"
        case .gemini:
            if base.hasSuffix("/v1beta") || base.hasSuffix("/v1") {
                base += "/models"
            } else {
                base += "/v1beta/models"
            }
        }
        return URL(string: base)
    }

    /// Base URL written into the gateway config. Anthropic and Gemini append
    /// their own version prefix, so a pasted `/v1` (or `/v1beta`) would
    /// otherwise produce `/v1/v1/messages`.
    nonisolated static func gatewayBaseURL(baseURL: String, apiProtocol: ModelSource.APIProtocol) -> String {
        guard var base = normalizedBaseURL(baseURL) else { return baseURL }
        switch apiProtocol {
        case .anthropic:
            if base.hasSuffix("/v1") { base.removeLast(3) }
        case .gemini:
            if base.hasSuffix("/v1beta") { base.removeLast(7) }
            else if base.hasSuffix("/v1") { base.removeLast(3) }
        case .openAIChat, .openAIResponses:
            break
        }
        while base.hasSuffix("/") { base.removeLast() }
        return base
    }

    func fetchCustomModels(
        identifier: String,
        baseURL: String,
        apiProtocol: ModelSource.APIProtocol,
        apiKey: String
    ) async throws -> [SourceModel] {
        let key = apiKey.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !key.isEmpty else { throw CustomProviderError.message(L("Enter an API key first.")) }
        guard let url = Self.customModelsURL(baseURL: baseURL, apiProtocol: apiProtocol) else {
            throw CustomProviderError.message(L("Enter a valid http or https base URL."))
        }
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        request.timeoutInterval = 30
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue(Self.appUserAgent, forHTTPHeaderField: "User-Agent")
        switch apiProtocol {
        case .openAIChat, .openAIResponses:
            request.setValue("Bearer \(key)", forHTTPHeaderField: "Authorization")
        case .anthropic:
            request.setValue(key, forHTTPHeaderField: "x-api-key")
            request.setValue("2023-06-01", forHTTPHeaderField: "anthropic-version")
        case .gemini:
            request.setValue(key, forHTTPHeaderField: "x-goog-api-key")
        }
        let (data, response) = try await URLSession.shared.data(for: request)
        if let http = response as? HTTPURLResponse, !(200...299).contains(http.statusCode) {
            let body = String(data: data, encoding: .utf8) ?? ""
            let detail = body.trimmingCharacters(in: .whitespacesAndNewlines).prefix(200)
            throw CustomProviderError.message("HTTP \(http.statusCode)" + (detail.isEmpty ? "" : ": \(detail)"))
        }
        let models = try Self.parseCustomModels(data, identifier: identifier)
        guard !models.isEmpty else {
            throw CustomProviderError.message(L("The endpoint returned no models."))
        }
        return models
    }

    /// Accepts the OpenAI (`data`), Anthropic (`data`) and Gemini (`models`)
    /// envelopes. Unknown fields are ignored, so a relay with extra metadata
    /// still works.
    nonisolated static func parseCustomModels(_ data: Data, identifier: String) throws -> [SourceModel] {
        guard let root = try? JSONSerialization.jsonObject(with: data) else {
            throw CustomProviderError.message(L("The endpoint returned an unreadable model list."))
        }
        var entries: [[String: Any]] = []
        if let array = root as? [[String: Any]] {
            entries = array
        } else if let object = root as? [String: Any] {
            if let array = object["data"] as? [[String: Any]] {
                entries = array
            } else if let array = object["models"] as? [[String: Any]] {
                entries = array
            }
        }
        var result: [SourceModel] = []
        var seen = Set<String>()
        for entry in entries {
            guard var id = (entry["id"] as? String) ?? (entry["name"] as? String) else { continue }
            if id.hasPrefix("models/") { id.removeFirst("models/".count) }
            id = id.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !id.isEmpty, seen.insert(id).inserted else { continue }
            var display = (entry["display_name"] as? String)
                ?? (entry["displayName"] as? String)
                ?? ((entry["name"] as? String) != id ? entry["name"] as? String : nil)
                ?? id
            if display.hasPrefix("models/") {
                display.removeFirst("models/".count)
            }
            display = display.trimmingCharacters(in: .whitespacesAndNewlines)
            if display.isEmpty { display = id }
            let context = ["context_length", "context_window", "max_context_length", "max_input_tokens", "inputTokenLimit"]
                .lazy
                .compactMap { key -> Int? in
                    if let number = entry[key] as? NSNumber { return number.intValue }
                    if let string = entry[key] as? String { return Int(string) }
                    return nil
                }
                .first
            result.append(SourceModel(
                id: id,
                display: display,
                contextLength: context,
                enabled: true,
                alias: customAlias(identifier: identifier, modelID: id)
            ))
        }
        return result
    }

    var selectedCount: Int { sources.reduce(0) { $0 + $1.selectedModels.count } }

    /// Price row for a model name from the Codex picker (display name, alias or
    /// upstream id). Feeds the session-cost estimate.
    ///
    /// Lowercased alias/id/display lookup, rebuilt whenever `sources` changes.
    /// Attribute order is preserved by keeping three maps and probing them in
    /// order: alias, then upstream id, then display name. Building it once
    /// turns the per-turn `priceRow` into three dictionary lookups.
    private struct PriceIndex {
        var aliases: [String: (kind: ModelSource.Kind, model: SourceModel)] = [:]
        var ids: [String: (kind: ModelSource.Kind, model: SourceModel)] = [:]
        var displays: [String: (kind: ModelSource.Kind, model: SourceModel)] = [:]
    }

    private var priceIndex: PriceIndex?

    private func makePriceIndex() -> PriceIndex {
        var index = PriceIndex()
        for source in sources where source.enabled {
            for model in source.models {
                let alias = model.alias.lowercased()
                if !alias.isEmpty, index.aliases[alias] == nil {
                    index.aliases[alias] = (source.kind, model)
                }
                let id = model.id.lowercased()
                if !id.isEmpty, index.ids[id] == nil {
                    index.ids[id] = (source.kind, model)
                }
                let display = model.display.lowercased()
                if !display.isEmpty, index.displays[display] == nil {
                    index.displays[display] = (source.kind, model)
                }
            }
        }
        return index
    }

    /// Attribution order matters: pool models come first (a slug like
    /// `gpt-6.1-sol` is also served by OpenCode — without this check its turns
    /// would be billed to the OpenCode session stats), then the exact gateway
    /// alias, then the upstream id, then the display name.
    func priceRow(for name: String) -> (kind: ModelSource.Kind, model: SourceModel)? {
        let lowered = name.trimmingCharacters(in: .whitespaces).lowercased()
        guard !lowered.isEmpty else { return nil }
        let poolMatches = CodexModelCatalog.basePickerModels().contains {
            $0.slug.lowercased() == lowered || $0.name.lowercased() == lowered
        }
        if poolMatches { return nil }
        let index = priceIndex ?? makePriceIndex()
        if priceIndex == nil { priceIndex = index }
        return index.aliases[lowered] ?? index.ids[lowered] ?? index.displays[lowered]
    }

    // MARK: - Mutation helpers

    func setSourceEnabled(_ id: String, enabled: Bool) {
        guard let index = sources.firstIndex(where: { $0.id == id }) else { return }
        sources[index].enabled = enabled
        save()
    }

    func setModel(_ sourceId: String, modelId: String, enabled: Bool) {
        guard let sIndex = sources.firstIndex(where: { $0.id == sourceId }),
              let mIndex = sources[sIndex].models.firstIndex(where: { $0.id == modelId }) else { return }
        sources[sIndex].models[mIndex].enabled = enabled
        save()
    }

    func setModelSupportsImages(_ sourceId: String, modelId: String, supportsImages: Bool?) {
        guard let sIndex = sources.firstIndex(where: { $0.id == sourceId }),
              let mIndex = sources[sIndex].models.firstIndex(where: { $0.id == modelId }) else { return }
        sources[sIndex].models[mIndex].supportsImages = supportsImages
        save()
    }

    func setModelProvider(_ sourceId: String, modelId: String, provider: String?) {
        guard let sIndex = sources.firstIndex(where: { $0.id == sourceId }),
              let mIndex = sources[sIndex].models.firstIndex(where: { $0.id == modelId }) else { return }
        sources[sIndex].models[mIndex].provider = provider
        save()
    }

    func setModelSortOrder(_ sourceId: String, modelId: String, sortOrder: String?) {
        guard let sIndex = sources.firstIndex(where: { $0.id == sourceId }),
              let mIndex = sources[sIndex].models.firstIndex(where: { $0.id == modelId }) else { return }
        sources[sIndex].models[mIndex].sortOrder = sortOrder
        save()
    }

    func setModelFallback(_ sourceId: String, modelId: String, fallback: Bool?) {
        guard let sIndex = sources.firstIndex(where: { $0.id == sourceId }),
              let mIndex = sources[sIndex].models.firstIndex(where: { $0.id == modelId }) else { return }
        sources[sIndex].models[mIndex].fallback = fallback
        save()
    }

    func setModelIsFloorModel(_ sourceId: String, modelId: String, isFloorModel: Bool?) {
        guard let sIndex = sources.firstIndex(where: { $0.id == sourceId }),
              let mIndex = sources[sIndex].models.firstIndex(where: { $0.id == modelId }) else { return }
        sources[sIndex].models[mIndex].isFloorModel = isFloorModel
        save()
    }

    func setModelIsNitroModel(_ sourceId: String, modelId: String, isNitroModel: Bool?) {
        guard let sIndex = sources.firstIndex(where: { $0.id == sourceId }),
              let mIndex = sources[sIndex].models.firstIndex(where: { $0.id == modelId }) else { return }
        sources[sIndex].models[mIndex].isNitroModel = isNitroModel
        save()
    }


    func setAllModels(_ sourceId: String, enabled: Bool, matching query: String = "", freeOnly: Bool = false) {
        guard let sIndex = sources.firstIndex(where: { $0.id == sourceId }) else { return }
        let query = query.trimmingCharacters(in: .whitespaces)
        for mIndex in sources[sIndex].models.indices {
            let model = sources[sIndex].models[mIndex]
            guard !freeOnly || model.isOpenRouterFree else { continue }
            if query.isEmpty || model.id.localizedCaseInsensitiveContains(query)
                || model.display.localizedCaseInsensitiveContains(query) {
                sources[sIndex].models[mIndex].enabled = enabled
            }
        }
        save()
    }

    private func replace(_ source: ModelSource) {
        if let index = sources.firstIndex(where: { $0.id == source.id }) {
            sources[index] = source
        } else {
            sources.append(source)
        }
    }

    // MARK: - Model lists

    /// OpenRouter publishes per-token prices in its public model list. Stores
    /// written before pricing existed have `nil` prices, so the estimate fills
    /// them in on demand (no key needed) and saves the store once. Attempts are
    /// throttled: a model that has no price upstream must not re-fetch forever.
    func hydrateOpenRouterPrices() async {
        guard let index = sources.firstIndex(where: { $0.kind == .openRouter }) else { return }
        mergeOpenRouterPricing(entries: [])
        guard sources[index].models.contains(where: { $0.promptPerToken == nil || $0.completionPerToken == nil }) else { return }
        guard Date().timeIntervalSince(lastPriceHydration) >= 1800 else { return }
        lastPriceHydration = Date()
        guard let entries = try? await fetchModels(url: Self.openRouterModelsURL, key: "", userAgent: "MelonTools/1.4") else { return }
        mergeOpenRouterPricing(entries: entries)
    }

    internal func mergeOpenRouterPricing(entries: [ModelList.Entry]) {
        guard let index = sources.firstIndex(where: { $0.kind == .openRouter }) else { return }
        var pricingById: [String: ModelList.Pricing] = [:]
        for entry in entries {
            if let pricing = entry.pricing { pricingById[entry.id] = pricing }
        }
        var changed = false
        for modelIndex in sources[index].models.indices {
            let id = sources[index].models[modelIndex].id
            if id.hasSuffix(":free"), sources[index].models[modelIndex].freeTier != true {
                sources[index].models[modelIndex].freeTier = true
                changed = true
            }
            guard let pricing = pricingById[id] else {
                let model = sources[index].models[modelIndex]
                if model.freeTier != true, model.promptPerToken == 0, model.completionPerToken == 0 {
                    sources[index].models[modelIndex].freeTier = true
                    changed = true
                }
                continue
            }
            if sources[index].models[modelIndex].promptPerToken == nil, let value = pricing.prompt?.value {
                sources[index].models[modelIndex].promptPerToken = value
                changed = true
            }
            if sources[index].models[modelIndex].completionPerToken == nil, let value = pricing.completion?.value {
                sources[index].models[modelIndex].completionPerToken = value
                changed = true
            }
            if sources[index].models[modelIndex].cacheReadPerToken == nil, let value = pricing.input_cache_read?.value {
                sources[index].models[modelIndex].cacheReadPerToken = value
                changed = true
            }
            let model = sources[index].models[modelIndex]
            if model.freeTier != true, model.promptPerToken == 0, model.completionPerToken == 0 {
                sources[index].models[modelIndex].freeTier = true
                changed = true
            }
        }
        if changed { save() }
    }

    /// Marks which OpenCode models the Go plan covers. Runs at launch (before
    /// the gateway writes its config); throttled so a failing call cannot spin.
    func refreshOpenCodeGoAccess() async {
        guard let index = sources.firstIndex(where: { $0.kind == .openCode }) else { return }
        let key = openCodeKey.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !key.isEmpty else { return }
        let needsFlags = sources[index].models.contains { $0.goTier == nil }
        guard needsFlags || Date().timeIntervalSince(lastGoAccessRefresh) >= 1800 else { return }
        lastGoAccessRefresh = Date()
        guard let entries = try? await fetchModels(url: Self.openCodeGoModelsURL, key: key, userAgent: "MelonTools/1.4") else { return }
        let goIds = Set(entries.map(\.id))
        var changed = false
        for modelIndex in sources[index].models.indices {
            let flag = goIds.contains(sources[index].models[modelIndex].id)
            if sources[index].models[modelIndex].goTier != flag {
                sources[index].models[modelIndex].goTier = flag
                changed = true
            }
        }
        if changed { save() }
    }

    /// Decoded model list shared by OpenRouter and the engine endpoints.
    /// Internal (not private) so the modality-mapping tests can decode the
    /// exact wire shape.
    struct ModelList: Decodable {
        /// Provider prices arrive as strings (`"0.000003"`) or numbers.
        struct FlexibleNumber: Decodable {
            let value: Double?
            init(from decoder: Decoder) throws {
                let container = try decoder.singleValueContainer()
                if let double = try? container.decode(Double.self) {
                    value = double
                } else if let string = try? container.decode(String.self) {
                    value = Double(string)
                } else {
                    value = nil
                }
            }
        }
        struct Pricing: Decodable {
            let prompt: FlexibleNumber?
            let completion: FlexibleNumber?
            let input_cache_read: FlexibleNumber?
            /// Vercel AI Gateway uses `input`/`output` and publishes USD per
            /// token (not per million).
            let input: FlexibleNumber?
            let output: FlexibleNumber?
        }
        /// DeepInfra publishes pricing and tags under `metadata`.
        struct MetadataPricing: Decodable {
            /// DeepInfra prices are USD per 1M tokens.
            let input_tokens: FlexibleNumber?
            let output_tokens: FlexibleNumber?
            let cache_read_tokens: FlexibleNumber?
        }
        struct Metadata: Decodable {
            let context_length: Int?
            let tags: [String]?
            let pricing: MetadataPricing?
        }
        /// OpenRouter publishes input modalities here; Vercel uses the same
        /// `input` key. Other providers may omit the block entirely.
        struct Architecture: Decodable {
            let input_modalities: [String]?
            let input: [String]?
        }
        struct Modalities: Decodable {
            let input: [String]?
        }
        struct Entry: Decodable {
            let id: String
            let name: String?
            let type: String?
            let context_length: Int?
            let context_window: Int?
            /// `/v1/models` (OpenAI shape) exposes the serving provider here.
            /// OpenRouter/OpenCode omit it, so it stays optional.
            let owned_by: String?
            let pricing: Pricing?
            let architecture: Architecture?
            let metadata: Metadata?
            let modalities: Modalities?
            /// CommandCode publishes the protocols a model is served on
            /// (`/chat/completions`, `/messages`, `/responses`); an empty or
            /// absent list means OpenAI-compatible.
            let supported_endpoints: [String]?
        }
        let data: [Entry]
    }

    private func fetchModels(url: String, key: String, userAgent: String?) async throws -> [ModelList.Entry] {
        var request = URLRequest(url: URL(string: url)!)
        if !key.isEmpty {
            request.setValue("Bearer \(key)", forHTTPHeaderField: "Authorization")
        }
        if let userAgent { request.setValue(userAgent, forHTTPHeaderField: "User-Agent") }
        request.timeoutInterval = 30
        let (data, response) = try await NetworkProxy.session().data(for: request)
        guard let http = response as? HTTPURLResponse, http.statusCode == 200 else {
            throw URLError(.userAuthenticationRequired)
        }
        return try JSONDecoder().decode(ModelList.self, from: data).data
    }

    /// Maps provider `architecture.input_modalities` to the picker flag.
    /// Absent metadata means unknown (`nil`), not "text only".
    nonisolated static func supportsImages(inputModalities: [String]?) -> Bool? {
        guard let inputModalities else { return nil }
        return inputModalities.contains("image")
    }

    /// DeepInfra advertises modalities through free-form tags; an absent tag
    /// list means unknown rather than text-only.
    nonisolated static func supportsImages(tags: [String]?) -> Bool? {
        guard let tags else { return nil }
        let lowered = tags.map { $0.lowercased() }
        return lowered.contains("vision") || lowered.contains("vlm")
    }

    /// Display name for a namespaced model id (`deepseek-ai/DeepSeek-V4`).
    /// Provider-supplied names win; otherwise the final path component is
    /// prettified.
    nonisolated static func displayName(id: String, fallback: String?) -> String {
        if let fallback = fallback?.trimmingCharacters(in: .whitespacesAndNewlines), !fallback.isEmpty {
            return fallback
        }
        let tail = id.split(separator: "/").last.map(String.init) ?? id
        return prettyName(tail)
    }

    nonisolated static func contextLength(_ entry: ModelList.Entry) -> Int? {
        entry.metadata?.context_length ?? entry.context_window ?? entry.context_length
    }

    nonisolated static func perMillionToToken(_ value: Double?) -> Double? {
        value.map { $0 / 1_000_000 }
    }

    /// Verifies a key without loading models. The model lists are public, so a
    /// successful list request alone cannot prove the key is valid.
    private func validateKey(url: String, key: String, userAgent: String) async throws {
        var request = URLRequest(url: URL(string: url)!)
        request.setValue("Bearer \(key)", forHTTPHeaderField: "Authorization")
        request.setValue(userAgent, forHTTPHeaderField: "User-Agent")
        request.timeoutInterval = 30
        let (_, response) = try await NetworkProxy.session().data(for: request)
        guard let http = response as? HTTPURLResponse,
              (200...299).contains(http.statusCode) else {
            throw URLError(.userAuthenticationRequired)
        }
    }

    // MARK: - OpenRouter (API key)

    /// Every OpenRouter model is aliased with this prefix, so the gateway
    /// payload rules (`openrouter/*`) and the picker grouping can tell the
    /// provider apart from the account pool and from OpenCode.
    static let openRouterAliasPrefix = "openrouter/"

    nonisolated static func openRouterAlias(_ id: String) -> String {
        id.hasPrefix(openRouterAliasPrefix) ? id : openRouterAliasPrefix + id
    }

    func loadOpenRouterModels() async {
        let key = openRouterKey.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !key.isEmpty else {
            note = L("Enter an OpenRouter key first.")
            return
        }
        guard !isBusy else { return }
        isBusy = true
        defer { isBusy = false }
        do {
            let entries = try await fetchModels(url: Self.openRouterModelsURL, key: key, userAgent: nil)
            mergeOpenRouter(entries: entries, key: key)
            note = String(format: L("OpenRouter: %d models"), entries.count)
        } catch {
            note = L("OpenRouter did not accept the key.")
        }
    }

    internal func mergeOpenRouter(entries: [ModelList.Entry], key: String) {
        let existing = openRouterSource
        var enabledById: [String: Bool] = [:]
        var imagesById: [String: Bool] = [:]
        var settingsById: [String: SourceModel] = [:]

        for model in existing?.models ?? [] {
            enabledById[model.id] = model.enabled
            if let images = model.supportsImages { imagesById[model.id] = images }
            settingsById[model.id] = model
        }

        let models = entries
            .map { entry in
                let existingModel = settingsById[entry.id]
                return SourceModel(
                    id: entry.id,
                    display: entry.name ?? entry.id,
                    contextLength: entry.context_length,
                    enabled: enabledById[entry.id] ?? false,
                    alias: Self.openRouterAlias(entry.id),
                    freeTier: (entry.id.hasSuffix(":free") || (entry.pricing?.prompt?.value == 0 && entry.pricing?.completion?.value == 0) ? true : nil),
                    promptPerToken: entry.pricing?.prompt?.value,
                    completionPerToken: entry.pricing?.completion?.value,
                    cacheReadPerToken: entry.pricing?.input_cache_read?.value,
                    supportsImages: imagesById[entry.id]
                        ?? Self.supportsImages(inputModalities: entry.architecture?.input_modalities),
                    provider: existingModel?.provider,
                    sortOrder: existingModel?.sortOrder,
                    fallback: existingModel?.fallback,
                    isFloorModel: existingModel?.isFloorModel,
                    isNitroModel: existingModel?.isNitroModel
                )
            }
            .sorted { $0.id.lowercased() < $1.id.lowercased() }
        replace(ModelSource(
            id: "openrouter",
            kind: .openRouter,
            title: "OpenRouter",
            baseURL: Self.openRouterBaseURL,
            apiKey: key,
            enabled: existing?.enabled ?? true,
            models: models
        ))
        openRouterKey = key
        save()
    }

    // MARK: - OpenCode (API key)

    func loadOpenCodeModels() async {
        let key = openCodeKey.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !key.isEmpty else {
            note = L("Enter an OpenCode key first.")
            return
        }
        guard !isBusy else { return }
        isBusy = true
        defer { isBusy = false }
        do {
            let entries = try await fetchModels(url: Self.openCodeModelsURL, key: key, userAgent: "MelonTools/1.4")
            // Go-eligible models must ride the /go endpoints; the generic
            // surface rejects them with “Insufficient account funds”.
            let goEntries = try? await fetchModels(url: Self.openCodeGoModelsURL, key: key, userAgent: "MelonTools/1.4")
            var goIds: Set<String>?
            if let goEntries {
                goIds = Set(goEntries.map(\.id))
            }
            mergeOpenCode(entries: entries, key: key, goIds: goIds)
            note = String(format: L("OpenCode: %d models"), entries.count)
        } catch {
            note = L("OpenCode did not accept the key.")
        }
    }

    private func mergeOpenCode(entries: [ModelList.Entry], key: String, goIds: Set<String>?) {
        let existing = openCodeSource
        var enabledById: [String: Bool] = [:]
        var goById: [String: Bool] = [:]
        var imagesById: [String: Bool] = [:]
        for model in existing?.models ?? [] {
            enabledById[model.id] = model.enabled
            if let go = model.goTier { goById[model.id] = go }
            if let images = model.supportsImages { imagesById[model.id] = images }
        }
        let models = entries
            .map { entry in
                SourceModel(
                    id: entry.id,
                    display: entry.name ?? Self.prettyName(entry.id),
                    contextLength: entry.context_length,
                    enabled: enabledById[entry.id] ?? false,
                    alias: "opencode/\(entry.id)",
                    freeTier: Self.isFreeTier(entry.id),
                    goTier: goIds.map { $0.contains(entry.id) } ?? goById[entry.id],
                    supportsImages: imagesById[entry.id]
                        ?? Self.supportsImages(inputModalities: entry.architecture?.input_modalities)
                )
            }
            .sorted { $0.id.lowercased() < $1.id.lowercased() }
        replace(ModelSource(
            id: "opencode",
            kind: .openCode,
            title: "OpenCode",
            baseURL: Self.openCodeBaseURL,
            apiKey: key,
            enabled: existing?.enabled ?? true,
            models: models
        ))
        openCodeKey = key
        save()
    }

    // MARK: - CommandCode (API key)

    nonisolated static func commandCodeAlias(_ id: String) -> String {
        id.hasPrefix(commandCodeAliasPrefix) ? id : commandCodeAliasPrefix + id
    }

    /// CommandCode serves the Claude ids only through the Anthropic
    /// `/messages` endpoint; every other model accepts `/chat/completions`.
    /// An empty endpoint list means OpenAI-compatible.
    nonisolated static func commandCodeIsAnthropicOnly(_ entry: ModelList.Entry) -> Bool {
        guard let endpoints = entry.supported_endpoints, !endpoints.isEmpty else { return false }
        let normalized = endpoints.map { $0.lowercased() }
        return normalized.contains("/messages") && !normalized.contains("/chat/completions")
    }

    func loadCommandCodeModels() async {
        let key = commandCodeKey.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !key.isEmpty else {
            note = L("Enter a CommandCode key first.")
            return
        }
        guard !isBusy else { return }
        isBusy = true
        defer { isBusy = false }
        do {
            // `/models` is public, so the key is not validated here: a wrong
            // key surfaces as a 401 on the first routed request.
            let entries = try await fetchModels(
                url: Self.commandCodeModelsURL,
                key: key,
                userAgent: Self.appUserAgent
            )
            guard !entries.isEmpty else {
                note = L("CommandCode returned no models.")
                return
            }
            mergeCommandCode(entries: entries, key: key)
            note = String(format: L("CommandCode: %d models"), entries.count)
        } catch {
            note = L("CommandCode did not accept the key.")
        }
    }

    private func mergeCommandCode(entries: [ModelList.Entry], key: String) {
        let existing = commandCodeSource
        var enabledById: [String: Bool] = [:]
        var imagesById: [String: Bool] = [:]
        for model in existing?.models ?? [] {
            enabledById[model.id] = model.enabled
            if let images = model.supportsImages { imagesById[model.id] = images }
        }
        let models = entries
            .map { entry in
                SourceModel(
                    id: entry.id,
                    display: Self.displayName(id: entry.id, fallback: entry.name),
                    contextLength: entry.context_length,
                    enabled: enabledById[entry.id] ?? false,
                    alias: Self.commandCodeAlias(entry.id),
                    anthropicOnly: Self.commandCodeIsAnthropicOnly(entry),
                    supportsImages: imagesById[entry.id]
                        ?? Self.supportsImages(inputModalities: entry.modalities?.input)
                )
            }
            .sorted { $0.id.lowercased() < $1.id.lowercased() }
        replace(ModelSource(
            id: "commandcode",
            kind: .commandCode,
            title: "CommandCode",
            baseURL: Self.commandCodeBaseURL,
            apiKey: key,
            enabled: existing?.enabled ?? true,
            models: models
        ))
        commandCodeKey = key
        save()
    }

    // MARK: - DeepInfra (API key)

    static let deepInfraAliasPrefix = "deepinfra/"

    nonisolated static func deepInfraAlias(_ id: String) -> String {
        id.hasPrefix(deepInfraAliasPrefix) ? id : deepInfraAliasPrefix + id
    }

    func loadDeepInfraModels() async {
        let key = deepInfraKey.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !key.isEmpty else {
            note = L("Enter a DeepInfra key first.")
            return
        }
        guard !isBusy else { return }
        isBusy = true
        defer { isBusy = false }
        do {
            try await validateKey(url: Self.deepInfraMeURL, key: key, userAgent: Self.appUserAgent)
            let entries = try await fetchModels(
                url: Self.deepInfraModelsURL,
                key: key,
                userAgent: Self.appUserAgent
            )
            let chatEntries = entries.filter { entry in
                entry.metadata?.tags?.contains { $0.caseInsensitiveCompare("chat") == .orderedSame } == true
            }
            guard !chatEntries.isEmpty else {
                note = L("DeepInfra returned no chat models.")
                return
            }
            mergeDeepInfra(entries: chatEntries, key: key)
            note = String(format: L("DeepInfra: %d models"), chatEntries.count)
        } catch {
            note = L("DeepInfra did not accept the key.")
        }
    }

    private func mergeDeepInfra(entries: [ModelList.Entry], key: String) {
        let existing = deepInfraSource
        var enabledById: [String: Bool] = [:]
        var imagesById: [String: Bool] = [:]
        for model in existing?.models ?? [] {
            enabledById[model.id] = model.enabled
            if let images = model.supportsImages { imagesById[model.id] = images }
        }
        let models = entries
            .map { entry -> SourceModel in
                let metadata = entry.metadata
                let pricing = metadata?.pricing
                return SourceModel(
                    id: entry.id,
                    display: Self.displayName(id: entry.id, fallback: entry.name),
                    contextLength: Self.contextLength(entry),
                    enabled: enabledById[entry.id] ?? false,
                    alias: Self.deepInfraAlias(entry.id),
                    freeTier: nil,
                    promptPerToken: Self.perMillionToToken(pricing?.input_tokens?.value),
                    completionPerToken: Self.perMillionToToken(pricing?.output_tokens?.value),
                    cacheReadPerToken: Self.perMillionToToken(pricing?.cache_read_tokens?.value),
                    supportsImages: imagesById[entry.id]
                        ?? Self.supportsImages(tags: metadata?.tags)
                )
            }
            .sorted { $0.id.lowercased() < $1.id.lowercased() }
        replace(ModelSource(
            id: "deepinfra",
            kind: .deepInfra,
            title: "DeepInfra",
            baseURL: Self.deepInfraBaseURL,
            apiKey: key,
            enabled: existing?.enabled ?? true,
            models: models
        ))
        deepInfraKey = key
        save()
    }

    // MARK: - NVIDIA API

    func loadNvidiaModels() async {
        let key = nvidiaKey.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !key.isEmpty else {
            note = L("Enter an NVIDIA API key first.")
            return
        }
        guard !isBusy else { return }
        isBusy = true
        defer { isBusy = false }
        do {
            let entries = try await fetchModels(url: Self.nvidiaModelsURL, key: "", userAgent: Self.appUserAgent)
            guard !entries.isEmpty else {
                note = L("NVIDIA returned no models.")
                return
            }
            let existing = nvidiaSource
            let previous = Dictionary(uniqueKeysWithValues: (existing?.models ?? []).map { ($0.id, $0) })
            let models = entries.map { entry in
                SourceModel(
                    id: entry.id,
                    display: Self.displayName(id: entry.id, fallback: entry.name),
                    contextLength: Self.contextLength(entry),
                    enabled: previous[entry.id]?.enabled ?? false,
                    alias: "nvidia/" + entry.id,
                    freeTier: nil,
                    supportsImages: previous[entry.id]?.supportsImages
                )
            }.sorted { $0.id.localizedCaseInsensitiveCompare($1.id) == .orderedAscending }
            replace(ModelSource(id: "nvidia", kind: .nvidia, title: "NVIDIA", baseURL: Self.nvidiaBaseURL,
                                apiKey: key, enabled: existing?.enabled ?? true, models: models))
            nvidiaKey = key
            save()
            note = String(format: L("NVIDIA: %d models"), models.count)
        } catch {
            note = L("Could not load NVIDIA models.")
        }
    }

    // MARK: - Vercel AI Gateway (API key)

    static let vercelAliasPrefix = "vercel/"

    nonisolated static func vercelAlias(_ id: String) -> String {
        id.hasPrefix(vercelAliasPrefix) ? id : vercelAliasPrefix + id
    }

    func loadVercelModels() async {
        let key = vercelKey.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !key.isEmpty else {
            note = L("Enter a Vercel AI Gateway key first.")
            return
        }
        guard !isBusy else { return }
        isBusy = true
        defer { isBusy = false }
        do {
            try await validateKey(url: Self.vercelCreditsURL, key: key, userAgent: Self.appUserAgent)
            let entries = try await fetchModels(
                url: Self.vercelModelsURL,
                key: key,
                userAgent: Self.appUserAgent
            )
            let languageEntries = entries.filter {
                $0.type?.caseInsensitiveCompare("language") == .orderedSame
            }
            guard !languageEntries.isEmpty else {
                note = L("Vercel returned no language models.")
                return
            }
            mergeVercel(entries: languageEntries, key: key)
            note = String(format: L("Vercel: %d models"), languageEntries.count)
        } catch {
            note = L("Vercel did not accept the key.")
        }
    }

    private func mergeVercel(entries: [ModelList.Entry], key: String) {
        let existing = vercelSource
        var enabledById: [String: Bool] = [:]
        var imagesById: [String: Bool] = [:]
        for model in existing?.models ?? [] {
            enabledById[model.id] = model.enabled
            if let images = model.supportsImages { imagesById[model.id] = images }
        }
        let models = entries
            .map { entry in
                SourceModel(
                    id: entry.id,
                    display: Self.displayName(id: entry.id, fallback: entry.name),
                    contextLength: Self.contextLength(entry),
                    enabled: enabledById[entry.id] ?? false,
                    alias: Self.vercelAlias(entry.id),
                    freeTier: nil,
                    promptPerToken: entry.pricing?.input?.value,
                    completionPerToken: entry.pricing?.output?.value,
                    cacheReadPerToken: entry.pricing?.input_cache_read?.value,
                    supportsImages: imagesById[entry.id]
                        ?? Self.supportsImages(
                            inputModalities: entry.modalities?.input ?? entry.architecture?.input
                        )
                )
            }
            .sorted { $0.id.lowercased() < $1.id.lowercased() }
        replace(ModelSource(
            id: "vercel",
            kind: .vercel,
            title: "Vercel",
            baseURL: Self.vercelBaseURL,
            apiKey: key,
            enabled: existing?.enabled ?? true,
            models: models
        ))
        vercelKey = key
        save()
    }

    // MARK: - Z.ai (GLM Coding Plan, API key)

    nonisolated static func zaiAlias(_ id: String) -> String {
        id.hasPrefix(zaiAliasPrefix) ? id : zaiAliasPrefix + id
    }

    /// Current Coding Plan models, used when the provider's `/models`
    /// endpoint is missing or returns an unexpected shape. Z.ai documents
    /// GLM-5.3 and GLM-5.3-Flash for the current plan; older ids are routed
    /// to these two server-side.
    nonisolated static let zaiFallbackModels: [ZaiModel] = [
        ZaiModel(id: "glm-5.3", display: "GLM-5.3", contextLength: 1_000_000, supportsImages: false),
        ZaiModel(id: "glm-5.3-flash", display: "GLM-5.3 Flash", contextLength: 1_000_000, supportsImages: true),
    ]

    nonisolated static func zaiSupportsImages(_ id: String) -> Bool? {
        let lower = id.lowercased()
        if lower == "glm-5.3-flash" || lower.hasPrefix("glm-5.3-flash-") { return true }
        if lower.contains("vision") || lower.hasSuffix("v") || lower.contains("-v") {
            return true
        }
        if lower.hasPrefix("glm-5.3") { return false }
        return nil
    }

    /// Parse the OpenAI-compatible `/models` response, tolerating both the
    /// standard `data` array and a `models` wrapper.
    nonisolated static func parseZaiModels(_ data: Data) -> [ZaiModel] {
        guard let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return []
        }
        let rows = (root["data"] as? [[String: Any]])
            ?? (root["models"] as? [[String: Any]])
            ?? []
        return rows.compactMap { row -> ZaiModel? in
            guard let id = (row["id"] as? String) ?? (row["slug"] as? String),
                  !id.isEmpty else { return nil }
            let name = (row["name"] as? String)
                ?? (row["display_name"] as? String)
                ?? (row["displayName"] as? String)
            let context = (row["context_length"] as? Int)
                ?? (row["context_window"] as? Int)
                ?? ((row["metadata"] as? [String: Any])?["context_length"] as? Int)
            let modalities = ((row["architecture"] as? [String: Any])?["input_modalities"] as? [String])
                ?? ((row["modalities"] as? [String: Any])?["input"] as? [String])
                ?? (row["input_modalities"] as? [String])
                ?? (row["input"] as? [String])
            let images = modalities.map { values in
                values.contains { $0.caseInsensitiveCompare("image") == .orderedSame }
            }
            return ZaiModel(
                id: id,
                display: displayName(id: id, fallback: name),
                contextLength: context,
                supportsImages: images ?? zaiSupportsImages(id)
            )
        }
        .sorted { $0.id.lowercased() < $1.id.lowercased() }
    }

    func loadZaiModels() async {
        let key = zaiKey.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !key.isEmpty else {
            note = L("Enter a Z.ai key first.")
            return
        }
        guard !isBusy else { return }
        isBusy = true
        defer { isBusy = false }
        do {
            let result = try await fetchZaiModels(key: key)
            mergeZai(models: result.models, key: key)
            note = result.usedFallback
                ? L("Z.ai: built-in GLM catalog (the model list was unavailable).")
                : String(format: L("Z.ai: %d models"), result.models.count)
        } catch {
            note = L("Z.ai did not accept the key.")
        }
    }

    private func fetchZaiModels(key: String) async throws -> (models: [ZaiModel], usedFallback: Bool) {
        var request = URLRequest(url: URL(string: Self.zaiModelsURL)!)
        request.setValue("Bearer \(key)", forHTTPHeaderField: "Authorization")
        request.setValue(Self.appUserAgent, forHTTPHeaderField: "User-Agent")
        request.timeoutInterval = 30
        let (data, response) = try await NetworkProxy.session().data(for: request)
        guard let http = response as? HTTPURLResponse else {
            throw URLError(.badServerResponse)
        }
        if http.statusCode == 401 || http.statusCode == 403 {
            throw URLError(.userAuthenticationRequired)
        }
        if http.statusCode == 200 {
            let parsed = Self.parseZaiModels(data)
            if !parsed.isEmpty {
                return (parsed, false)
            }
        }
        // A missing or differently shaped catalogue must not block the
        // provider: the current Coding Plan model set is small and stable.
        return (Self.zaiFallbackModels, true)
    }

    private func mergeZai(models: [ZaiModel], key: String) {
        let existing = zaiSource
        var enabledById: [String: Bool] = [:]
        var imagesById: [String: Bool] = [:]
        for model in existing?.models ?? [] {
            enabledById[model.id] = model.enabled
            if let images = model.supportsImages { imagesById[model.id] = images }
        }
        let sourceModels = models
            .map { model in
                SourceModel(
                    id: model.id,
                    display: model.display,
                    contextLength: model.contextLength,
                    enabled: enabledById[model.id] ?? false,
                    alias: Self.zaiAlias(model.id),
                    supportsImages: imagesById[model.id] ?? model.supportsImages
                )
            }
            .sorted { $0.id.lowercased() < $1.id.lowercased() }
        replace(ModelSource(
            id: "zai",
            kind: .zai,
            title: "Z.ai",
            baseURL: Self.zaiBaseURL,
            apiKey: key,
            enabled: existing?.enabled ?? true,
            models: sourceModels
        ))
        zaiKey = key
        save()
    }

    // MARK: - Claude (engine account or API-key fallback)

    /// Anthropic endpoint used by the API-key fallback entry.
    static let claudeBaseURL = "https://api.anthropic.com"

    /// Loads the Claude model list from the running engine
    /// (`GET /v1/models`), filtered to raw `claude-*` ids — OAuth accounts and
    /// API-key fallback models come from the same catalogue. The ids are
    /// slash-less, so they are used as-is for both name and alias.
    func loadClaudeModels() async {
        guard !isBusy else { return }
        let gateway = CodexGatewayService.shared
        guard gateway.isRunning else {
            note = L("Start the service to load the Claude model list.")
            return
        }
        isBusy = true
        defer { isBusy = false }
        do {
            let entries = try await fetchModels(
                url: gateway.baseURL + "/v1/models",
                key: gateway.apiKey,
                userAgent: "MelonTools/1.4"
            )
            // Antigravity serves some of the same `claude-*` ids through its
            // Google account. Ownership decides the provider: an
            // `owned_by: "antigravity"` entry must not be claimed by the
            // Anthropic-key/OAuth source. When the engine omits ownership,
            // subtract the Antigravity registry ids instead.
            let claudeEntries = entries.filter {
                Self.isClaudeModel(id: $0.id, owner: $0.owned_by)
            }
            guard !claudeEntries.isEmpty else {
                note = L("No Claude models — connect an account first.")
                return
            }
            mergeClaude(entries: claudeEntries)
            note = String(format: L("Claude: %d models"), claudeEntries.count)
        } catch {
            note = L("The service did not answer the model list.")
        }
    }

    private func mergeClaude(entries: [ModelList.Entry]) {
        let existing = claudeSource
        var enabledById: [String: Bool] = [:]
        var imagesById: [String: Bool] = [:]
        for model in existing?.models ?? [] {
            enabledById[model.id] = model.enabled
            if let images = model.supportsImages { imagesById[model.id] = images }
        }
        let models = entries
            .map { entry in
                SourceModel(
                    id: entry.id,
                    display: entry.name ?? Self.prettyName(entry.id),
                    contextLength: entry.context_length,
                    enabled: enabledById[entry.id] ?? false,
                    alias: entry.id,
                    supportsImages: imagesById[entry.id] ?? Self.claudeSupportsImages(entry.id)
                )
            }
            .sorted { $0.id.lowercased() < $1.id.lowercased() }
        replace(ModelSource(
            id: "claude",
            kind: .claude,
            title: "Claude",
            baseURL: Self.claudeBaseURL,
            apiKey: claudeKey.trimmingCharacters(in: .whitespacesAndNewlines),
            enabled: existing?.enabled ?? true,
            models: models
        ))
        save()
    }

    // MARK: - Antigravity (engine account, OAuth only)

    /// `/v1/models` carries the serving provider as `owned_by`. Antigravity
    /// entries say `"antigravity"`; Claude entries say `"anthropic"`. Only
    /// fall back to the registry id allowlist when ownership is absent.
    nonisolated static func isAntigravityModel(id: String, owner: String?) -> Bool {
        if let owner, !owner.isEmpty {
            return owner.caseInsensitiveCompare("antigravity") == .orderedSame
        }
        return AntigravityModelRegistry.ids.contains(id)
    }

    /// Antigravity vision defaults: Gemini and Claude accept images;
    /// `gpt-oss-120b-medium` does not; anything else stays unknown.
    nonisolated static func antigravitySupportsImages(_ id: String) -> Bool? {
        if id == "gpt-oss-120b-medium" { return false }
        if id.hasPrefix("gemini-") || id.hasPrefix("claude-") { return true }
        return nil
    }

    /// The Claude source claims raw `claude-*` ids, but not the ones the
    /// engine serves through Antigravity.
    nonisolated static func isClaudeModel(id: String, owner: String?) -> Bool {
        guard id.hasPrefix("claude-") else { return false }
        return !isAntigravityModel(id: id, owner: owner)
    }

    /// Every model the Claude source lists is a `claude-*` vision model.
    nonisolated static func claudeSupportsImages(_ id: String) -> Bool? {
        id.hasPrefix("claude-") ? true : nil
    }

    /// Loads the Antigravity model list from the running engine
    /// (`GET /v1/models`), filtered by ownership rather than id prefixes —
    /// Antigravity serves `claude-*` and `gemini-*` ids that overlap other
    /// providers. The OAuth auth file is enough; no key is involved.
    func loadAntigravityModels() async {
        guard !isBusy else { return }
        let gateway = CodexGatewayService.shared
        guard gateway.isRunning else {
            note = L("Start the service to load the Antigravity model list.")
            return
        }
        isBusy = true
        defer { isBusy = false }
        do {
            let entries = try await fetchModels(
                url: gateway.baseURL + "/v1/models",
                key: gateway.apiKey,
                userAgent: "MelonTools/1.4"
            )
            let owned = entries.filter {
                Self.isAntigravityModel(id: $0.id, owner: $0.owned_by)
            }
            guard !owned.isEmpty else {
                note = L("No Antigravity models — connect an account first.")
                return
            }
            mergeAntigravity(entries: owned)
            note = String(format: L("Antigravity: %d models"), owned.count)
        } catch {
            note = L("The service did not answer the model list.")
        }
    }

    private func mergeAntigravity(entries: [ModelList.Entry]) {
        let existing = antigravitySource
        var enabledById: [String: Bool] = [:]
        var imagesById: [String: Bool] = [:]
        for model in existing?.models ?? [] {
            enabledById[model.id] = model.enabled
            if let images = model.supportsImages { imagesById[model.id] = images }
        }
        let models = entries
            .map { entry in
                SourceModel(
                    id: entry.id,
                    display: entry.name ?? Self.prettyName(entry.id),
                    contextLength: entry.context_length,
                    enabled: enabledById[entry.id] ?? false,
                    alias: entry.id,
                    supportsImages: imagesById[entry.id] ?? Self.antigravitySupportsImages(entry.id)
                )
            }
            .sorted { $0.id.lowercased() < $1.id.lowercased() }
        replace(ModelSource(
            id: "antigravity",
            kind: .antigravity,
            title: "Antigravity",
            baseURL: "",
            apiKey: "",
            enabled: existing?.enabled ?? true,
            models: models
        ))
        save()
    }

    /// Turns a raw OpenCode model id into a readable name
    /// (`claude-opus-5-5` → `Claude Opus 5.5`).
    nonisolated static func prettyName(_ id: String) -> String {
        let dotted = id.replacingOccurrences(
            of: "(?<=[0-9])-([0-9]+)(?=$|-)",
            with: ".$1",
            options: .regularExpression
        )
        let brands: [(String, String)] = [
            ("glm", "GLM"), ("gpt", "GPT"), ("ll", "LL"), ("vl", "VL"), ("mimo", "MiMo"),
            ("kimi", "Kimi"), ("qwen", "Qwen"), ("minimax", "MiniMax"), ("deepseek", "DeepSeek"),
            ("claude", "Claude"), ("gemini", "Gemini"), ("grok", "Grok"), ("muse", "Muse"),
            ("mistral", "Mistral"), ("nemotron", "Nemotron"), ("longcat", "LongCat"),
            ("space", "Space"), ("bunny", "Bunny"), ("beam", "Beam"), ("exo", "Exo"),
            ("big", "Big"), ("pickle", "Pickle"), ("jev", "Jev"),
        ]
        let tokens = dotted.split(separator: "-").map { token -> String in
            let lower = token.lowercased()
            for (prefix, brand) in brands where lower.hasPrefix(prefix) {
                return brand + token.dropFirst(prefix.count)
            }
            return token.prefix(1).uppercased() + token.dropFirst()
        }
        return tokens.joined(separator: " ")
    }

    /// Free-tier models answer with `FreeTierError` outside the OpenCode app.
    nonisolated static func isFreeTier(_ id: String) -> Bool {
        id.hasSuffix("-free") || id == "big-pickle" || id == "test"
    }

    // MARK: - Gateway YAML

    /// Headers for the OpenCode endpoints: the Go surface rejects requests
    /// without `x-opencode-session`, and the docs ask clients to identify
    /// themselves with their own user agent instead of a generic one.
    static let openCodeHeaders = ["x-opencode-session": "melon-tools", "user-agent": "MelonTools/1.4"]

    /// Baseline headers for every OpenAI-compatible provider that does not set
    /// its own. Several upstreams sit behind Cloudflare and score the request
    /// by its user-agent signature: the engine's default `Go-http-client` and
    /// Python's `Python-urllib` both land on `error code: 1010`, while a
    /// product-like agent string passes. Sending one costs nothing and stops
    /// an otherwise healthy provider from failing every request.
    static let defaultProviderHeaders = [
        "User-Agent": "MelonTools/1.4 (macOS)",
        "Accept": "application/json",
    ]

    /// Builds the gateway `api-keys` block from the current sources.
    ///
    /// OpenRouter/OpenCode ride `openai-compatibility`; the Claude API-key
    /// fallback rides `claude` — inside the SAME top-level `api-keys:` root
    /// (a second root would break the config). A Claude OAuth source carries
    /// no key and emits nothing: the engine serves it from its own account.
    /// Antigravity is OAuth-only and likewise emits nothing.
    nonisolated static func gatewayYAML(
        sources: [ModelSource],
        groupAliases: [String: [SourceModel]] = [:]
    ) -> String {
        var compatBlocks: [String] = []
        var codexBlocks: [String] = []
        var claudeBlocks: [String] = []
        var geminiBlocks: [String] = []
        for source in sources where source.enabled {
            // A routing group adds the same alias to every member provider, so
            // one model name is served by several upstreams and the engine can
            // fail over between them.
            var selected = source.selectedModels
            for aliasModel in groupAliases[source.id] ?? [] {
                // Preserve different upstream models sharing an alias, but do
                // not emit the same model/alias pair more than once.
                if !selected.contains(where: { $0.id == aliasModel.id && $0.alias == aliasModel.alias }) {
                    selected.append(aliasModel)
                }
            }
            guard !selected.isEmpty else { continue }
            if source.kind == .antigravity {
                // OAuth-only: the engine serves the models from its Google
                // account, so there is nothing to put into `api-keys`.
                continue
            }
            if source.kind == .localAI {
                // Local AI is routed to the local llama-server instance
                let keys = [source.apiKey.isEmpty ? "melon-local" : source.apiKey]
                // The local engine must bypass the egress proxy: a SOCKS5
                // proxy refuses 127.0.0.1, so every local call would fail with
                // a transport error before reaching llama-server.
                compatBlocks.append(block(name: "melon-local-ai",
                                          baseURL: source.baseURL,
                                          keys: keys,
                                          models: selected,
                                          headers: nil,
                                          proxyURL: "direct",
                                          openRouterVariants: false))
                continue
            }
            if source.kind == .claude {
                // Only the explicit API-key fallback needs a config block.
                let keys = source.keyPool
                guard !keys.isEmpty else { continue }
                claudeBlocks.append(claudeBlock(source: source, keys: keys, models: selected))
                continue
            }
            if source.kind == .custom {
                let keys = source.keyPool
                guard !keys.isEmpty else { continue }
                let protocolType = source.effectiveProtocol
                let baseURL = Self.gatewayBaseURL(baseURL: source.baseURL, apiProtocol: protocolType)
                switch protocolType {
                case .openAIChat:
                    compatBlocks.append(block(name: source.id,
                                              baseURL: baseURL,
                                              keys: keys,
                                              models: selected,
                                              headers: source.headers ?? Self.defaultProviderHeaders,
                                              priority: source.priority,
                                              openRouterVariants: false))
                case .openAIResponses:
                    codexBlocks.append(block(name: source.id,
                                             baseURL: baseURL,
                                             keys: keys,
                                             models: selected,
                                             headers: source.headers ?? Self.defaultProviderHeaders,
                                             priority: source.priority,
                                             openRouterVariants: false))
                case .anthropic:
                    claudeBlocks.append(claudeBlock(source: source,
                                                    keys: keys,
                                                    models: selected,
                                                    baseURL: baseURL))
                case .gemini:
                    geminiBlocks.append(block(name: source.id,
                                              baseURL: baseURL,
                                              keys: keys,
                                              models: selected,
                                              headers: source.headers ?? Self.defaultProviderHeaders,
                                              priority: source.priority,
                                              openRouterVariants: false))
                }
                continue
            }
            if source.kind == .commandCode {
                let keys = source.keyPool
                guard !keys.isEmpty else { continue }
                // Claude ids are served only through the Anthropic `/messages`
                // endpoint, so they need the `claude` upstream; every other
                // model speaks `/chat/completions`.
                let anthropicModels = selected.filter { $0.anthropicOnly == true }
                let openAIModels = selected.filter { $0.anthropicOnly != true }
                if !openAIModels.isEmpty {
                    compatBlocks.append(block(name: source.id,
                                              baseURL: source.baseURL,
                                              keys: keys,
                                              models: openAIModels,
                                              headers: source.headers ?? Self.defaultProviderHeaders,
                                              priority: source.priority,
                                              openRouterVariants: false))
                }
                if !anthropicModels.isEmpty {
                    claudeBlocks.append(claudeBlock(name: "\(source.id)-anthropic",
                                                    source: source,
                                                    keys: keys,
                                                    models: anthropicModels))
                }
                continue
            }
            let keys = source.keyPool
            guard !keys.isEmpty else { continue }
            if source.kind == .openCode {
                // Go models ride the Go endpoints (billed against the Go plan);
                // the generic surface would charge console credits instead.
                let goModels = selected.filter { $0.goTier == true }
                let genericModels = selected.filter { $0.goTier != true }
                if !goModels.isEmpty {
                    compatBlocks.append(block(name: "opencode-go",
                                              baseURL: Self.openCodeGoBaseURL,
                                              keys: keys,
                                              models: goModels,
                                              headers: Self.openCodeHeaders,
                                              openRouterVariants: false))
                }
                if !genericModels.isEmpty {
                    compatBlocks.append(block(name: source.id,
                                              baseURL: source.baseURL,
                                              keys: keys,
                                              models: genericModels,
                                              headers: Self.openCodeHeaders,
                                              openRouterVariants: false))
                }
                continue
            }
            compatBlocks.append(block(name: source.id,
                                      baseURL: source.baseURL,
                                      keys: keys,
                                      models: selected,
                                      headers: source.headers ?? Self.defaultProviderHeaders,
                                      priority: source.priority,
                                      openRouterVariants: source.kind == .openRouter))
        }
        var yaml = ""
        if !compatBlocks.isEmpty || !codexBlocks.isEmpty || !claudeBlocks.isEmpty || !geminiBlocks.isEmpty {
            yaml += "api-keys:\n"
            if !compatBlocks.isEmpty {
                yaml += "  openai-compatibility:\n" + compatBlocks.joined(separator: "\n") + "\n"
            }
            if !codexBlocks.isEmpty {
                yaml += "  codex:\n" + codexBlocks.joined(separator: "\n") + "\n"
            }
            if !claudeBlocks.isEmpty {
                yaml += "  claude:\n" + claudeBlocks.joined(separator: "\n") + "\n"
            }
            if !geminiBlocks.isEmpty {
                yaml += "  gemini:\n" + geminiBlocks.joined(separator: "\n") + "\n"
            }
        }
        let openRouterRouted = sources.contains {
            $0.enabled && $0.kind == .openRouter && !$0.selectedModels.isEmpty && !$0.apiKey.isEmpty
        }
        if openRouterRouted {
            if !yaml.isEmpty { yaml += "\n" }
            yaml += priceRoutingYAML(sources: sources)
        }
        return yaml
    }

    func gatewayYAML() -> String {
        let groups = RoutingGroupsStore.shared
        groups.loadIfNeeded()
        let sources = effectiveSources
        return Self.gatewayYAML(
            sources: sources,
            groupAliases: groups.isSafeToWrite ? groups.aliasModels(sources: sources) : [:]
        )
    }

    /// One `api-keys.claude` entry (Anthropic API-key fallback): same model
    /// mapping shape as `openai-compatibility`, no `prefix` namespace.
    private nonisolated static func claudeBlock(
        name: String? = nil,
        source: ModelSource,
        keys: [String],
        models: [SourceModel],
        baseURL: String? = nil
    ) -> String {
        var lines: [String] = []
        lines.append("    - name: \"\(yamlEscape(name ?? source.id))\"")
        lines.append("      base-url: \"\(yamlEscape(baseURL ?? source.baseURL))\"")
        // Applied after the engine's own user-agent default, so a value here
        // wins. A provider behind Cloudflare refuses the default.
        let headers = source.headers ?? Self.defaultProviderHeaders
        if !headers.isEmpty {
            lines.append("      headers:")
            for header in headers.keys.sorted() {
                lines.append("        \(header): \"\(yamlEscape(headers[header]!))\"")
            }
        }
        lines.append("      keys:")
        for key in keys {
            lines.append("        - api-key: \"\(yamlEscape(key))\"")
        }
        // A Claude key carries `priority` on the key, not on the provider
        // entry, so it has to be emitted one level deeper than the
        // openai-compatibility block does. It belongs to the head key: the
        // rest of the pool only joins the rotation.
        if let priority = source.priority, priority != 0 {
            lines.append("          priority: \(priority)")
        }
        lines.append("      models:")
        for model in models {
            lines.append("        - name: \"\(yamlEscape(model.id))\"")
            lines.append("          alias: \"\(yamlEscape(model.alias))\"")
            if model.display != model.id, !model.display.isEmpty {
                lines.append("          display-name: \"\(yamlEscape(model.display))\"")
            }
            if let context = model.contextLength, context > 0 {
                lines.append("          max-context-length: \(context)")
            }
        }
        return lines.joined(separator: "\n")
    }

    /// One `openai-compatibility` entry. `keys` is the provider's pool: one
    /// `- api-key:` entry per key, order preserved. The engine treats every
    /// entry as a separate credential and rotates the pool with the
    /// configured routing strategy; under fill-first the head key drains
    /// before the next one starts.
    private nonisolated static func block(
        name: String,
        baseURL: String,
        keys: [String],
        models: [SourceModel],
        headers: [String: String]?,
        proxyURL: String? = nil,
        priority: Int? = nil,
        openRouterVariants: Bool = false
    ) -> String {
        var lines: [String] = []
        lines.append("    - name: \"\(Self.yamlEscape(name))\"")
        lines.append("      base-url: \"\(Self.yamlEscape(baseURL))\"")
        // Selection tier. The engine prefers the highest tier that still has a
        // healthy credential and only then falls back, which is how a fast
        // provider gets picked first without leaving the failover chain.
        if let priority, priority != 0 {
            lines.append("      priority: \(priority)")
        }
        if let headers, !headers.isEmpty {
            lines.append("      headers:")
            for header in headers.keys.sorted() {
                lines.append("        \(header): \"\(Self.yamlEscape(headers[header]!))\"")
            }
        }
        lines.append("      keys:")
        for (index, key) in keys.enumerated() {
            lines.append("        - api-key: \"\(Self.yamlEscape(key))\"")
            if index == 0, let proxyURL, !proxyURL.isEmpty {
                lines.append("          proxy-url: \"\(Self.yamlEscape(proxyURL))\"")
            }
        }
        lines.append("      models:")
        for model in models {
            var variants: [(name: String, alias: String, suffix: String?)] = [(model.id, model.alias, nil)]
            if openRouterVariants {
                if model.isFloorModel == true, !model.id.hasSuffix(":floor") {
                    variants.append(("\(model.id):floor", "\(model.alias):floor", "floor"))
                }
                if model.isNitroModel == true, !model.id.hasSuffix(":nitro") {
                    variants.append(("\(model.id):nitro", "\(model.alias):nitro", "nitro"))
                }
            }
            for variant in variants {
                lines.append("        - name: \"\(Self.yamlEscape(variant.name))\"")
                lines.append("          alias: \"\(Self.yamlEscape(variant.alias))\"")
                if model.display != model.id, !model.display.isEmpty {
                    let display = variant.suffix.map { "\(model.display) (\($0))" } ?? model.display
                    lines.append("          display-name: \"\(Self.yamlEscape(display))\"")
                }
                if let context = model.contextLength, context > 0 {
                    lines.append("          max-context-length: \(context)")
                }
            }
        }
        return lines.joined(separator: "\n")
    }

    /// OpenRouter provider routing. Rules target the public alias names, not
    /// the upstream ids, so they match the model names Codex sends to gateway.
    private nonisolated static func priceRoutingYAML(sources: [ModelSource]) -> String {
        var rules: [String] = []
        for source in sources where source.enabled && source.kind == .openRouter {
            for model in source.selectedModels {
                let sort = model.sortOrder ?? "price"
                var provider: [String: Any] = ["sort": sort == "speed" ? "throughput" : sort]
                if let selectedProvider = model.provider, !selectedProvider.isEmpty {
                    provider["order"] = [selectedProvider]
                }
                if let fallback = model.fallback { provider["allow_fallbacks"] = fallback }

                let baseSort = model.id.hasSuffix(":floor") ? "price"
                    : model.id.hasSuffix(":nitro") ? "throughput" : (sort == "speed" ? "throughput" : sort)
                var variants: [(name: String, sort: String)] = [(model.alias, baseSort)]
                if model.isFloorModel == true, !model.id.hasSuffix(":floor") { variants.append(("\(model.alias):floor", "price")) }
                if model.isNitroModel == true, !model.id.hasSuffix(":nitro") { variants.append(("\(model.alias):nitro", "throughput")) }

                for variant in variants {
                    provider["sort"] = variant.sort
                    guard let data = try? JSONSerialization.data(withJSONObject: provider, options: [.sortedKeys]),
                          let json = String(data: data, encoding: .utf8) else { continue }
                    let escapedJSON = json.replacingOccurrences(of: "\\", with: "\\\\")
                        .replacingOccurrences(of: "\"", with: "\\\"")
                    rules.append("""
                        - models:
                            - name: "\(yamlEscape(variant.name))"
                              protocol: "openai"
                          params:
                            "provider": "\(escapedJSON)"
                        """)
                }
            }
        }

        guard !rules.isEmpty else { return "" }
        return """
        payload:
          default-raw:
        \(rules.joined(separator: "\n").components(separatedBy: "\n").map { "    " + $0 }.joined(separator: "\n"))
        """
    }


    nonisolated static func yamlEscape(_ value: String) -> String {
        value
            .replacingOccurrences(of: "\\", with: "\\\\")
            .replacingOccurrences(of: "\"", with: "\\\"")
            .replacingOccurrences(of: "\n", with: " ")
    }

    // MARK: - Apply

    /// Keeps the Codex catalog in step with the store at launch. The picker
    /// reads `melon-model-catalog.json` at startup, so a stale file — written
    /// before the provider bands, aliases or display-name disambiguation
    /// existed — must be regenerated before the next Codex launch. Slug sets
    /// alone are not enough: a fix that only changes display names would
    /// otherwise leave the old catalog in place.
    func syncCatalogIfNeeded() {
        do {
            let ownsRoute = CodexGatewayService.shared.codexRoute == .melon
            let count = try CodexModelCatalog.sync(
                sources: effectiveSources + PluginModelCatalog.shared.sources,
                updateConfig: ownsRoute,
                selectedPoolSlugs: Self.currentPoolUnion()
            )
            lastApply = String(format: L("Applied: %d models for Codex."), count)
        } catch {
            lastApply = L("Apply failed") + ": " + error.localizedDescription
        }
    }

    /// Union of every account's effective pool selection — the common pool the
    /// Codex picker offers. No accounts (or no explicit filter) keeps the whole
    /// visible pool, so a fresh install behaves exactly like the legacy one.
    static func currentPoolUnion() -> Set<String> {
        CodexPoolModelsStore.unionSelection(
            accounts: CodexStore.shared.accounts,
            poolSlugs: CodexPoolModelsStore.shared.slugs
        )
    }

    /// Writes the gateway config (hot-reloaded by the service) and regenerates
    /// the Codex model catalog so the picker shows the selected models.
    func apply() async {
        save()
        let gateway = CodexGatewayService.shared
        do {
            try gateway.flushConfigWrite(reason: "model sources applied")
            gateway.auditLog("model sources applied (\(selectedCount) model(s) selected)")
            let count = try CodexModelCatalog.sync(
                sources: effectiveSources + PluginModelCatalog.shared.sources,
                selectedPoolSlugs: Self.currentPoolUnion()
            )
            lastApply = String(format: L("Applied: %d models for Codex."), count)
            gateway.auditLog("model catalog updated (\(count) model(s))")
        } catch {
            lastApply = L("Apply failed") + ": " + error.localizedDescription
        }
        // The auth files carry `excluded_models`; re-apply is also the point
        // where the pool can have changed (for example after “Load models”), so
        // the engine must see the current per-account filter.
        gateway.syncAccountsLive(
            CodexStore.shared.accounts,
            priorities: CodexStore.shared.effectivePriorities(),
            poolSlugs: CodexPoolModelsStore.shared.slugs
        )
    }

    func applyAndRelaunch() async {
        await apply()
        let gateway = CodexGatewayService.shared
        if !gateway.isRunning {
            let store = CodexStore.shared
            store.load()
            await gateway.start(accounts: store.accounts, priorities: store.effectivePriorities())
        }
        guard gateway.isRunning else {
            lastApply = gateway.lastError ?? L("Apply failed")
            return
        }
        gateway.enableCodexRoute()
        guard gateway.codexRoute == .melon else { return }
        ComposerBridge.shared.launchOrActivateCodex(forceRestart: true)
    }
}
