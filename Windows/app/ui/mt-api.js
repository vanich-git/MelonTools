// Melon Tools — backend access (W6). The Tauri side goes through the
// narrow window.melon bridge (mt-bridge.js, W9); without Tauri a small
// mock answers with demo data so the design can be reviewed anywhere.

const IS_TAURI = !!(window.melon && window.melon.available);

// MARK: - Backend

async function inv(cmd, args = {}) {
  const result = IS_TAURI ? await window.melon.invoke(cmd, args) : await mock(cmd, args);
  if (typeof S !== "undefined" && result && typeof result === "object") {
    if (result.configWarning) {
      S.gatewayConfigWarning = String(result.configWarning);
    } else if (cmd === "gateway_sync" && result.gatewayRunning === true) {
      // Only a running gateway sync confirms both config and auth publication.
      // It still does not confirm that the engine has reloaded the config.
      S.gatewayConfigWarning = null;
    }
  }
  return result;
}

// W5: one deadline per command, so a single hung IPC call cannot stall the
// whole status tick. The underlying call is not cancelled — only the caller
// stops waiting for it.
function invTimed(cmd, args = {}, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${cmd}: timeout`)), timeoutMs);
    inv(cmd, args).then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}

// Browser preview only: a fake Codex pool so the picker modal works without
// Tauri. selectedCount drifts as set_pool_model toggles slugs in the demo.
const DEMO_POOL_MODELS = [
  { slug: "gpt-6.1-sol", display: "GPT-6.1 Sol", contextLength: 400000, priority: 100, selectedCount: 2, accountCount: 2 },
  { slug: "gpt-5.5-codex", display: "GPT-5.5 Codex", contextLength: 272000, priority: 90, selectedCount: 1, accountCount: 2 },
  { slug: "gpt-4.1-codex-mini", display: "GPT-4.1 Codex Mini", contextLength: 200000, priority: 80, selectedCount: 0, accountCount: 2 },
];
const DEMO_AVAILABILITY = {
  "demo-1": [
    { model: "gpt-6.1-sol", available: true },
    { model: "gpt-5.5-codex", available: false },
  ],
};
function demoPoolSnapshot() {
  return {
    models: DEMO_POOL_MODELS.map((model) => Object.assign({}, model)),
    selectedCount: DEMO_POOL_MODELS.filter((model) => model.selectedCount > 0).length,
    accountCount: 2,
  };
}

// Browser preview keeps manual participation across independent mock calls.
const DEMO_POOL_ENABLED = new Map();

// Browser preview data (used only outside Tauri).
//// Browser preview: poll counter for the fake OAuth session.
let DEMO_BROWSER_LOGIN_POLLS = 0;

// Browser preview: one mutable mock table survives every call, so a rotation
/// or a settings save is visible to the next render.
let DEMO_MOCKS = null;

function mock(cmd, args) {
  const nowSec = Date.now() / 1000;
  const demoAccounts = [
    {
      id: "demo-1", email: "account-1@example.invalid", displayName: "account-1@example.invalid", planType: "plus",
      current: true, subscriptionActiveUntil: "2026-11-18T05:54:42Z", blocked: false, blockInfo: null,
      hourlyRemaining: 100, weeklyRemaining: 85, hourlyResetAt: nowSec + 16698, weeklyResetAt: nowSec + 583541,
      hourlyWindowPresent: true, weeklyWindowPresent: true, quotaUpdatedAt: nowSec - 40,
      hourlyReservePercent: 5, weeklyReservePercent: null, preferredFirst: true, hasTokens: true,
      resetCreditsAvailable: 1, resetCreditsNextExpiry: nowSec + 12 * 86400,
      selectedModels: null,
    },
    {
      id: "demo-2", email: "account-2@example.invalid", displayName: "account-2@example.invalid", planType: "plus",
      subscriptionActiveUntil: "2026-11-13T13:01:27Z", blocked: true,
      blockInfo: { code: "hourly_reserve", remaining: 4, limit: 5 },
      hourlyRemaining: 4, weeklyRemaining: 85, hourlyResetAt: nowSec + 3600, weeklyResetAt: nowSec + 583000,
      hourlyWindowPresent: true, weeklyWindowPresent: true, quotaUpdatedAt: nowSec - 120,
      hourlyReservePercent: 5, weeklyReservePercent: null, preferredFirst: false, hasTokens: true,
      resetCreditsAvailable: 0, resetCreditsNextExpiry: null,
      selectedModels: ["gpt-6.1-sol"],
    },
  ];
  for (const account of demoAccounts) {
    account.poolEnabled = DEMO_POOL_ENABLED.get(account.id) !== false;
    if (!account.poolEnabled) {
      account._quotaBlock = { blocked: account.blocked, blockInfo: account.blockInfo };
      account.blocked = true;
      account.blockInfo = { code: "manual_disabled" };
    }
  }
  const historySeries = (key, hourlyLatest, weeklyLatest) => Array.from({ length: 12 }, (_, index) => {
    const age = 11 - index;
    const drift = Math.min(age * 0.4, 6);
    return {
      key,
      provider: key === "claude" ? "claude" : key === "openrouter" ? "openrouter" : "codex",
      timestamp: nowSec - age * 300,
      hourlyLeft: Math.max(0, Math.min(100, hourlyLatest - drift)),
      weeklyLeft: Math.max(0, Math.min(100, weeklyLatest - drift * 0.3)),
    };
  });
  const historyMocks = [
    ...historySeries("demo-1", 100, 85),
    ...historySeries("demo-2", 4, 85),
    ...historySeries("claude", 72, 41),
    ...historySeries("openrouter", 60, 30),
  ];
  // Function-scoped so `settings_get` can be reassigned on rotation; the
  // literal below is the initial snapshot, not a frozen table.
  const mocks = DEMO_MOCKS || (DEMO_MOCKS = {
    app_info: { name: "Melon Tools", version: "4.0.1", platform: "windows", dataDir: "C:\\Users\\you\\AppData\\Roaming\\MelonTools", codexHome: "C:\\Users\\you\\.codex" },
    key_health_get: { providers: {}, models: {} },
    settings_get: { port: 18317, apiKey: "sk-melon-demo-7f3c2a91", lang: S.lang, quotaInterval: 300, openrouterKey: "", opencodeKey: "", deepinfraKey: "", vercelKey: "", zaiKey: "", commandcodeKey: "", openrouterKeys: [], opencodeKeys: [], deepinfraKeys: [], nvidiaKeys: [], vercelKeys: [], zaiKeys: [], commandcodeKeys: [], claudeKeys: [], notifyKeyHealth: false, opencodeEnabled: true, commandcodeEnabled: true, openrouterEnabled: true, deepinfraEnabled: true, vercelEnabled: true, zaiEnabled: true, deepinfraModels: [], vercelModels: [], zaiModels: [], opencodeModels: [], commandcodeModels: [],
      // Prices for the four models the demo history uses, so the Usage cost
      // card shows a real number instead of the "no prices" caption.
      openrouterModels: [
        { id: "openai/gpt-6.2-sol", display: "GPT-6.2 Sol", promptPerToken: 0.0000012, completionPerToken: 0.0000048, contextWindow: 400000 },
        { id: "anthropic/claude-sonnet-4.6", display: "Claude Sonnet 4.6", promptPerToken: 0.000003, completionPerToken: 0.000015, contextWindow: 200000 },
        { id: "x-ai/grok-4.7", display: "Grok 4.7", promptPerToken: 0.000002, completionPerToken: 0.000006, contextWindow: 256000 },
        { id: "google/gemini-3-pro", display: "Gemini 3 Pro", promptPerToken: 0.00000125, completionPerToken: 0.000005, contextWindow: 1000000 },
      ], claudeEnabled: false, claudeApiKey: "", notifications: true, gatewayAutoStart: true, autoRetryEnabled: true, notifyLowQuota: true, notifyScheduler: true, notifyQuotaReset: true, dashboardShowPoolHealth: true, dashboardShowAntigravityPool: true, dashboardShowSpend: true, dashboardShowScheduler: true, sessionAffinity: true, sessionAffinityTtl: 7200, requestRetry: 1, transientCooldown: 60, quotaResetNotified: [], proxyEnabled: false, proxyUrl: "", proxyBypass: "127.0.0.1,localhost", codexExePath: "" },
    settings_set: (a) => a.settings,
    vault_list: () => demoAccounts.map((account) => Object.assign({}, account, { modelAvailability: DEMO_AVAILABILITY[account.id] || null })),
    codex_pool_models: () => demoPoolSnapshot(),
    codex_models_refresh: () => demoPoolSnapshot(),
    set_pool_model: (a) => {
      const model = DEMO_POOL_MODELS.find((item) => item.slug === a.slug);
      if (model) model.selectedCount = a.enabled ? model.accountCount : 0;
      return { pool: demoPoolSnapshot(), accounts: demoAccounts, catalogError: null };
    },
    save_account_models: (a) => {
      const account = demoAccounts.find((item) => item.id === a.id);
      if (!a.selected || !a.selected.length) return Promise.reject("хотя бы одна модель");
      if (account) account.selectedModels = a.selected.slice();
      return { accounts: demoAccounts, pool: demoPoolSnapshot(), catalogError: null };
    },
    apply_codex_models: () => ({ pool: demoPoolSnapshot(), accounts: demoAccounts, custom: 0 }),
    quota_history: historyMocks,
    quota_refresh: { accounts: demoAccounts, errors: [], syncedAccounts: 2 },
    reset_activate: (a) => {
      const account = demoAccounts.find((item) => item.id === a.id);
      if (account) {
        account.resetCreditsAvailable = Math.max(0, (account.resetCreditsAvailable || 0) - 1);
        account.hourlyRemaining = 100;
        account.hourlyResetAt = nowSec + 5 * 3600;
      }
      return { accounts: demoAccounts, outcome: "reset", errors: [], syncedAccounts: 2 };
    },
    gateway_status: { running: true, port: 18317, requestsLastMinute: 0, sidecarFound: true, dataDir: "…", logPath: "…\\gateway.log" },
    gateway_start: "started", gateway_stop: "stopped", gateway_sync: { syncedAccounts: 2 },
    gateway_check: '{"model":"gpt-6-luna","choices":[{"message":{"content":"Понг! 🏓"}}]}',
    switch_account: { authPath: "C:\\Users\\you\\.codex\\auth.json" },
    import_current_auth: { result: "added", accounts: demoAccounts },
    account_refresh_tokens: demoAccounts,
    save_reserves: (a) => {
      const account = demoAccounts.find((item) => item.id === a.id);
      if (account) {
        account.hourlyReservePercent = a.hourly;
        account.weeklyReservePercent = a.weekly;
        if (typeof a.poolEnabled === "boolean") {
          account.poolEnabled = a.poolEnabled;
          DEMO_POOL_ENABLED.set(account.id, a.poolEnabled);
        }
        if (account.poolEnabled === false) {
          if (!account._quotaBlock) account._quotaBlock = { blocked: account.blocked, blockInfo: account.blockInfo };
          account.blocked = true;
          account.blockInfo = { code: "manual_disabled" };
        } else if (account._quotaBlock) {
          Object.assign(account, account._quotaBlock);
          delete account._quotaBlock;
        }
      }
      return demoAccounts;
    },
    delete_account: demoAccounts,
    trash_list: { entries: [], error: null },
    trash_restore: { platform: "codex", accounts: demoAccounts, trash: { entries: [], error: null } },
    trash_delete: { entries: [], error: null },
    trash_empty: { entries: [], error: null },
    trash_export: { path: "" },
    openrouter_refresh: { totalCredits: 30, totalUsage: 29.87, remaining: 0.13, label: "melon", usage: 0.09, limit: 1000, limitRemaining: 999.9, isFreeTier: false, status: "ok" },
    vercel_refresh: { balance: 42.5, totalUsed: 118.2, status: "ok", updatedAt: new Date().toISOString() },
    provider_models_load: (a) => a.provider === "deepinfra"
      ? { count: 2, models: [
          { id: "deepseek-ai/DeepSeek-V4", display: "DeepSeek V4", contextWindow: 131072, promptPerToken: 0.00000027, completionPerToken: 0.0000011, supportsImages: true },
          { id: "Qwen/Qwen3.5-235B", display: "Qwen 3.5 235B", contextWindow: 262144, promptPerToken: 0.0000002, completionPerToken: 0.0000008, supportsImages: false },
        ] }
      : a.provider === "zai"
      ? { count: 2, models: [
          { id: "glm-5.3", display: "GLM-5.3", contextWindow: 1000000, supportsImages: false },
          { id: "glm-5.3-flash", display: "GLM-5.3 Flash", contextWindow: 1000000, supportsImages: true },
        ] }
      : a.provider === "commandcode"
      ? { count: 3, models: [
          { id: "claude-sonnet-5-5", display: "Claude Sonnet 5.5", contextWindow: 1000000, anthropicOnly: true, supportsImages: true },
          { id: "gpt-6-astra", display: "GPT-6 Astra", contextWindow: 400000, anthropicOnly: false, supportsImages: true },
          { id: "gpt-6.1-sol", display: "GPT-6.1 Sol", contextWindow: 400000, anthropicOnly: false, supportsImages: false },
        ] }
      : a.provider === "opencode"
      ? { count: 2, models: [
          { id: "claude-fable-5", display: "Claude Fable 5", contextWindow: 200000, promptPerToken: 0.00001, completionPerToken: 0.00005, cacheReadPerToken: 0.000001, supportsImages: true },
          { id: "gpt-6-luna", display: "GPT-6 Luna", contextWindow: 400000, supportsImages: true },
        ] }
      : { count: 2, models: [
          { id: "anthropic/claude-sonnet-4.6", display: "Claude Sonnet 4.6", contextWindow: 200000, promptPerToken: 0.000003, completionPerToken: 0.000015, supportsImages: true },
          { id: "openai/gpt-6.1", display: "GPT-6.1", contextWindow: 400000, promptPerToken: 0.000001, completionPerToken: 0.000004, supportsImages: true },
        ] },
    custom_provider_models: (a) => {
      if (a.protocol === "gemini") {
        return { count: 2, models: [
          { id: "gemini-3.5-pro", display: "Gemini 3.5 Pro", contextWindow: 2097152 },
          { id: "gemini-3.5-flash", display: "Gemini 3.5 Flash", contextWindow: 1048576 },
        ] };
      }
      if (a.protocol === "anthropic") {
        return { count: 2, models: [
          { id: "claude-opus-5-5", display: "Claude Opus 5.5", contextWindow: 200000 },
          { id: "claude-sonnet-5-5", display: "Claude Sonnet 5.5", contextWindow: 200000 },
        ] };
      }
      return { count: 3, models: [
        { id: "acme-large", display: "Acme Large", contextWindow: 262144 },
        { id: "acme-small", display: "Acme Small", contextWindow: 131072 },
        { id: "acme-reasoner", display: "Acme Reasoner", contextWindow: 262144 },
      ] };
    },
    claude_login_start: { url: "https://example.invalid/oauth/authorize?state=demo-state", state: "demo-state" },
    claude_login_status: { status: "wait" },
    claude_login_cancel: { canceled: true },
    claude_credentials: { credentials: [{ name: "claude-demo.json", type: "claude", email: "demo@claude.invalid" }] },
    claude_models: { models: [{ id: "claude-opus-5-5", displayName: "Claude Opus 5.5" }, { id: "claude-sonnet-5-5", displayName: "Claude Sonnet 5.5" }, { id: "claude-haiku-4-7", displayName: "Claude Haiku 4.7" }], count: 3 },
    claude_usage: { connected: true, email: "demo@claude.invalid", plan: "Pro", fiveHourPercent: 72, fiveHourReset: new Date(Date.now() + 2.5 * 3600 * 1000).toISOString(), weeklyPercent: 41, weeklyReset: new Date(Date.now() + 3.2 * 86400 * 1000).toISOString(), modelCount: 3, updatedAt: new Date().toISOString(), error: null, status: "ok" },
    claude_disconnect: { removed: 1, remaining: 0 },
    antigravity_login_start: { url: "https://example.invalid/oauth/antigravity?state=ag-demo-state", state: "ag-demo-state" },
    antigravity_login_status: { status: "wait" },
    antigravity_login_cancel: { canceled: true },
    antigravity_credentials: { credentials: [{ name: "antigravity-demo@gmail.invalid", type: "antigravity", email: "demo@gmail.invalid" }] },
    antigravity_models: { models: [
      { id: "claude-opus-4-6-thinking", displayName: "Claude Opus 4.6 Thinking" },
      { id: "claude-sonnet-4-6", displayName: "Claude Sonnet 4.6" },
      { id: "claude-opus-5-5-high", displayName: "Claude Opus 5.5 High" },
      { id: "claude-sonnet-5-5-high", displayName: "Claude Sonnet 5.5 High" },
      { id: "gemini-4-argon-high", displayName: "Gemini 4 Argon High" },
      { id: "gemini-3.8-flash-high", displayName: "Gemini 3.8 Flash High" },
      { id: "gemini-3-flash", displayName: "Gemini 3 Flash" },
      { id: "gemini-3.1-flash-image", displayName: "Gemini 3.1 Flash Image" },
      { id: "gpt-oss-120b-medium", displayName: "GPT-OSS 120B Medium" },
      { id: "gemini-3.1-flash-lite", displayName: "Gemini 3.1 Flash Lite" },
      { id: "gemini-3.5-flash-lite", displayName: "Gemini 3.5 Flash Lite" },
    ], count: 11 },
    antigravity_metrics: { connected: true, email: "demo@gmail.invalid", projectId: "melon-demo-project", modelCount: 11, updatedAt: new Date().toISOString(), error: null, status: "ok", accounts: [
      { name: "ag-demo-1", email: "one@gmail.invalid", projectId: "melon-demo-project", authIndex: "0", priority: 0, disabled: false, status: "ok", statusMessage: null, unavailable: false, cooldowns: [], models: [], gemini: { remaining: 0.82 }, claude: { remaining: 0.41 }, quotaError: null },
      { name: "ag-demo-2", email: "two@gmail.invalid", projectId: "melon-demo-project", authIndex: "1", priority: 1, disabled: false, status: "ok", statusMessage: null, unavailable: false, cooldowns: [], models: [], gemini: { remaining: 0.55 }, claude: { remaining: 1 }, quotaError: null },
      { name: "ag-demo-3", email: "three@gmail.invalid", projectId: "melon-demo-project", authIndex: "2", priority: 2, disabled: true, status: "disabled", statusMessage: null, unavailable: false, cooldowns: [], models: [], gemini: { remaining: 0.3 }, claude: { remaining: 0.2 }, quotaError: null },
      { name: "ag-demo-4", email: "four@gmail.invalid", projectId: "melon-demo-project", authIndex: "3", priority: 3, disabled: false, status: "cooldown", statusMessage: null, unavailable: false, cooldowns: [{ scope: "account", retryAt: new Date(Date.now() + 900000).toISOString() }], models: [], gemini: { remaining: 0 }, claude: { remaining: 0.6 }, quotaError: "quota" }
    ] },
    antigravity_disconnect: { removed: 1, remaining: 0 },
    codex_route_status: { configPath: "C:\\Users\\you\\.codex\\config.toml", provider: "melon_local_access", ours: true, catalogExists: true, catalogPath: "C:\\Users\\you\\.codex\\melon-model-catalog.json" },
    codex_route_apply: { route: { provider: "melon_local_access", ours: true, catalogExists: true }, catalogCustom: 32 },
    codex_route_remove: { provider: null, ours: false, catalogExists: true },
    codex_app_status: () => demoCodexStatus(),
    codex_app_set_path: (a) => {
      DEMO_CODEX_PATH = a.path;
      return demoCodexStatus();
    },
    codex_app_forget_path: () => {
      DEMO_CODEX_PATH = "";
      return demoCodexStatus();
    },
    codex_app_open: () => DEMO_CODEX_PATH
      ? { path: DEMO_CODEX_PATH, source: "manual", debugPort: 55660, restarted: false, elevated: false, route: { provider: "melon_local_access", ours: true, catalogExists: true } }
      : Promise.reject("codex_not_found"),
    "plugin:dialog|open": "C:\\Users\\you\\AppData\\Local\\Programs\\ChatGPT\\ChatGPT.exe",
    bridge_status: { attached: true, debugPort: 55660, model: "GPT-6.1 Sol", targets: 3, reason: null, autoRetryActions: 2, lastAutoRetryKind: "continue", lastAutoRetryAt: Date.now() / 1000 - 300, session: { total: { total: 2730 }, cost: { total: 0.42, providers: { openai: { usd: 0.32 }, opencode: { usd: 0.10 }, deepinfra: { usd: 0.014 }, vercel: { usd: 0.021 } } } } },
    routing_state: { strategy: "auto", strategies: ["auto", "quotaHighFirst", "quotaLowFirst", "planHighFirst", "planLowFirst", "expirySoonFirst", "survivalFirst", "scored", "custom"], scoringMode: "shipFast", scoringModes: ["shipFast", "costSaver", "qualityFirst", "reliabilityFirst", "chaos"], priorityOrder: [], orderedIds: ["demo-1", "demo-2"], blockedIds: ["demo-2"] },
    set_routing_strategy: (a) => ({ strategy: a.strategy, orderedIds: ["demo-1", "demo-2"], blockedIds: ["demo-2"], accounts: demoAccounts }),
    move_priority: { strategy: "custom", orderedIds: ["demo-2", "demo-1"], blockedIds: [], accounts: demoAccounts },
    reset_priority: { strategy: "auto", orderedIds: ["demo-1", "demo-2"], blockedIds: [], accounts: demoAccounts },
    set_account_role: { strategy: "auto", orderedIds: ["demo-1", "demo-2"], blockedIds: [], accounts: demoAccounts },
    device_login_start: { deviceAuthId: "demo", userCode: "AB12-CD34", interval: 30, verificationURL: "https://auth.openai.com/codex/device" },
    device_login_poll: { done: false },
    gateway_models: [{ id: "gpt-6.1-sol", owned_by: "openai" }, { id: "opencode/grok-4.7", owned_by: "opencode-go" }],
    gateway_recent_calls: [{ time: "19:19:41", status: "200", duration: "9.743s", method: "POST", path: "/v1/responses" }],
    gateway_recent_usage: [{ timestamp: "2026-11-10T19:19:41Z", model: "claude-3-7-sonnet", provider: "anthravity", auth: "demo-account", input: 120, output: 450, mode: "stream", status: 200 }],
    gateway_rotate_key: () => {
      const key = `melon-${Array.from({ length: 24 }, (_, i) => "0123456789ABCDEF"[(i * 7 + 3) % 16]).join("")}`;
      mocks.settings_get = { ...mocks.settings_get, apiKey: key };
      return { ...mocks.settings_get };
    },
    usage_load: () => demoUsageSnapshot(),
    // Mirrors the Rust reset: the day files go away and the answer carries the
    // empty snapshot, so "Clear history" is testable without Tauri.
    usage_clear: () => demoUsageClear(),
    agents_state: () => demoAgentsState(),
    agent_apply: (a) => demoAgentApply(a && a.id, a && a.model),
    agent_revert: (a) => demoAgentRevert(a && a.id),
    custom_agent_save: (a) => demoCustomAgentSave(a && a.agent),
    custom_agent_remove: (a) => demoCustomAgentRemove(a && a.id),
    deep_link_target: () => null,
    /// The demo has no OAuth: the start answers with a session the poll then
    /// reports as finished, so the button path is clickable in the preview.
    browser_login_start: () => ((DEMO_BROWSER_LOGIN_POLLS = 0), {
      id: "demo-browser-login",
      url: "https://auth.openai.com/oauth/authorize?client_id=app_EMoamEEZ73f0CkXaXp7hrann",
      redirectURI: "http://localhost:1455/auth/callback",
      port: 1455,
      expiresAt: Date.now() / 1000 + 600,
    }),
    browser_login_status: () => ({
      id: "demo-browser-login",
      // The preview has no browser callback: report a finished login after a
      // couple of polls, so the waiting row and the success toast both show.
      status: DEMO_BROWSER_LOGIN_POLLS++ < 2 ? "waiting" : "done",
      port: 1455,
      error: null,
      account: "demo-1@example.invalid",
    }),
    browser_login_cancel: () => ({ id: "demo-browser-login", status: "idle", port: 1455, error: null, account: null }),
    routing_groups: () => demoRoutingGroups(),
    routing_group_save: (a) => demoRoutingGroupSave(a && a.group),
    routing_group_delete: (a) => demoRoutingGroupDelete(a && a.id),
    routing_group_toggle: (a) => demoRoutingGroupToggle(a && a.id, !!(a && a.enabled)),
    set_routing_tuning: (a) => {
      // The demo keeps no writable settings store: the UI patches its own
      // copy, so the values shown after the call are the ones just sent.
      const settings = mocks.settings_get;
      settings.sessionAffinity = !!a.affinity;
      settings.sessionAffinityTtl = a.affinityTtl;
      settings.requestRetry = a.retry;
      settings.transientCooldown = a.cooldown;
      return { syncedAccounts: 2 };
    },
    scheduler_list: () => demoScheduler(),
    /// The page reads the split commands (`tasks` + `history` page + per-entry
    /// `result`), exactly like the Rust scheduler; `scheduler_list` stays only
    /// as the compatibility fallback.
    scheduler_tasks: () => demoScheduler().tasks.map((task) => ({ ...task, lastResult: undefined })),
    scheduler_summary: () => {
      const demo = demoScheduler();
      const now = nowSec;
      const enabled = demo.tasks.filter((task) => task.enabled);
      return {
        path: demo.path,
        taskCount: demo.tasks.length,
        enabledCount: enabled.length,
        dueCount: enabled.filter((task) => task.nextRunAt && task.nextRunAt <= now).length,
        nextRunAt: enabled.map((task) => task.nextRunAt).filter(Boolean).sort((a, b) => a - b)[0] ?? null,
        lastStatus: demo.tasks.map((task) => task.lastStatus).pop() || "never",
        historyCount: demo.history.length,
        running: DEMO_QUEUE.running,
        cancelling: DEMO_QUEUE.cancelling,
        queued: DEMO_QUEUE.queued.slice(),
        tasks: demo.tasks.map((task) => ({ ...task, lastResult: undefined })),
        history: demo.history.map((entry) => ({ ...entry, hasError: !!entry.error })),
      };
    },
    scheduler_history: (a) => {
      const rows = demoHistoryRows();
      const page = Math.max(1, (a && a.page) || 1);
      const limit = Math.min(100, Math.max(1, (a && a.limit) || 50));
      const start = (page - 1) * limit;
      return {
        items: rows.slice(start, start + limit),
        page,
        limit,
        total: rows.length,
        hasMore: start + limit < rows.length,
      };
    },
    scheduler_result: (a) => {
      const row = demoHistoryRows().find((item) => item.id === (a && a.id));
      if (!row) return Promise.reject("history entry not found");
      const entry = demoScheduler().history.find((item) => item.at === row.at && item.taskId === row.taskId) || {};
      return { ...row, result: entry.result, error: entry.error };
    },
    scheduler_save: (a) => {
      const demo = demoScheduler();
      const input = (a && a.task) || {};
      const now = nowSec;
      const task = {
        id: input.id || "demo-task-" + (demo.tasks.length + 1),
        name: input.name || "",
        prompt: input.prompt || "",
        model: input.model || "",
        reasoningEffort: input.reasoningEffort || null,
        scheduleKind: input.scheduleKind === "cron" ? "cron" : "interval",
        cronExpression: input.cronExpression || null,
        timeZone: input.timeZone || null,
        intervalMinutes: input.intervalMinutes || 60,
        enabled: input.enabled !== false,
        createdAt: now,
        nextRunAt: input.enabled === false ? null : now + (input.intervalMinutes || 60) * 60,
        lastRunAt: null, lastStatus: "never", lastError: null, lastResult: "", lastDurationMs: null, lastTokens: null,
        maxTokens: input.maxTokens || null,
        dailyTokenLimit: input.dailyTokenLimit || null,
        retryLimit: input.retryLimit || 0,
        retryDelayMinutes: input.retryDelayMinutes || 5,
      };
      const index = demo.tasks.findIndex((item) => item.id === task.id);
      if (index >= 0) demo.tasks[index] = { ...demo.tasks[index], ...task, createdAt: demo.tasks[index].createdAt };
      else demo.tasks.push(task);
      return demo;
    },
    scheduler_delete: (a) => {
      const demo = demoScheduler();
      demo.tasks = demo.tasks.filter((task) => task.id !== (a && a.id));
      demo.history = demo.history.filter((entry) => entry.taskId !== (a && a.id));
      return demo;
    },
    scheduler_run_now: (a) => demoRunNow(a && a.id),
    scheduler_queue: () => ({
      queued: DEMO_QUEUE.queued.slice(),
      running: DEMO_QUEUE.running,
      cancelling: DEMO_QUEUE.cancelling,
    }),
    scheduler_cancel: () => {
      DEMO_QUEUE.queued = [];
      if (DEMO_QUEUE.running) {
        DEMO_QUEUE.cancelling = true;
        return { status: "cancelling", queued: [], running: DEMO_QUEUE.running };
      }
      return { status: "idle", queued: [], running: null };
    },
    scheduler_models: { count: 5, ids: ["gpt-6.1-sol", "claude-opus-5-5", "opencode/grok-4.7", "deepinfra/deepseek-ai/DeepSeek-V4", "vercel/anthropic/claude-sonnet-4.6"], groups: [
      { id: "gateway", ids: ["gpt-6.1-sol"] },
      { id: "claude", ids: ["claude-opus-5-5"] },
      { id: "opencode", ids: ["opencode/grok-4.7"] },
      { id: "deepinfra", ids: ["deepinfra/deepseek-ai/DeepSeek-V4"] },
      { id: "vercel", ids: ["vercel/anthropic/claude-sonnet-4.6"] },
      { id: "zai", ids: ["zai/glm-5.3"] },
    ] },
    instances_list: [],
    instance_create: [],
    instance_delete: [],
    instance_bind: [],
    instance_launch: "C:\\Users\\you\\AppData\\Roaming\\MelonTools\\instances\\demo",
    autostart_get: false,
    autostart_set: true,
    backup_last: () => ({ createdAt: DEMO_BACKUP_LAST }),
    backup_export: (a) => {
      DEMO_BACKUP_LAST = Math.floor(Date.now() / 1000);
      return { path: "C:\\Users\\you\\Downloads\\MelonTools-backup-demo.melon", bytes: 20480, createdAt: DEMO_BACKUP_LAST };
    },
    backup_import: (a) => ({ schedulerTasks: 1, schedulerHistory: 3, accounts: 2, authFiles: 2, modelSourcesIncluded: true, settingsKeys: 14 }),
    update_check: { skipped: false, version: "1.4.8", current: "1.4.8", tag: "v1.4.8", newer: false, notes: "", assetName: "", assetURL: "", digest: null },
    update_apply: { ok: true },
    // Local AI GGUF / llama-server mocks for browser preview
    local_ai_hardware_info: () => demoLocalAiHardware(),
    local_ai_models_list: () => demoLocalAiModels(),
    local_ai_registry_health: () => ({ readOnly: false, error: null, backupPath: null }),
    local_ai_registry_recover: () => ({ readOnly: false, error: null, backupPath: null }),
    local_ai_model_get: (a) => {
      const m = demoLocalAiModels().find((x) => x.id === (a && (a.id || a.model_id)));
      return m ? m : Promise.reject("Model not found");
    },
    local_ai_model_save_settings: (a) => {
      const list = demoLocalAiModels();
      const m = list.find((x) => x.id === (a && a.id));
      if (!m) return Promise.reject("Model not found");
      if (a && a.settings) m.userSettings = { ...m.userSettings, ...a.settings };
      return m;
    },
    local_ai_model_delete: (a) => {
      const id = a && a.id;
      DEMO_LOCAL_AI_MODELS = demoLocalAiModels().filter((x) => x.id !== id);
      if (DEMO_LOCAL_AI_RUNTIME.modelId === id) {
        demoRuntimeStopped();
      }
      return null;
    },
    local_ai_runtime_status: () => ({ ...DEMO_LOCAL_AI_RUNTIME }),
    local_ai_api_catalogue: () => ({ models: [], verified: false, error: "" }),
    local_ai_runtime_logs: () => [],
    local_ai_runtime_logs_clear: () => null,
    local_ai_runtime_catalog: () => demoRuntimeCatalog(),
    local_ai_start_model: (a) => {
      const id = a && a.id;
      const m = demoLocalAiModels().find((x) => x.id === id);
      if (!m) return Promise.reject("Model not found");
      demoLocalAiModels().forEach((model) => {
        model.runtimeStatus = model.id === id ? "ready" : "installed";
      });
      demoRuntimeTransition({
        isRunning: true,
        isStarting: false,
        startingModelId: null,
        failedModelId: null,
        error: null,
        port: 18318,
        modelId: id,
        currentModel: demoRuntimeModel(id),
        // Mirrors the Rust snapshot: the engine launched with these values.
        appliedSettings: { ...m.userSettings },
        state: { type: "Running", data: { port: 18318, model_id: id } },
      });
      return null;
    },
    local_ai_stop_runtime: () => {
      demoLocalAiModels().forEach((m) => { m.runtimeStatus = "installed"; });
      demoRuntimeStopped();
      return null;
    },
    local_ai_set_binary_path: (a) => {
      DEMO_LOCAL_AI_RUNTIME.binaryPath = (a && a.path) || null;
      return null;
    },
    local_ai_hf_search: (a) => demoHfSearch((a && a.query) || ""),
    local_ai_hf_avatars: () => ({}),
    local_ai_hf_model_details: (a) => demoHfDetails((a && (a.repoId || a.repo_id)) || ""),
    local_ai_download_start: (a) => demoStartDownload((a && a.request) || {}),
    local_ai_download_cancel: (a) => demoCancelDownload((a && (a.modelId || a.model_id)) || ""),
    local_ai_downloads_list: () => DEMO_LOCAL_AI_DOWNLOADS.slice(),
    local_ai_downloads_clear: () => {
      const before = DEMO_LOCAL_AI_DOWNLOADS.length;
      DEMO_LOCAL_AI_DOWNLOADS = DEMO_LOCAL_AI_DOWNLOADS.filter(
        (d) => d.status === "queued" || d.status === "downloading" || d.status === "paused"
      );
      return before - DEMO_LOCAL_AI_DOWNLOADS.length;
    },
    local_ai_import_file: (a) => demoImportFile((a && a.path) || ""),
    local_ai_estimate_memory: (a) => demoMemoryEstimate((a && a.params) || {}),
    open_url: null,
  });
  const entry = mocks[cmd];
  return Promise.resolve(typeof entry === "function" ? entry(args) : entry);
}

// Browser preview only: a mutable scheduler demo so the page actions work
// without Tauri (the real app answers from the Rust scheduler).
let DEMO_SCHEDULER = null;
let DEMO_BACKUP_LAST = null;
let DEMO_CODEX_PATH = "";
/// Browser preview: three days of gateway telemetry so the Usage screen has
/// something to aggregate without Tauri. The snapshot is generated once and
/// cached, so reloading the page keeps the numbers and clearing really empties
/// the screen.
let DEMO_USAGE = null;

function demoUsageClear() {
  const removed = DEMO_USAGE ? DEMO_USAGE.files : 0;
  DEMO_USAGE = { events: [], total: 0, files: 0, truncated: false };
  return { removed, usage: DEMO_USAGE };
}

function demoUsageSnapshot() {
  if (DEMO_USAGE) return DEMO_USAGE;
  const models = [
    { model: "gpt-6.2-sol", provider: "codex", auth: "codex-demo.json", weight: 5 },
    { model: "claude-sonnet-4.6", provider: "anthropic", auth: "claude-demo.json", weight: 3 },
    { model: "grok-4.7", provider: "opencode", auth: "opencode-demo.json", weight: 2 },
    { model: "gemini-3-pro", provider: "antigravity", auth: "antigravity-demo.json", weight: 2 },
  ];
  const events = [];
  const now = Date.now();
  let seed = 7;
  const next = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  for (let index = 0; index < 120; index += 1) {
    const pick = models[Math.floor(next() * models.length)];
    const at = new Date(now - Math.floor(next() * 3 * 24 * 3600 * 1000) - index * 60_000);
    const failed = next() < 0.06;
    const input = 400 + Math.floor(next() * 9000);
    const output = 60 + Math.floor(next() * 900);
    events.push({
      id: `${at.getTime()}|${pick.model}|${pick.provider}|${input}|${output}|${failed ? 500 : 200}`,
      at: at.toISOString(),
      model: pick.model,
      provider: pick.provider,
      auth: pick.auth,
      input,
      output,
      mode: next() < 0.5 ? "stream" : "buffer",
      status: failed ? 500 : 200,
    });
  }
  events.sort((a, b) => (a.at < b.at ? -1 : 1));
  DEMO_USAGE = { events, total: events.length, files: 3, truncated: false };
  return DEMO_USAGE;
}

function demoCodexStatus() {
  return {
    found: true,
    source: DEMO_CODEX_PATH ? "manual" : "auto",
    path: DEMO_CODEX_PATH || "C:\\Users\\you\\AppData\\Local\\Programs\\ChatGPT\\ChatGPT.exe",
    savedPath: DEMO_CODEX_PATH,
    savedPathValid: true,
    running: true,
  };
}
// Browser preview only: one demo run at a time, later requests wait in the
// queue — the same shape the Rust scheduler reports through `scheduler_queue`.
const DEMO_RUN_MS = 4000;
let DEMO_QUEUE = { queued: [], running: null, cancelling: false };
function demoScheduler() {
  // Keyed by language: the preview applies `?lang=` after the first load, so a
  // single cached table would keep the Russian demo text on an English board.
  const ru = (S && S.lang) !== "en";
  const lang = ru ? "ru" : "en";
  if (DEMO_SCHEDULER && DEMO_SCHEDULER.lang === lang) return DEMO_SCHEDULER;
  const now = Date.now() / 1000;
  const task = {
    id: "demo-task-1",
    name: ru ? "Ночной отчёт" : "Nightly report",
    prompt: ru ? "Собери отчёт по изменениям за сутки." : "Summarize the changes made in the last day.",
    model: "gpt-6.1-sol", reasoningEffort: null,
    scheduleKind: "cron", cronExpression: "0 9 * * 1-5", timeZone: null,
    intervalMinutes: 60, enabled: true, dailyTokenLimit: 150000,
    createdAt: now - 7200, nextRunAt: now + 1800, lastRunAt: now - 1800,
    lastStatus: "ok", lastError: null,
    lastResult: ru ? "Отчёт готов: 3 изменения, 2 предупреждения." : "Report ready: 3 changes, 2 warnings.",
    lastDurationMs: 4200, lastTokens: 1530,
  };
  DEMO_SCHEDULER = {
    lang,
    path: "C:\\Users\\you\\AppData\\Roaming\\MelonTools\\scheduler.json",
    tasks: [task],
    history: [
      { taskId: task.id, at: now - 1800, status: "ok", model: task.model, durationMs: 4200, tokens: 1530, result: task.lastResult, error: null },
      { taskId: task.id, at: now - 3600, status: "ok", model: "opencode/grok-4.7", durationMs: 3100, tokens: 820, result: "ok", error: null },
      { taskId: task.id, at: now - 5400, status: "ok", model: "claude-opus-5-5", durationMs: 2800, tokens: 380, result: "ok", error: null },
    ],
  };
  return DEMO_SCHEDULER;
}

/// History rows with the stable synthetic id the page uses to fetch a result
/// body; the Rust side derives the same shape from the entry content.
function demoHistoryRows() {
  return demoScheduler().history.map((entry) => ({
    id: `${entry.taskId}-${Math.round(entry.at)}`,
    taskId: entry.taskId,
    at: entry.at,
    status: entry.status,
    model: entry.model,
    durationMs: entry.durationMs,
    tokens: entry.tokens,
    hasError: !!entry.error,
  }));
}

function demoMarkRunning(id) {
  const task = demoScheduler().tasks.find((item) => item.id === id);
  if (task) task.lastStatus = "running";
}

// A started run resolves like the Rust command: after the batch finishes.
// A busy scheduler answers at once with `{status:"queued"}` instead.
function demoRunNow(id) {
  const demo = demoScheduler();
  if (!demo.tasks.some((task) => task.id === id)) return Promise.reject("задача не найдена");
  if (DEMO_QUEUE.running) {
    if (DEMO_QUEUE.queued.indexOf(id) < 0) DEMO_QUEUE.queued.push(id);
    return Promise.resolve({
      status: "queued", id, queued: DEMO_QUEUE.queued.slice(), running: DEMO_QUEUE.running,
    });
  }
  DEMO_QUEUE = { queued: [], running: id, cancelling: false };
  demoMarkRunning(id);
  return new Promise((resolve) => setTimeout(() => resolve(demoFinishRun(id)), DEMO_RUN_MS));
}

function demoFinishRun(id) {
  if (DEMO_QUEUE.running !== id) return null;
  const cancelled = DEMO_QUEUE.cancelling;
  const demo = demoScheduler();
  const task = demo.tasks.find((item) => item.id === id);
  if (task) {
    const at = Date.now() / 1000;
    task.lastRunAt = at;
    task.lastStatus = cancelled ? "cancelled" : "ok";
    task.lastError = cancelled ? "Cancelled by user" : null;
    task.lastDurationMs = cancelled ? null : DEMO_RUN_MS;
    task.lastTokens = cancelled ? null : 840;
    demo.history.unshift({
      taskId: id, at, status: task.lastStatus, model: task.model,
      durationMs: task.lastDurationMs, tokens: task.lastTokens,
      result: cancelled ? "" : "демо-результат", error: task.lastError,
    });
  }
  const next = cancelled ? null : DEMO_QUEUE.queued.shift();
  DEMO_QUEUE = { queued: DEMO_QUEUE.queued, running: next, cancelling: false };
  if (next) {
    demoMarkRunning(next);
    setTimeout(() => demoFinishRun(next), DEMO_RUN_MS);
  }
  return demo;
}


// Browser preview only: Local AI demo state and helpers
let DEMO_LOCAL_AI_MODELS = null;
let DEMO_LOCAL_AI_RUNTIME = {
  state: "Stopped",
  port: 18318,
  currentModel: null,
  modelId: null,
  internalToken: "demo-melon-local-token-uuid",
  isRunning: false,
  isStarting: false,
  startingModelId: null,
  failedModelId: null,
  error: null,
  binaryPath: "C:\\Users\\you\\AppData\\Local\\MelonTools\\runtime\\llama-server.exe",
  revision: 0,
  appliedSettings: null,
};
let DEMO_LOCAL_AI_DOWNLOADS = [];

// Mirrors `RuntimeStatusPayload`: `currentModel` is what the cards key off,
// `modelId` stays as the compatibility alias, and `revision` bumps on every
// lifecycle transition.
function demoRuntimeModel(id) {
  const model = demoLocalAiModels().find((x) => x.id === id);
  if (!model) return null;
  return {
    id: model.id,
    displayName: model.displayName,
    quantization: model.quantization,
    fileSize: model.fileSize,
    contextLength: model.contextLength,
  };
}

function demoRuntimeTransition(patch) {
  DEMO_LOCAL_AI_RUNTIME = {
    ...DEMO_LOCAL_AI_RUNTIME,
    ...patch,
    revision: (DEMO_LOCAL_AI_RUNTIME.revision || 0) + 1,
  };
}

function demoRuntimeStopped() {
  demoRuntimeTransition({
    isRunning: false,
    isStarting: false,
    startingModelId: null,
    failedModelId: null,
    error: null,
    modelId: null,
    currentModel: null,
    appliedSettings: null,
    state: "Stopped",
  });
}

// Browser preview only: a small slice of the GitHub release catalog.
function demoRuntimeCatalog() {
  return [
    {
      tag: "b12102",
      title: "b12102",
      publishedAt: "2026-11-04T09:12:53Z",
      variants: [
        {
          id: "cpu", label: "CPU (x64)", sizeBytes: 48930123,
          sha256: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
          url: "https://github.com/ggml-org/llama.cpp/releases/download/b12102/llama-b12102-bin-win-cpu-x64.zip",
        },
        {
          id: "vulkan", label: "Vulkan (x64)", sizeBytes: 51234567,
          sha256: "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210",
          url: "https://github.com/ggml-org/llama.cpp/releases/download/b12102/llama-b12102-bin-win-vulkan-x64.zip",
        },
      ],
    },
    {
      tag: "b12101",
      title: "b12101",
      publishedAt: "2026-11-04T08:30:00Z",
      variants: [
        {
          id: "cpu", label: "CPU (x64)", sizeBytes: 48900111,
          sha256: "1111111111111111111111111111111111111111111111111111111111111111",
          url: "https://github.com/ggml-org/llama.cpp/releases/download/b12101/llama-b12101-bin-win-cpu-x64.zip",
        },
      ],
    },
  ];
}

function demoLocalAiHardware() {
  return {
    osVersion: "Windows 11 Pro 23H2 (Build 22631)",
    architecture: "x86_64",
    modelsDir: "C:\\Users\\you\\AppData\\Local\\MelonTools\\models",
    cpuModel: "13th Gen Intel(R) Core(TM) i9-13900K",
    cpuCores: 24,
    totalRam: 34359738368,
    freeRam: 21474836480,
    gpuName: "NVIDIA GeForce RTX 4090",
    gpuDriver: "537.58",
    gpuHasUnifiedMemory: false,
    gpuRecommendedMaxWorkingSetSize: 25769803776,
    supportedBackends: ["cuda", "cpu"],
    recommendedBackend: "cuda",
    modelsDiskFreeSpace: 1099511627776,
    modelsDiskTotalSpace: 2199023255552,
  };
}

function demoLocalAiModels() {
  if (!DEMO_LOCAL_AI_MODELS) {
    DEMO_LOCAL_AI_MODELS = [
      {
        id: "qwen2.5-coder-7b-instruct-q4_k_m",
        displayName: "Qwen 2.5 Coder 7B Instruct (Q4_K_M)",
        provider: "Local AI",
        source: "huggingface",
        repoId: "Qwen/Qwen2.5-Coder-7B-Instruct-GGUF",
        revision: "main",
        files: ["qwen2.5-coder-7b-instruct-q4_k_m.gguf"],
        fileSize: 4680000000,
        quantization: "Q4_K_M",
        format: "gguf",
        contextLength: 32768,
        configuredContext: 8192,
        backend: "cuda",
        gpuOffload: 33,
        threads: 8,
        runtimeStatus: "stopped",
        capabilities: ["chat", "code", "tool_use"],
        installedAt: "2025-01-15T12:00:00Z",
        updatedAt: "2025-01-15T12:00:00Z",
        lastUsedAt: null,
        license: "Apache-2.0",
        checksum: null,
        userSettings: {
          contextLength: 8192,
          maxOutputTokens: 4096,
          temperature: 0.7,
          topP: 0.9,
          topK: 40,
          repeatPenalty: 1.1,
          seed: null,
          cpuThreads: 8,
          gpuOffloadLayers: 33,
          flashAttention: true,
          kvCacheType: "f16",
          batchSize: 512,
          chatTemplate: null,
          profile: "auto",
          reasoningEnabled: false,
        },
      },
    ];
  }
  return DEMO_LOCAL_AI_MODELS;
}

function demoHfSearch(query) {
  const q = String(query).toLowerCase();
  const presets = [
    {
      id: "Qwen/Qwen2.5-Coder-7B-Instruct-GGUF",
      author: "Qwen",
      description: "Qwen2.5-Coder is the code-specific version of Qwen2.5, pretrained on 5.5 trillion tokens.",
      downloads: 485200,
      likes: 2130,
      tags: ["code", "gguf", "qwen", "conversational"],
      lastModified: "2024-11-20T10:00:00Z",
    },
    {
      id: "bartowski/Llama-3.2-3B-Instruct-GGUF",
      author: "bartowski",
      description: "Llama-3.2-3B-Instruct quantized to GGUF format with multiple quant levels.",
      downloads: 320100,
      likes: 850,
      tags: ["llama", "llama-3.2", "gguf"],
      lastModified: "2024-10-15T08:30:00Z",
    },
    {
      id: "unsloth/DeepSeek-R1-Distill-Qwen-7B-GGUF",
      author: "unsloth",
      description: "DeepSeek R1 reasoning distilled into Qwen 2.5 7B model quantized to GGUF.",
      downloads: 890400,
      likes: 5400,
      tags: ["deepseek", "reasoning", "distill", "gguf"],
      lastModified: "2025-01-22T14:10:00Z",
    },
  ];
  return presets.filter((p) => !q || p.id.toLowerCase().includes(q) || p.description.toLowerCase().includes(q));
}

// Exactly the fields `HFGGUFFile` serializes: `name`, `size`, `downloadUrl`,
// `quantization`, `sha256`, `formattedSize`, `estimation`.
function demoHfFile(repoId, name, size, quantization) {
  const url = "https://huggingface.co/" + repoId + "/resolve/main/" + name;
  return {
    name: name,
    size: size,
    formattedSize: size,
    downloadUrl: url,
    quantization: quantization,
    sha256: null,
    estimation: demoMemoryEstimate({ weightsSize: size, contextLength: 8192 }),
  };
}

function demoHfDetails(repoId) {
  return {
    id: repoId || "Qwen/Qwen2.5-Coder-7B-Instruct-GGUF",
    author: (repoId || "").split("/")[0] || "Qwen",
    description: "High performance open code assistant model GGUF quantization repository.",
    downloads: 485200,
    likes: 2130,
    tags: ["gguf", "code"],
    license: "Apache-2.0",
    architecture: "qwen2",
    parameters: 7610000000,
    lastModified: "2026-11-04T10:00:00Z",
    readme: "# Model card\n\nOpen-weight code assistant for local inference.\n\n## Quantizations\n\n| Quant | Size | Notes |\n| --- | --- | --- |\n| Q4_K_M | 4.36 GiB | Balanced |\n| Q5_K_M | 5.06 GiB | Higher quality |\n| Q8_0 | 7.54 GiB | Larger |\n\n```python\nprint(\"Hello from local AI\")\n```\n\n[View on Hugging Face](https://huggingface.co/)",
    ggufFiles: [
      demoHfFile(repoId, "qwen2.5-coder-7b-instruct-q4_k_m.gguf", 4680000000, "Q4_K_M"),
      demoHfFile(repoId, "qwen2.5-coder-7b-instruct-q5_k_m.gguf", 5430000000, "Q5_K_M"),
      demoHfFile(repoId, "qwen2.5-coder-7b-instruct-q8_0.gguf", 8100000000, "Q8_0"),
    ],
  };
}

