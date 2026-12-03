// Melon Tools — shared UI state (W6). Loaded before app.js; every module
// and the app itself read and write this single object.
const S = {
  lang: "ru",
  section: "dashboard",
  accounts: [],
  history: [],
  status: null,
  settings: null,
  gatewayConfigWarning: null,
  proxyUrlDraft: null,
  providers: null,
  /// Providers board: null shows the list, a route id shows that provider's
  /// own sub-page. Mirrors the macOS `route: ProviderRoute?` state.
  providerRoute: null,
  providerSection: null,
  vercel: null,
  vercelLoaded: false,
  providerModelsError: {},
  // Custom provider sheet draft. Null while the sheet is closed; `editing` is
  // the original identifier or null for a new provider.
  customDraft: null,
  claude: null,
  claudeLogin: null,
  lastClaudeUsageAt: 0,
  antigravity: null,
  antigravityLogin: null,
  antigravityIds: null,
  lastAntigravityAt: 0,
  antigravityFailures: 0,
  antigravityBackoffUntil: 0,
  info: null,
  checkResult: null,
  route: null,
  bridge: null,
  routing: null,
  calls: [],
  usage: [],
  // Usage screen: every recorded telemetry line plus the selected period.
  usageEvents: [],
  usageTotal: 0,
  usageLoaded: false,
  usagePeriod: "week",
  // Key health: per-credential breaker state from key_health_get.
  keyHealth: null,
  keyHealthLoaded: false,
  // Merged Routing page: "routing" or "api".
  // Agents screen: catalog snapshot, search and the selected entry.
  agents: null,
  agentLoaded: false,
  agentQuery: "",
  agentGroup: "all",
  agentSelected: null,
  agentDraft: null,
  agentModel: "gpt-5",
  routingGroups: null,
  routingGroupLoaded: false,
  routingGroupDraft: null,
  /// Read failure reported by the backend with the routing-groups snapshot.
  routingGroupError: null,
  /// Last gateway_sync failure: the group change is stored, but not applied.
  routingGroupApplyError: null,
  models: null,
  modelsQuery: "",
  // Codex model pool: shared OpenAI model catalog, its picker modal and the
  // per-account draft (poolDraft) edited in the account mode.
  pool: null,
  poolQuery: "",
  poolModal: null,
  poolError: null,
  poolDraft: null,
  diag: null,
  scheduler: null,
  schedulerSummary: null,
  schedulerError: null,
  schedulerResults: {},
  schedulerHistoryPage: 1,
  schedulerHistoryMore: false,
  statusError: null,
  statusFailures: 0,
  schedulerForm: null,
  schedulerModels: null,
  schedulerModelsError: null,
  schedulerOpen: null,
  // Live `scheduler_queue` snapshot: running id, queued ids, cancelling flag.
  queue: null,
  instancesData: null,
  deviceLogin: null,
  /// Pending browser OAuth session: `{ id, status, url }` or null.
  browserLogin: null,
  /// Paste-login sheet state: `{ text }` or null.
  pasteLogin: null,
  autostart: false,
  // Unix seconds of the last successful export; null = none yet (or unknown).
  backupLast: null,
  backupLastLoaded: false,
  busy: {},
  // M3 refresh guard: pending edits keep the full re-render deferred.
  dirtyInput: false,
  dirtyField: null,
  renderDeferred: false,
  _renderResumeTimer: null,
  // Local AI state (GGUF / llama-server inference)
  localAi: {
    tab: "models", // models | catalog | downloads | runtime | settings
    hardware: null,
    models: [],
    /// { readOnly, error, backupPath } from the backend registry guard.
    registry: null,
    runtime: null,
    /// `GET /v1/models` answered with the router key: `{ models, verified, error }`.
    apiCatalogue: null,
    metrics: null,
    metricsError: null,
    install: null,
    runtimeCatalogOpen: false,
    runtimeCatalog: null,
    runtimeCatalogLoading: false,
    runtimeCatalogError: null,
    migration: null,
    downloads: [],
    catalogQuery: "",
    catalogPreset: "all",
    catalogSort: "trendingScore",
    catalogError: null,
    catalogHasMore: false,
    catalogLoadingMore: false,
    catalogGeneration: 0,
    repoDetailsError: null,
    hfSelectedFile: null,
    hfCompatibleOnly: false,
    catalogResults: [],
    catalogSearched: false,
    catalogLoading: false,
    selectedRepoId: null,
    repoDetails: null,
    repoDetailsLoading: false,
    hfToken: "",
    activeDownloadCount: 0,
    searchQuery: "",
    editingModel: null, // model being edited in settings modal
    testModal: null, // { modelId, modelName, prompt, response, generating, tokensPerSec }
    estimate: null,
    logs: [],
    /// JSON of the last rendered Console tail; lets the poll skip identical
    /// updates without re-rendering the pane.
    logsSignature: "",
    error: null,
  },
};