function demoStartDownload(request) {
  const filename = request.filename || "model.gguf";
  const repoId = request.repoId || "";
  const modelId = "local/" + (repoId.split("/").pop() || "model").toLowerCase() + "-" +
    filename.replace(/\.gguf$/i, "").toLowerCase();
  const total = 4680000000;
  const downloaded = 1250000000;
  const speed = 25000000;
  const item = {
    modelId: modelId,
    repoId: repoId,
    filename: filename,
    bytesDownloaded: downloaded,
    totalBytes: total,
    progress: downloaded / total,
    speedBytesPerSec: speed,
    speedFormatted: "23.8 MB/s",
    etaSeconds: Math.round((total - downloaded) / speed),
    status: "downloading",
    error: null,
  };
  DEMO_LOCAL_AI_DOWNLOADS = DEMO_LOCAL_AI_DOWNLOADS.filter((d) => d.modelId !== modelId);
  DEMO_LOCAL_AI_DOWNLOADS.push(item);
  return modelId;
}

function demoCancelDownload(modelId) {
  const item = DEMO_LOCAL_AI_DOWNLOADS.find((d) => d.modelId === modelId);
  if (item) {
    item.status = "canceled";
    item.speedBytesPerSec = 0;
    item.speedFormatted = "";
    item.etaSeconds = null;
  }
  return null;
}

function demoImportFile(path) {
  const filename = path.split(/[\\/]/).pop() || "imported-model.gguf";
  const id = filename.replace(/\.gguf$/i, "").toLowerCase();
  const model = {
    id: id,
    displayName: filename,
    provider: "Local AI",
    source: "imported",
    repoId: null,
    revision: null,
    files: [filename],
    fileSize: 4200000000,
    quantization: "Q4_K_M",
    format: "gguf",
    contextLength: 8192,
    configuredContext: 8192,
    backend: "cuda",
    gpuOffload: null,
    threads: null,
    runtimeStatus: "stopped",
    capabilities: ["chat", "code"],
    installedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    lastUsedAt: null,
    license: null,
    checksum: null,
    userSettings: {
      contextLength: 8192,
      maxOutputTokens: 4096,
      temperature: 0.7,
      topP: 0.9,
      topK: 40,
      repeatPenalty: 1.1,
      seed: null,
      cpuThreads: null,
      gpuOffloadLayers: null,
      flashAttention: true,
      kvCacheType: "f16",
      batchSize: 512,
      chatTemplate: null,
      profile: "auto",
      reasoningEnabled: false,
    },
  };
  demoLocalAiModels().push(model);
  return model;
}

// Mirrors `MemoryEstimation`: `totalBytes` is the total required, and the
// KV cache follows 2 * layers * kv_heads * head_dim * context * bytes.
function demoMemoryEstimate(params) {
  const weights = (params && params.weightsSize) || 4500000000;
  const ctx = (params && params.contextLength) || 8192;
  const kvType = (params && params.kvCacheType) || "f16";
  const bytesPerElement = kvType === "q8_0" ? 1.0625 : kvType === "q4_0" ? 0.5625 : 2;
  const kv = Math.round(2 * 28 * 8 * 128 * ctx * bytesPerElement);
  const compute = 512 * 1024 * 1024;
  const os = 2 * 1024 * 1024 * 1024;
  const total = weights + kv + compute + os;
  const available = 34359738368;
  const fits = total <= available;
  return {
    weightsBytes: weights,
    kvCacheBytes: kv,
    computeBuffersBytes: compute,
    osReserveBytes: os,
    totalBytes: total,
    availableBytes: available,
    fitsInMemory: fits,
    confidence: params && params.modelId ? "metadata" : "heuristic",
    recommendation: fits ? "Recommended" : "High memory usage",
    warning: null,
  };
}

// Test chat protocol helpers. Counts reported tokens, never SSE chunks as
// tokens, and never substitutes the model's scratchpad for a final answer.
function localAiTestStats() {
  return { promptTokens: null, completionTokens: null, tokensPerSec: null,
    promptPerSec: null, promptMs: null, generationMs: null, firstTokenMs: null, elapsed: 0 };
}

function localAiTestNote(tm, parsed, startedAt) {
  const choice = parsed.choices && parsed.choices[0];
  const delta = (choice && (choice.delta || choice.message)) || {};
  if (typeof delta.content === "string") tm.rawResponse = (tm.rawResponse || "") + delta.content;
  if (delta.reasoning_content || delta.reasoning) tm.hadReasoning = true;
  // Some templates put <think> in content rather than reasoning_content.
  const raw = tm.rawResponse || "";
  tm.response = raw.replace(/<think\b[^>]*>[\s\S]*?(?:<\/think>|$)/gi, "")
    // A tag split across SSE events must not flash a partial scratchpad tag.
    .replace(/<(?:t(?:h(?:i(?:n(?:k)?)?)?)?)?$/i, "");
  if (tm.response.trim() && tm.stats.firstTokenMs == null) tm.stats.firstTokenMs = performance.now() - startedAt;
  if (raw !== tm.response) tm.hadReasoning = true;
  tm.truncated = tm.truncated || !!(choice && choice.finish_reason === "length");
  const usage = parsed.usage || {};
  const timings = parsed.timings || {};
  const pick = (...values) => values.find((value) => typeof value === "number" && Number.isFinite(value) && value >= 0);
  for (const [key, values] of Object.entries({
    promptTokens: [usage.prompt_tokens, timings.prompt_n],
    completionTokens: [usage.completion_tokens, timings.predicted_n],
    tokensPerSec: [timings.predicted_per_second], promptPerSec: [timings.prompt_per_second],
    promptMs: [timings.prompt_ms], generationMs: [timings.predicted_ms],
  })) {
    const value = pick(...values);
    if (value !== undefined) tm.stats[key] = value;
  }
  tm.stats.elapsed = (performance.now() - startedAt) / 1000;
}

function localAiTestError(status, body, token) {
  let detail = body;
  try {
    const json = JSON.parse(body);
    detail = json.error && (json.error.message || json.error) || json.message || body;
  } catch (_) {}
  detail = String(detail);
  if (token) detail = detail.split(token).join("<redacted>");
  detail = detail.replace(/\b(?:sk-|hf_)[A-Za-z0-9_.-]+\b/g, "<redacted>").slice(0, 600);
  return new Error(`HTTP ${status}: ${detail}`);
}

async function localAiTestRequest({ runtime, settings, gateway, body, signal, onChunk }) {
  const port = gateway ? settings.port : runtime.port;
  const token = gateway ? settings.apiKey : runtime.internalToken;
  if (!port || !token) throw new Error("Local AI endpoint is not ready");
  if (gateway) {
    const alias = body.model.startsWith("local/") ? body.model : `local/${body.model}`;
    let ready = false;
    for (let attempt = 0; attempt < 20; attempt++) {
      if (signal && signal.aborted) throw new Error("Cancelled");
      const models = await fetch(`http://127.0.0.1:${port}/v1/models`, {
        signal, headers: { Authorization: `Bearer ${token}` },
      });
      if (!models.ok) throw localAiTestError(models.status, await models.text(), token);
      const catalogue = await models.json();
      if ((catalogue.data || []).some((model) => model.id === alias)) { ready = true; break; }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    if (!ready) throw new Error(t("localAiGatewayNotPublished"));
    body = Object.assign({}, body, { model: alias });
  }
  const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: "POST", signal,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw localAiTestError(response.status, await response.text(), token);
  if (!body.stream) return response.json();
  if (!response.body) throw new Error("Empty response stream");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let finished = false;
  const line = (text) => {
    if (!text.startsWith("data:")) return;
    const data = text.slice(5).trim();
    if (data === "[DONE]") { finished = true; return; }
    if (data) {
      const parsed = JSON.parse(data);
      if (parsed.error) throw localAiTestError(200, data, token);
      onChunk(parsed);
    }
  };
  try {
    while (!finished) {
      const { value, done } = await reader.read();
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop();
      for (const text of lines) { line(text); if (finished) break; }
      if (done) { if (buffer && !finished) line(buffer); break; }
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

const api = {
  localAi: {
    testRequest: localAiTestRequest,
    hardwareInfo: () => inv("local_ai_hardware_info"),
    modelsList: () => inv("local_ai_models_list"),
    registryHealth: () => inv("local_ai_registry_health"),
    registryRecover: () => inv("local_ai_registry_recover"),
    modelGet: (id) => inv("local_ai_model_get", { id }),
    saveSettings: (id, settings) => inv("local_ai_model_save_settings", { id, settings }),
    deleteModel: (id) => inv("local_ai_model_delete", { id }),
    runtimeStatus: () => inv("local_ai_runtime_status"),
    runtimeMetrics: () => inv("local_ai_runtime_metrics"),
    apiCatalogue: () => inv("local_ai_api_catalogue"),
    runtimeLogs: (maxLines) => inv("local_ai_runtime_logs", { maxLines }),
    clearRuntimeLogs: () => inv("local_ai_runtime_logs_clear"),
    runtimeInstall: (url, sha256) => inv("local_ai_runtime_install", { url, sha256 }),
    runtimeCatalog: () => inv("local_ai_runtime_catalog"),
    runtimeInstallStatus: () => inv("local_ai_runtime_install_status"),
    runtimeInstallCancel: () => inv("local_ai_runtime_install_cancel"),
    migrationReport: () => inv("local_ai_migration_report"),
    startModel: (id) => inv("local_ai_start_model", { id }),
    stopRuntime: () => inv("local_ai_stop_runtime"),
    setBinaryPath: (path) => inv("local_ai_set_binary_path", { path }),
    hfSearch: (query, limit, token, sort = "trendingScore", offset = 0) => inv("local_ai_hf_search", { query, limit, token, sort, offset }),
    hfModelDetails: (repoId, token) => inv("local_ai_hf_model_details", { repoId, token }),
    hfAvatars: (owners) => inv("local_ai_hf_avatars", { owners }),
    // One typed request object: the previous positional signature dropped the
    // SHA-256 that `DownloadRequest` expects, so LFS digests were never checked.
    downloadStart: (request) => inv("local_ai_download_start", { request }),
    downloadCancel: (modelId) => inv("local_ai_download_cancel", { modelId }),
    downloadsList: () => inv("local_ai_downloads_list"),
    downloadsClear: () => inv("local_ai_downloads_clear"),
    importFile: (path) => inv("local_ai_import_file", { path }),
    estimateMemory: (params) => inv("local_ai_estimate_memory", { params }),
    hfTokenSet: (token) => inv("local_ai_hf_token_set", { token }),
    hfTokenStatus: () => inv("local_ai_hf_token_status"),
    hfTokenClear: () => inv("local_ai_hf_token_clear"),
  },
};
if (typeof window !== "undefined") {
  window.api = api;
}

// ---------- Agents (browser preview) ----------

let demoAgentStore = null;

function demoAgentsSeed() {
  const rows = [
    ["codex", "Codex CLI", "agentCodexSub", "terminal", "~/.codex/config.toml", false, null, "agentCodexNote", "connected"],
    ["claude", "Claude Code", "agentClaudeSub", "terminal", "~/.claude/settings.json", false, null, "agentClaudeNote", "ready"],
    ["gemini", "Gemini CLI", "agentGeminiSub", "terminal", "~/.gemini/.env", false, null, "agentGeminiNote", "notDetected"],
    ["opencode", "OpenCode", "agentOpencodeSub", "terminal", "~/.config/opencode/opencode.json", false, null, "agentOpencodeNote", "connected"],
    ["crush", "Crush", "agentCrushSub", "terminal", "~/.config/crush/crush.json", false, null, "agentCrushNote", "notDetected"],
    ["aider", "Aider", "agentAiderSub", "terminal", null, true, "OPENAI_API_BASE", "agentAiderNote", "manual"],
    ["continue", "Continue", "agentContinueSub", "editors", "~/.continue/config.json", false, null, "agentContinueNote", "ready"],
    ["cursor", "Cursor", "agentCursorSub", "editors", null, true, "OPENAI_BASE_URL", "agentCursorNote", "manual"],
    ["cline", "Cline", "agentClineSub", "editors", null, true, "OPENAI_BASE_URL", "agentClineNote", "manual"],
    ["openwebui", "Open WebUI", "agentOpenwebuiSub", "desktop", null, true, "OPENAI_API_BASE_URL", "agentOpenwebuiNote", "manual"],
    ["cherry", "Cherry Studio", "agentCherrySub", "desktop", null, true, "OPENAI_BASE_URL", "agentCherryNote", "manual"],
  ];
  const restarts = {
    codex: "agentRestartCodex", claude: "agentRestartClaude", gemini: "agentRestartGemini",
    opencode: "agentRestartOpencode", crush: "agentRestartCrush", continue: "agentRestartContinue",
  };
  const installs = {
    codex: "npm install -g @openai/codex", claude: "npm install -g @anthropic-ai/claude-code",
    gemini: "npm install -g @google/gemini-cli", opencode: "npm install -g opencode-ai",
    crush: "go install github.com/charmbracelet/crush@latest",
  };
  return rows.map(([id, title, subtitleKey, group, configPath, manual, manualKey, noteKey, status]) => ({
    id, title, subtitleKey, group, configPath, managed: !manual, manualKey, noteKey, status, custom: false,
    restartHint: restarts[id] || null,
    installCommand: installs[id] || null,
    applied: status === "connected"
      ? { agentId: id, appliedAt: "2026-11-20T12:00:00Z", configPath: configPath || "", backupPath: null, createdFile: false, model: "gpt-6.2-sol" }
      : null,
  }));
}

function demoAgentsState() {
  if (!demoAgentStore) {
    const agents = demoAgentsSeed();
    demoAgentStore = {
      agents,
      applications: agents.filter((agent) => agent.applied).reduce((map, agent) => {
        map[agent.id] = agent.applied;
        return map;
      }, {}),
      customAgents: [{
        id: "custom-demo", title: "My Agent", configPath: "~/.myagent/config.json", format: "json",
        baseUrlKey: "base_url", apiKeyKey: "api_key", modelKey: "model", note: "",
      }],
      backups: [{ agentId: "codex", path: "C:\\Users\\demo\\AppData\\Roaming\\MelonTools\\agent-backups\\codex-20261120-120000.bak", appliedAt: "2026-11-20T12:00:00Z" }],
      baseUrl: "http://127.0.0.1:18317/v1",
      apiKey: (S.settings && S.settings.apiKey) || "sk-melon-demo",
      backupDirectory: "C:\\Users\\demo\\AppData\\Roaming\\MelonTools\\agent-backups",
    };
    syncDemoCustomAgent();
  }
  return demoAgentStore;
}

function syncDemoCustomAgent() {
  const store = demoAgentStore;
  if (!store) return;
  const existing = store.agents.find((agent) => agent.custom);
  if (existing) store.agents = store.agents.filter((agent) => !agent.custom);
  store.customAgents.forEach((custom) => {
    store.agents.push({
      id: custom.id, title: custom.title, subtitleKey: "agentCustomSub", group: "custom",
      configPath: custom.configPath, managed: true, manualKey: null, noteKey: "agentCustomNote",
      status: store.applications[custom.id] ? "connected" : "ready", custom: true,
      applied: store.applications[custom.id] || null,
    });
  });
}

function demoAgentApply(id, model) {
  const store = demoAgentsState();
  const agent = store.agents.find((entry) => entry.id === id);
  if (agent && !agent.managed) throw new Error("manualAgent");
  const stamp = new Date().toISOString().replace(/\.\d+Z$/, "Z");
  store.applications[id] = { agentId: id, appliedAt: stamp, configPath: (agent && agent.configPath) || "", backupPath: null, createdFile: false, model: model || "gpt-6.2-sol" };
  if (agent) {
    agent.status = "connected";
    agent.applied = store.applications[id];
  }
  return store;
}

function demoAgentRevert(id) {
  const store = demoAgentsState();
  delete store.applications[id];
  const agent = store.agents.find((entry) => entry.id === id);
  if (agent) {
    agent.applied = null;
    agent.status = agent.managed ? "ready" : "manual";
  }
  return store;
}

function demoCustomAgentSave(input) {
  const store = demoAgentsState();
  const payload = Object.assign({}, input || {});
  if (!payload.id) payload.id = "custom-" + Math.random().toString(36).slice(2, 8);
  const index = store.customAgents.findIndex((entry) => entry.id === payload.id);
  if (index >= 0) store.customAgents[index] = payload;
  else store.customAgents.push(payload);
  syncDemoCustomAgent();
  return store;
}

function demoCustomAgentRemove(id) {
  const store = demoAgentsState();
  delete store.applications[id];
  store.customAgents = store.customAgents.filter((entry) => entry.id !== id);
  syncDemoCustomAgent();
  return store;
}

// Model groups: the demo keeps one group so the routing card is never empty.
let demoRoutingGroupStore = null;

const DEMO_ROUTING_SOURCES = [
  {
    id: "opencode",
    title: "OpenCode",
    models: [
      { id: "gpt-5", title: "gpt-5" },
      { id: "claude-sonnet-4-6", title: "claude-sonnet-4-6" },
      { id: "deepseek-v4-pro", title: "deepseek-v4-pro" },
    ],
  },
  {
    id: "openrouter",
    title: "OpenRouter",
    models: [
      { id: "openai/gpt-4o", title: "openai/gpt-4o" },
      { id: "anthropic/claude-sonnet-4.6", title: "anthropic/claude-sonnet-4.6" },
    ],
  },
  {
    id: "zai",
    title: "Z.ai",
    models: [{ id: "glm-5.3", title: "glm-5.3" }],
  },
];

function demoRoutingGroups() {
  if (!demoRoutingGroupStore) {
    demoRoutingGroupStore = [
      {
        id: "group-demo",
        alias: "smart",
        note: "",
        enabled: true,
        members: [
          { sourceId: "opencode", modelId: "gpt-5" },
          { sourceId: "openrouter", modelId: "openai/gpt-4o" },
        ],
      },
    ];
  }
  return {
    groups: demoRoutingGroupStore,
    sources: DEMO_ROUTING_SOURCES,
    path: "%APPDATA%\\MelonTools\\routing-groups.json",
  };
}

function demoGroupAlias(value) {
  return String(value || "").trim().toLowerCase().replace(/\s+/g, "-");
}

function demoRoutingGroupSave(input) {
  const store = demoRoutingGroups();
  const payload = Object.assign({}, input || {});
  payload.alias = demoGroupAlias(payload.alias);
  payload.members = Array.isArray(payload.members) ? payload.members : [];
  if (!payload.alias) throw new Error("aliasEmpty");
  if (!payload.members.length) throw new Error("membersEmpty");
  if (!payload.id) payload.id = "group-" + Math.random().toString(36).slice(2, 8);
  const index = store.groups.findIndex((entry) => entry.id === payload.id);
  if (index >= 0) store.groups[index] = payload;
  else store.groups.push(payload);
  return { groups: store.groups };
}

function demoRoutingGroupDelete(id) {
  const store = demoRoutingGroups();
  store.groups = store.groups.filter((entry) => entry.id !== id);
  return { groups: store.groups };
}

function demoRoutingGroupToggle(id, enabled) {
  const store = demoRoutingGroups();
  const group = store.groups.find((entry) => entry.id === id);
  if (group) group.enabled = enabled;
  return { groups: store.groups };
}
