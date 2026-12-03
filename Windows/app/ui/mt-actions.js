// Melon Tools — user actions (W6). Loaded before app.js; helpers and page
// renderers are global classic-script bindings available when a method runs.

/// The stored Hugging Face token lives in the backend (DPAPI on Windows), so
/// the UI only knows the `__stored__` marker. Send `null` in that case and let
/// the Rust side use the stored secret.
function hfTokenArg() {
  const token = S && S.localAi ? S.localAi.hfToken : "";
  return token && token !== "__stored__" ? token : null;
}

/// The backend reports engine problems in English; the Local AI page is
/// localized. Keep the technical detail, but lead with an actionable sentence.
function localAiStartErrorText(error) {
  const text = errorText(error);
  if (/llama-server executable not found/i.test(text)) return t("localAiEngineMissing");
  if (/Cannot list the official llama\.cpp builds/i.test(text)) {
    return `${t("localAiEngineCatalogFailed")} ${text}`;
  }
  if (/runtime download (failed|timed out)|Runtime download/i.test(text)) {
    return `${t("localAiEngineDownloadFailed")} ${text}`;
  }
  return text;
}

/// Replaces the Console rows in place instead of rebuilding the whole page.
/// A reader who scrolled up keeps the exact position; a reader who is at the
/// bottom follows new output.
function updateRuntimeLogBox() {
  const box = document.getElementById("local-ai-logs");
  if (!box) return false;
  const distance = box.scrollHeight - box.scrollTop - box.clientHeight;
  const wasAtBottom = distance <= 24;
  const previousTop = box.scrollTop;
  const logs = S.localAi.logs || [];
  box.innerHTML = logs.length === 0
    ? `<span class="muted">${esc(t("localAiConsoleEmpty"))}</span>`
    : logs.map((line) => `<div>${esc(line)}</div>`).join("");
  box.scrollTop = wasAtBottom ? box.scrollHeight : previousTop;
  return true;
}

/// Loads the newest 500 lines of `llama-server.log` and refreshes the Console.
async function loadRuntimeLogs() {
  try {
    const logs = await window.api.localAi.runtimeLogs(500);
    const next = Array.isArray(logs) ? logs : [];
    S.localAi.logs = next;
    S.localAi.logsSignature = JSON.stringify(next);
    updateRuntimeLogBox();
  } catch (e) {
    // The backend logs section keeps its last good content on a read error.
  }
}

/// The presets are the same numbers as the macOS sheet, so "Max speed" means
/// one thing across both apps. Only values the engine actually reads are here:
/// `auto` restores the balanced defaults instead of leaving stale numbers.
const LOCAL_AI_PROFILE_PRESETS = {
  auto: { contextLength: 8192, gpuOffloadLayers: 999, flashAttention: true, kvCacheType: "f16" },
  performance: { contextLength: 16384, gpuOffloadLayers: 999, flashAttention: true, kvCacheType: "f16" },
  balanced: { contextLength: 8192, gpuOffloadLayers: 999, flashAttention: true, kvCacheType: "f16" },
  memory_saver: { contextLength: 4096, gpuOffloadLayers: 32, flashAttention: true, kvCacheType: "q4_0" },
};

/// `custom` is derived, not stored: the select must stop claiming a preset as
/// soon as one of its four numbers no longer matches, otherwise Save would
/// persist `performance` with a hand-edited 2048-token context.
///
/// `auto` and `balanced` describe the same numbers, so `current` breaks the tie
/// — without it, picking "Auto" and saving would silently relabel the row as
/// "Max quality".
function localAiProfileForSettings(settings, current) {
  const s = settings || {};
  const matches = (id) => {
    const preset = LOCAL_AI_PROFILE_PRESETS[id];
    if (!preset) return false;
    const layers = s.gpuOffloadLayers == null ? 999 : Number(s.gpuOffloadLayers);
    return Number(s.contextLength) === preset.contextLength
      && layers === preset.gpuOffloadLayers
      && (s.kvCacheType || "f16") === preset.kvCacheType
      && !!s.flashAttention === preset.flashAttention;
  };
  // `custom` is a deliberate choice: keep it until another preset is picked,
  // otherwise a hand-edited number would make the select jump back on every
  // repaint.
  if (current === "custom") return "custom";
  if (current && matches(current)) return current;
  for (const id of ["performance", "memory_saver", "balanced", "auto"]) {
    if (matches(id)) return id;
  }
  return "custom";
}

function customNormalizedBase(raw) {
  return String(raw || "").trim().replace(/\/+$/, "");
}

function customBaseProblem(raw) {
  const value = customNormalizedBase(raw);
  if (!value) return t("customBaseRequired");
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return t("customBaseInvalid");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return t("customBaseInvalid");
  if (!parsed.hostname) return t("customBaseInvalid");
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return t("customBaseInvalid");
  return null;
}

/// Mirrors the Rust validation so the sheet can explain the problem before an
/// IPC round trip. The backend repeats every check defensively.
function customProviderProblem(draft, providers) {
  const id = String(draft.id || "").trim();
  if (!id) return t("customIdRequired");
  if (!/^[a-z][a-z0-9-]{1,31}$/.test(id)) return t("customIdInvalid");
  if (CUSTOM_RESERVED_IDS.includes(id)) return t("customIdReserved");
  if ((providers || []).some((provider) => provider.id === id && provider.id !== draft.editing)) {
    return t("customIdDuplicate");
  }
  if (!String(draft.name || "").trim()) return t("customNameRequired");
  const baseProblem = customBaseProblem(draft.baseUrl);
  if (baseProblem) return baseProblem;
  if (!CUSTOM_PROTOCOLS.some((protocol) => protocol.id === draft.protocol)) return t("customProtocolInvalid");
  if (!String(draft.apiKey || "").trim()) return t("customKeyRequired");
  const models = draft.models || [];
  if (!models.some((model) => model.enabled !== false && String(model.id || "").trim())) {
    return t("customAtLeastOneModel");
  }
  const seen = new Set();
  for (const model of models) {
    const modelId = String(model.id || "").trim();
    if (!modelId) {
      if (model.enabled !== false) return t("customModelIdRequired");
      continue;
    }
    if (seen.has(modelId)) return fmt(t("customModelDuplicate"), { id: modelId });
    seen.add(modelId);
  }
  return null;
}

/// Model groups are saved by routing_group_save and reach the engine through
/// a separate gateway_sync. The two steps fail independently: a saved group
/// survives a failed apply, and the error stays on the card until a later sync
/// succeeds. Returns the failure text, or null when the change was applied.
async function applyRoutingGroups() {
  try {
    await inv("gateway_sync");
    S.routingGroupApplyError = null;
    return null;
  } catch (error) {
    S.routingGroupApplyError = errorText(error);
    return S.routingGroupApplyError;
  }
}

const A = {
  dismissGatewayConfigWarning() {
    S.gatewayConfigWarning = null;
    render();
  },

  go(section) {
    S.section = section;
    sectionLoads(section);
    render();
  },

  // Both actions go through dismissOnboarding(): the flag is written, the
  // node is dropped and the page scroll comes back. Only the two navigation
  // actions re-render the page.
  onboardingGo(section) {
    dismissOnboarding();
    if (section === "api") {
      S.section = "api";
      sectionLoads("api");
      return render();
    }
    S.section = section;
    sectionLoads(section);
    render();
  },

  /// Loads the recorded gateway telemetry once per session; the Usage screen
  /// owns its own refresh so a status tick never re-reads every JSONL file.
  // ---------- Routing tuning ----------

  /// One round trip for the three engine fields: the settings object is
  /// patched locally and the whole tuning is re-sent, so a fast second click
  /// cannot leave the backend half-updated.
  async routingTuning(patch) {
    const settings = Object.assign({}, S.settings || {});
    Object.assign(settings, patch);
    S.settings = settings;
    try {
      const result = await inv("set_routing_tuning", {
        affinity: settings.sessionAffinity !== false,
        affinityTtl: Number(settings.sessionAffinityTtl) || 7200,
        retry: Number(settings.requestRetry) || 0,
        cooldown: Number(settings.transientCooldown) || 0,
      });
      if (!result || !result.configWarning) toast(t("routingApplied"));
    } catch (error) {
      toast(errorText(error), true);
    }
    render();
  },

  affinityToggle(el) {
    A.routingTuning({ sessionAffinity: !!el.checked });
  },

  affinityTtl(el) {
    A.routingTuning({ sessionAffinityTtl: Number(el.value) || 7200 });
  },

  requestRetry(el) {
    const value = Math.max(0, Math.min(5, Number(el.value) || 0));
    A.routingTuning({ requestRetry: value });
  },

  transientCooldown(el) {
    const value = Math.max(0, Math.min(600, Number(el.value) || 0));
    A.routingTuning({ transientCooldown: value });
  },

  // ---------- Model groups ----------

  async routingGroupsLoad(force) {
    if (S.routingGroupLoaded && !force) return;
    try {
      const snapshot = await inv("routing_groups");
      const next = snapshot && typeof snapshot === "object" ? snapshot : { groups: [], sources: [] };
      S.routingGroups = next;
      // A broken routing-groups.json comes back as a snapshot with a read
      // error and an empty list; showing only the list would claim the user
      // has no groups when the file could not be read.
      S.routingGroupError = next.error ? errorText(next.error) : null;
      S.routingGroupLoaded = true;
    } catch (error) {
      toast(errorText(error), true);
    }
    if (S.section === "routing") render();
  },

  routingGroupsRetry() {
    return A.routingGroupsLoad(true);
  },

  groupNew() {
    S.routingGroupDraft = { id: "", alias: "", note: "", enabled: true, members: [] };
    render();
  },

  groupEdit(id) {
    const groups = (S.routingGroups && S.routingGroups.groups) || [];
    const group = groups.find((entry) => entry.id === id);
    if (!group) return;
    S.routingGroupDraft = {
      id: group.id,
      alias: group.alias,
      note: group.note || "",
      enabled: group.enabled !== false,
      members: (group.members || []).map((member) => Object.assign({}, member)),
    };
    render();
  },

  groupClose() {
    S.routingGroupDraft = null;
    render();
  },

  /// Checkbox in the editor: the visible alias and note are read back before
  /// the list re-renders, otherwise typing would be lost on every click.
  groupMember(el) {
    const draft = S.routingGroupDraft;
    if (!draft) return;
    const aliasInput = document.getElementById("group-alias");
    const noteInput = document.getElementById("group-note");
    if (aliasInput) draft.alias = aliasInput.value;
    if (noteInput) draft.note = noteInput.value;
    const source = el.dataset.source || "";
    const model = el.dataset.model || "";
    const members = Array.isArray(draft.members) ? draft.members : [];
    const index = members.findIndex((member) => member.sourceId === source && member.modelId === model);
    if (el.checked && index < 0) members.push({ sourceId: source, modelId: model });
    if (!el.checked && index >= 0) members.splice(index, 1);
    draft.members = members;
    render();
  },

  async groupToggle(el) {
    const id = el.dataset.id || "";
    const wanted = !!el.checked;
    el.disabled = true;
    try {
      const result = await inv("routing_group_toggle", { id, enabled: wanted });
      if (result && Array.isArray(result.groups) && S.routingGroups) S.routingGroups.groups = result.groups;
      // The switch is saved at this point. A failed gateway_sync must not
      // roll it back: that would show the previous state while the file keeps
      // the new one.
      const failure = await applyRoutingGroups();
      if (failure) toast(`${t("groupSaved")}. ${fmt(t("groupApplyFailed"), { error: failure })}`, true);
      render();
    } catch (error) {
      toast(errorText(error), true);
      el.checked = !wanted;
    } finally {
      el.disabled = false;
    }
  },

  async groupSave() {
    const draft = S.routingGroupDraft;
    if (!draft) return;
    const aliasInput = document.getElementById("group-alias");
    const noteInput = document.getElementById("group-note");
    const alias = (aliasInput ? aliasInput.value : draft.alias || "").trim();
    const note = (noteInput ? noteInput.value : draft.note || "").trim();
    if (!alias) {
      toast(t("groupErrAliasEmpty"), true);
      return;
    }
    if (!Array.isArray(draft.members) || !draft.members.length) {
      toast(t("groupErrMembersEmpty"), true);
      return;
    }
    // Keep what the user typed: a failed save re-renders the editor from the
    // draft, and the inputs are not read back by the renderer.
    draft.alias = alias;
    draft.note = note;
    S.busy.group = true;
    render();
    try {
      const payload = {
        id: draft.id || "",
        alias,
        note,
        enabled: draft.enabled !== false,
        members: draft.members,
      };
      const result = await inv("routing_group_save", { group: payload });
      if (result && Array.isArray(result.groups) && S.routingGroups) S.routingGroups.groups = result.groups;
      // Saved. Close the editor before applying, so a sync failure leaves
      // the saved group visible instead of a stale draft.
      S.routingGroupDraft = null;
      const failure = await applyRoutingGroups();
      if (failure) toast(`${t("groupSaved")}. ${fmt(t("groupApplyFailed"), { error: failure })}`, true);
      else toast(t("groupSaved"));
    } catch (error) {
      const code = String(errorText(error));
      const known = ["aliasEmpty", "aliasChars", "aliasDuplicate", "aliasTooLong", "membersEmpty"].find((key) => code.includes(key));
      toast(known ? t(`groupErr${known.charAt(0).toUpperCase()}${known.slice(1)}`) : code, true);
    } finally {
      S.busy.group = false;
      render();
    }
  },

  async groupDelete(id) {
    const groups = (S.routingGroups && S.routingGroups.groups) || [];
    const group = groups.find((entry) => entry.id === id);
    if (!group) return;
    if (!window.confirm(fmt(t("groupDeleteConfirm"), { name: group.alias }))) return;
    try {
      const result = await inv("routing_group_delete", { id });
      if (result && Array.isArray(result.groups) && S.routingGroups) S.routingGroups.groups = result.groups;
      const failure = await applyRoutingGroups();
      if (failure) toast(`${t("groupDeleted")}. ${fmt(t("groupApplyFailed"), { error: failure })}`, true);
      else toast(t("groupDeleted"));
    } catch (error) {
      toast(errorText(error), true);
    }
    render();
  },

  // ---------- Agents ----------

  async agentsLoad(force) {
    if (S.agentLoaded && !force) return;
    try {
      S.agents = await inv("agents_state");
      S.agentLoaded = true;
    } catch (error) {
      toast(errorText(error), true);
    }
    render();
  },

  agentSearch(value) {
    S.agentQuery = value || "";
    const board = document.getElementById("agents-board");
    if (board) board.innerHTML = agentsBoard();
    const input = document.getElementById("agent-search");
    if (input) searchClearSync(input, S.agentQuery);
  },

  agentClearSearch() {
    S.agentQuery = "";
    const input = document.getElementById("agent-search");
    if (input) input.value = "";
    this.agentSearch("");
  },

  agentGroupFilter(group) {
    S.agentGroup = group || "all";
    render();
  },

  agentSelect(id) {
    const store = S.agents || {};
    const agent = (store.agents || []).find((entry) => entry.id === id);
    if (!agent) return;
    S.agentSelected = id;
    const applied = store.applications && store.applications[id];
    S.agentModel = (applied && applied.model) || "";
    S.agentEffort = (applied && applied.effort) || "";
    S.agentRevealKey = false;
    render();
  },

  agentClose() {
    S.agentSelected = null;
    render();
  },

  agentAdd() {
    S.agentSelected = null;
    S.agentDraft = { title: "", configPath: "~/", format: "json", baseUrlKey: "", apiKeyKey: "", modelKey: "" };
    render();
  },

  agentEditCustom(id) {
    const store = S.agents || {};
    const custom = (store.customAgents || []).find((entry) => entry.id === id);
    if (!custom) return;
    S.agentSelected = null;
    S.agentDraft = Object.assign({}, custom);
    render();
  },

  agentCloseEditor() {
    S.agentDraft = null;
    render();
  },

  agentCopySnippet(text) {
    return this.copy(text);
  },

  agentRevealKey() {
    S.agentRevealKey = !S.agentRevealKey;
    render();
  },

  agentToggleNotSetUp() {
    S.agentShowNotSetUp = !S.agentShowNotSetUp;
    render();
  },

  agentGetStartedToggle() {
    S.agentGetStartedCollapsed = !S.agentGetStartedCollapsed;
    render();
  },

  agentGoProviders() {
    A.go("providers");
  },

  agentGoRouting() {
    A.go("routing");
  },

  async agentRevealPath(path) {
    if (!path) return;
    try {
      await inv("reveal_path", { path });
    } catch (error) {
      toast(errorText(error), true);
    }
  },

  async agentSaveCustom() {
    const value = (id) => {
      const node = document.getElementById(`agent-field-${id}`);
      return node ? node.value.trim() : "";
    };
    const agent = {
      id: (S.agentDraft && S.agentDraft.id) || "",
      title: value("title"),
      configPath: value("configPath"),
      format: value("format") || "json",
      baseUrlKey: value("baseUrlKey"),
      apiKeyKey: value("apiKeyKey"),
      modelKey: value("modelKey"),
    };
    if (!agent.title || !agent.configPath || !agent.baseUrlKey || !agent.apiKeyKey) {
      toast(t("customAgentIncomplete"), true);
      return;
    }
    S.busy.agent = true;
    render();
    try {
      S.agents = await inv("custom_agent_save", { agent });
      S.agentDraft = null;
      toast(t("agentCustomSaved"));
    } catch (error) {
      toast(errorText(error), true);
    }
    S.busy.agent = false;
    render();
  },

  async agentApply() {
    const id = S.agentSelected;
    if (!id) return;
    const node = document.getElementById("agent-model");
    const model = node ? node.value.trim() : S.agentModel || "";
    const effortNode = document.getElementById("agent-effort");
    const effort = effortNode ? effortNode.value : S.agentEffort || "";
    S.agentModel = model;
    S.agentEffort = effort;
    S.busy.agent = true;
    render();
    try {
      S.agents = await inv("agent_apply", { id, model, effort });
      toast(t("agentApplied"));
    } catch (error) {
      toast(errorText(error), true);
    }
    S.busy.agent = false;
    render();
  },

  async agentRevert(id) {
    const agentId = id || S.agentSelected;
    if (!agentId) return;
    S.busy.agent = true;
    render();
    try {
      S.agents = await inv("agent_revert", { id: agentId });
      toast(t("agentReverted"));
    } catch (error) {
      toast(errorText(error), true);
    }
    S.busy.agent = false;
    render();
  },

  async agentRemoveCustom(id) {
    const store = S.agents || {};
    const custom = (store.customAgents || []).find((entry) => entry.id === id);
    const name = custom ? custom.title : id;
    if (!window.confirm(fmt(t("customAgentDeleteConfirm"), { name }))) return;
    S.busy.agent = true;
    render();
    try {
      S.agents = await inv("custom_agent_remove", { id });
      S.agentSelected = null;
      S.agentDraft = null;
    } catch (error) {
      toast(errorText(error), true);
    }
    S.busy.agent = false;
    render();
  },

  async usageLoad(force) {
    if (S.usageLoaded && !force) return;
    try {
      const snapshot = await inv("usage_load", { limit: 20000 });
      S.usageEvents = Array.isArray(snapshot && snapshot.events) ? snapshot.events : [];
      S.usageTotal = (snapshot && snapshot.total) || S.usageEvents.length;
      S.usageLoaded = true;
    } catch (error) {
      toast(errorText(error), true);
    }
    render();
  },

  usageRefresh() {
    S.usageLoaded = false;
    return A.usageLoad(true);
  },

  async keyHealthLoad(force) {
    if (S.keyHealthLoaded && !force) return;
    try {
      S.keyHealth = await inv("key_health_get");
      S.keyHealthLoaded = true;
    } catch (error) {
      // The report is diagnostic; a failure leaves the previous chips alone.
    }
    render();
  },

  /// Reload the history files without touching the provider balances.
  usageReload() {
    S.usageLoaded = false;
    return A.usageLoad(true);
  },

  /// Explicit "Clear history": the backend deletes the day files and answers
  /// with the fresh snapshot, so one round trip empties the screen.
  async usageClear() {
    if (!window.confirm(t("clearHistoryConfirm"))) return;
    try {
      const result = await inv("usage_clear");
      const snapshot = result && result.usage;
      S.usageEvents = Array.isArray(snapshot && snapshot.events) ? snapshot.events : [];
      S.usageTotal = (snapshot && snapshot.total) || 0;
      S.usageLoaded = true;
      toast(fmt(t("historyCleared"), { n: formatTokens((result && result.removed) || 0) }));
    } catch (error) {
      toast(errorText(error), true);
    }
    render();
  },

  /// Balances sit on the provider cards too; Usage only re-reads them.
  usageBalancesRefresh() {
    const settings = S.settings || {};
    const calls = [];
    calls.push(A.historyLoad().catch(() => {}));
    if (String(settings.openrouterKey || "").trim()) calls.push(A.openrouterRefresh());
    if (String(settings.vercelKey || "").trim()) calls.push(A.vercelLoad());
    if (!S.claudeLogin) calls.push(A.claudeUsageLoad().catch(() => {}));
    return Promise.all(calls).then(() => {
      if (S.section === "usage") render();
    });
  },

  /// Deep link used by the dashboard, onboarding and accounts: the API service
  /// is its own sidebar section now, not a tab on the Routing page.
  openApi() {
    S.section = "api";
    sectionLoads("api");
    render();
  },

  usagePeriod(period) {
    S.usagePeriod = period;
    render();
  },

  onboardingDone() {
    dismissOnboarding();
  },

  async onboardingHealthRefresh() {
    const read = async (fn) => {
      try { await fn(); } catch { /* keep the last snapshot */ }
    };
    await read(async () => { S.status = await inv("gateway_status"); });
    await read(async () => { S.schedulerSummary = await inv("scheduler_summary").catch(() => inv("scheduler_list")); });
    await read(async () => { S.schedulerModels = await inv("scheduler_models"); });
    await read(async () => {
      const result = await inv("backup_last");
      S.backupLast = result && result.createdAt ? result.createdAt : null;
      S.backupLastLoaded = true;
    });
    const node = document.getElementById("onboarding-health");
    if (node) node.innerHTML = onboardingHealthRows();
  },

  async onboardingDemoTask() {
    try {
      if (!S.schedulerModels) S.schedulerModels = await inv("scheduler_models");
      const model = ((S.schedulerModels && S.schedulerModels.ids) || [])[0] || "";
      if (!model) {
        toast(t("schedulerModelsFailed"), true);
        return;
      }
      const task = {
        id: "",
        name: t("onboardingDemoName"),
        prompt: t("onboardingDemoPrompt"),
        model,
        reasoningEffort: null,
        scheduleKind: "interval",
        cronExpression: null,
        timeZone: null,
        workingDirectory: null,
        includeGitContext: false,
        maxTokens: null,
        retryLimit: 0,
        retryDelayMinutes: 5,
        dailyTokenLimit: null,
        intervalMinutes: 60,
        enabled: false,
      };
      S.scheduler = await inv("scheduler_save", { task });
      toast(t("onboardingDemoCreated"));
      await A.onboardingHealthRefresh();
    } catch (error) {
      toast(String(error && error.message ? error.message : error), true);
    }
  },

  async copy(text) {
    try {
      await navigator.clipboard.writeText(text);
      toast(t("copied"));
    } catch {
      toast(text);
    }
  },

  async refreshStatus() {
    // The welcome dialog freezes background work on purpose: a full vault
    // read and page re-render every 5 s is what made the tour stutter.
    if (onboardingVisible()) return;
    const timeout = 5000;
    const jobs = [
      invTimed("gateway_status", {}, timeout),
      invTimed("bridge_status", {}, timeout),
    ];
    const wantAccounts = IS_TAURI && (S.section === "dashboard" || S.section === "accounts");
    if (wantAccounts) jobs.push(invTimed("vault_list", {}, timeout));
    if (S.section === "dashboard") jobs.push(invTimed("scheduler_summary", {}, timeout).catch(() => invTimed("scheduler_list", {}, timeout)));

    const results = await Promise.allSettled(jobs);
    const failures = results.filter((result) => result.status === "rejected");
    let index = 0;
    const status = results[index++];
    const bridge = results[index++];
    if (status.status === "fulfilled") S.status = status.value;
    if (bridge.status === "fulfilled") S.bridge = bridge.value;
    if (wantAccounts) {
      const accounts = results[index++];
      // Keep the last snapshot on a transient read failure.
      if (accounts.status === "fulfilled") S.accounts = accounts.value;
    }
    if (S.section === "dashboard") {
      const scheduler = results[index++];
      if (scheduler.status === "fulfilled") {
        S.schedulerSummary = scheduler.value;
      }
    }
    S.statusFailures = failures.length ? S.statusFailures + 1 : 0;
    S.statusError = failures.length ? errorText(failures[0].reason) : null;
    renderFooter();
    if (S.section !== "dashboard" && S.section !== "api" && S.section !== "accounts") return;
    if (editsInProgress()) {
      // Status-only update done; the full render resumes after the field
      // loses focus (see the focusout hook in the boot section).
      S.renderDeferred = true;
      return;
    }
    S.renderDeferred = false;
    render();
  },

  async refreshAccounts() {
    S.accounts = await inv("vault_list");
  },

  async historyLoad() {
    try {
      const raw = await inv("quota_history");
      const samples = Array.isArray(raw)
        ? raw
        : Array.isArray(raw && raw.samples) ? raw.samples : [];
      S.history = samples.filter((sample) => sample && typeof sample.key === "string");
    } catch {
      // History is decorative: keep the previous samples on a failed read.
    }
  },

  async loadAll() {
    try {
      const [info, settings] = await Promise.all([
        inv("app_info"),
        S.settings ? Promise.resolve(S.settings) : inv("settings_get"),
      ]);
      S.info = info;
      S.settings = settings;
      S.lang = (S.settings && S.settings.lang) === "en" ? "en" : "ru";
      const settled = await Promise.allSettled([
        inv("vault_list"),
        inv("quota_history"),
        inv("gateway_status"),
        inv("codex_route_status"),
        inv("bridge_status"),
        inv("routing_state"),
        inv("gateway_recent_calls", { limit: 8 }),
        inv("autostart_get"),
        inv("scheduler_summary").catch(() => inv("scheduler_list")),
        inv("gateway_recent_usage", { limit: 10 }),
      ]);
      const value = (index, fallback) => settled[index].status === "fulfilled"
        ? settled[index].value
        : fallback;
      S.accounts = value(0, []);
      const history = value(1, []);
      const samples = Array.isArray(history)
        ? history
        : Array.isArray(history && history.samples) ? history.samples : [];
      S.history = samples.filter((sample) => sample && typeof sample.key === "string");
      S.status = value(2, S.status);
      S.route = value(3, S.route);
      S.bridge = value(4, S.bridge);
      S.routing = value(5, S.routing);
      S.calls = value(6, []);
      S.autostart = value(7, false);
      S.schedulerSummary = value(8, S.schedulerSummary);
      S.usage = value(9, []);
    } catch (error) {
      toast(errorText(error), true);
    }
    render();
    const health = document.getElementById("onboarding-health");
    if (health && onboardingVisible()) health.innerHTML = onboardingHealthRows();
  },

  gatewayStart() {
    run("start", async () => {
      const result = await inv("gateway_start");
      toast(result === "adopted" ? `${t("gateway")}: adopted` : `${t("gateway")}: ${t("running")}`);
      await A.refreshStatus();
    });
  },

  gatewayStop() {
    run("stop", async () => {
      await inv("gateway_stop");
      toast(`${t("gateway")}: ${t("stopped")}`);
      await A.refreshStatus();
    });
  },

  gatewaySync() {
    run("sync", async () => {
      try {
        const result = await inv("gateway_sync");
        S.routingGroupApplyError = null;
        toast(`${t("sync")}: ${result.syncedAccounts}`);
      } catch (error) {
        S.routingGroupApplyError = errorText(error);
        throw error;
      }
    });
  },

  checkApi() {
    run("check", async () => {
      S.checkResult = await inv("gateway_check");
      toast(t("done"));
    });
  },

  // Read-only connectivity/auth/model check. Every probe is independent, so a
  supportBundle() {
    return run("support", async () => {
      const bundle = await inv("support_bundle");
      await A.copy(JSON.stringify(bundle, null, 2));
    });
  },

  // stopped gateway or one failing provider does not hide the other results.
  diagRun() {
    return run("diag", async () => {
      const checks = [
        ["settings", "settings_get", () => inv("settings_get")],
        ["accounts", "vault_list", () => inv("vault_list")],
        ["gatewayStatus", "gateway_status", () => inv("gateway_status")],
        ["gatewayCheck", "gateway_check", () => inv("gateway_check")],
        ["gatewayModels", "gateway_models", () => inv("gateway_models")],
        // Local AI is part of the same gateway catalogue: a running model is
        // only usable once it shows up in `local/*`.
        ["localAiRuntime", "local_ai_runtime_status", () => inv("local_ai_runtime_status")],
        ["localAiModels", "local_ai_models_list", () => inv("local_ai_models_list")],
        ["claudeCredentials", "claude_credentials", () => inv("claude_credentials")],
        ["claudeModels", "claude_models", () => inv("claude_models")],
        ["claudeUsage", "claude_usage", () => inv("claude_usage")],
        ["antigravityCredentials", "antigravity_credentials", () => inv("antigravity_credentials")],
        ["antigravityModels", "antigravity_models", () => inv("antigravity_models")],
        ["antigravityMetrics", "antigravity_metrics", () => inv("antigravity_metrics")],
        // A missing key is a normal unconfigured state, not a diagnostics
        // failure. Only probe Vercel when the user actually saved a key.
        ["vercelMetrics", "vercel_refresh", async () => {
          const settings = S.settings || await inv("settings_get");
          if (!String(settings.vercelKey || "").trim()) return null;
          return inv("vercel_refresh");
        }],
      ];
      const settled = await Promise.allSettled(checks.map(([, , call]) => call()));
      const data = {};
      const errors = [];
      checks.forEach(([key, command], index) => {
        const result = settled[index];
        if (result.status === "fulfilled") data[key] = result.value;
        else errors.push({ command, message: errorText(result.reason) });
      });

      const has = (key) => Object.prototype.hasOwnProperty.call(data, key);
      const settings = data.settings || {};
      const accounts = Array.isArray(data.accounts) ? data.accounts : [];
      const gateway = data.gatewayStatus || null;
      const running = !!(gateway && gateway.running);
      const port = (gateway && gateway.port) || settings.port || "—";

      const gatewayIds = [];
      const seenIds = new Set();
      for (const model of Array.isArray(data.gatewayModels) ? data.gatewayModels : []) {
        const id = String((model && model.id) || "");
        if (seenIds.has(id)) continue;
        seenIds.add(id);
        gatewayIds.push(id);
      }
      const countPrefix = (prefix) => gatewayIds.filter((id) => id.startsWith(prefix)).length;

      const localRuntime = data.localAiRuntime || {};
      const localModels = Array.isArray(data.localAiModels) ? data.localAiModels : [];
      const localReady = localModels.filter((model) => model && model.runtimeStatus === "ready").length;
      const localReach = localRuntime.error
        ? { text: errorText(localRuntime.error), cls: "danger" }
        : { text: localRuntime.isRunning ? t("running") : t("stopped"), cls: localRuntime.isRunning ? "ok" : "warn" };
      const localAuth = localRuntime.publicationError
        ? { text: t("localAiNotPublished"), cls: "danger" }
        : { text: `${localReady} ${t("localAiReady")}`, cls: localReady ? "ok" : "warn" };

      const claudeModels = data.claudeModels && Array.isArray(data.claudeModels.models)
        ? data.claudeModels.models
        : null;
      const antigravityModels = data.antigravityModels && Array.isArray(data.antigravityModels.models)
        ? data.antigravityModels.models
        : null;
      const claudeCredentials = data.claudeCredentials && Array.isArray(data.claudeCredentials.credentials)
        ? data.claudeCredentials.credentials.length
        : null;
      const antigravityCredentials = data.antigravityCredentials && Array.isArray(data.antigravityCredentials.credentials)
        ? data.antigravityCredentials.credentials.length
        : null;

      const keyAuth = (value) => value && String(value).trim()
        ? { text: t("diagKeySet"), cls: "ok" }
        : { text: t("diagKeyMissing"), cls: "warn" };
      const countCell = (count) => ({
        text: count === null || count === undefined ? "—" : String(count),
        cls: count === null || count === undefined ? "" : count > 0 ? "ok" : "warn",
      });
      const quotaCell = (iso) => {
        const ts = Date.parse(iso || "");
        return Number.isNaN(ts) ? { text: "—", cls: "" } : { text: claudeAgeText(iso), cls: "ok" };
      };

      const reach = {
        text: running
          ? `${t("running")} · :${port}${has("gatewayCheck") ? " · " + t("diagApiOk") : ""}`
          : t("stopped"),
        cls: running ? "ok" : "danger",
      };
      const viaGateway = {
        text: running ? t("diagUp") : t("diagDown"),
        cls: running ? "ok" : "danger",
      };
      const codexQuota = accounts.reduce((latest, account) => Math.max(latest, Number(account.quotaUpdatedAt) || 0), 0);

      const rows = [
        {
          name: t("gateway"), reach,
          auth: { text: "—", cls: "" },
          models: countCell(has("gatewayModels") ? gatewayIds.length : null),
          quota: { text: "—", cls: "" },
        },
        {
          name: "Local AI", reach: localReach,
          auth: localAuth,
          models: countCell(has("gatewayModels") ? countPrefix("local/") : null),
          quota: { text: "—", cls: "" },
        },
        {
          name: t("diagCodex"), reach: viaGateway,
          auth: { text: `${accounts.length} ${t("accountsCount")}`, cls: accounts.length ? "ok" : "warn" },
          models: countCell(has("gatewayModels")
            ? gatewayIds.filter((id) => !id.startsWith("opencode/")
              && !id.startsWith("openrouter/")
              && !id.startsWith("deepinfra/")
              && !id.startsWith("nvidia/")
              && !id.startsWith("vercel/")
              && !id.startsWith("zai/")
              && !id.startsWith("commandcode/")).length
            : null),
          quota: codexQuota ? { text: ageText(codexQuota), cls: "ok" } : { text: "—", cls: "" },
        },
        {
          name: t("openrouter"), reach: viaGateway,
          auth: keyAuth(settings.openrouterKey),
          models: countCell(has("gatewayModels") ? countPrefix("openrouter/") : null),
          quota: { text: "—", cls: "" },
        },
        {
          name: t("opencode"), reach: viaGateway,
          auth: keyAuth(settings.opencodeKey),
          models: countCell(has("gatewayModels") ? countPrefix("opencode/") : null),
          quota: { text: "—", cls: "" },
        },
        {
          name: t("deepinfra"), reach: viaGateway,
          auth: keyAuth(settings.deepinfraKey),
          models: countCell(has("gatewayModels") ? countPrefix("deepinfra/") : null),
          // DeepInfra exposes no per-key balance endpoint.
          quota: { text: "—", cls: "" },
        },
        {
          name: "NVIDIA", reach: viaGateway,
          auth: keyAuth(settings.nvidiaKey),
          models: countCell(has("gatewayModels") ? countPrefix("nvidia/") : null),
          quota: { text: "-", cls: "" },
        },
        {
          name: t("vercel"), reach: viaGateway,
          auth: keyAuth(settings.vercelKey),
          models: countCell(has("gatewayModels") ? countPrefix("vercel/") : null),
          quota: has("vercelMetrics")
            ? quotaCell(data.vercelMetrics && data.vercelMetrics.updatedAt)
            : { text: "—", cls: "" },
        },
        {
          name: t("zai"), reach: viaGateway,
          auth: keyAuth(settings.zaiKey),
          models: countCell(has("gatewayModels") ? countPrefix("zai/") : null),
          quota: { text: "—", cls: "" },
        },
        {
          name: t("commandcode"), reach: viaGateway,
          auth: keyAuth(settings.commandcodeKey),
          models: countCell(has("gatewayModels") ? countPrefix("commandcode/") : null),
          // CommandCode publishes no account balance and no prices.
          quota: { text: "—", cls: "" },
        },
        {
          name: t("claude"), reach: viaGateway,
          auth: countCell(claudeCredentials),
          models: countCell(claudeModels ? claudeModels.length : null),
          quota: has("claudeUsage") ? quotaCell(data.claudeUsage && data.claudeUsage.updatedAt) : { text: "—", cls: "" },
        },
        {
          name: t("antigravity"), reach: viaGateway,
          auth: countCell(antigravityCredentials),
          models: countCell(antigravityModels ? antigravityModels.length : null),
          quota: has("antigravityMetrics") ? quotaCell(data.antigravityMetrics && data.antigravityMetrics.updatedAt) : { text: "—", cls: "" },
        },
      ];

      S.diag = { at: Date.now(), rows, errors };
    });
  },

  customProviderOpen(id) {
    const providers = (S.settings && S.settings.customProviders) || [];
    const existing = id ? providers.find((provider) => provider.id === id) : null;
    if (id && !existing) return;
    S.customDraft = existing
      ? {
        editing: existing.id,
        id: existing.id,
        name: existing.name || "",
        baseUrl: existing.baseUrl || "",
        protocol: existing.protocol || "openai-chat",
        apiKey: existing.apiKey || "",
        // Extras as editable text; the primary key is shown by the password
        // field, so it is left out of the textarea.
        apiKeysText: (existing.apiKeys || [])
          .map((key) => String(key || "").trim())
          .filter((key) => key && key !== String(existing.apiKey || "").trim())
          .join("\n"),
        enabled: existing.enabled !== false,
        // Null reads as "no preference" in the form, which is what an
        // unset tier means; a stored one is shown as it is.
        priority: existing.priority === null || existing.priority === undefined ? "" : String(existing.priority),
        headers: existing.headers || {},
        models: (existing.models || []).map((model) => ({
          id: model.id || "",
          display: model.display || "",
          contextWindow: model.contextWindow || null,
          enabled: model.enabled !== false,
        })),
        error: "",
        status: "",
        fetching: false,
      }
      : {
        editing: null,
        id: "",
        name: "",
        baseUrl: "",
        protocol: "openai-chat",
        apiKey: "",
        apiKeysText: "",
        enabled: true,
        priority: "",
        headers: {},
        models: [],
        error: "",
        status: "",
        fetching: false,
      };
    render(true);
    const field = document.getElementById("custom-id");
    if (field) field.focus();
  },

  customProviderClose() {
    S.customDraft = null;
    render(true);
    const add = document.querySelector('[data-action="customProviderOpen"]');
    if (add) add.focus();
  },

  customProviderField(field, value) {
    const draft = S.customDraft;
    if (!draft) return;
    draft[field] = value;
    draft.error = "";
    if (field === "protocol") {
      const hint = document.getElementById("custom-base-hint");
      if (hint) hint.textContent = customBaseHint(value);
    }
  },

  customModelAdd() {
    const draft = S.customDraft;
    if (!draft) return;
    draft.models.push({ id: "", display: "", contextWindow: null, enabled: true });
    customProviderModalRefresh();
    const rows = document.querySelectorAll("#custom-models .custom-model-row");
    const last = rows[rows.length - 1];
    const input = last ? last.querySelector('input[data-field="id"]') : null;
    if (input) input.focus();
  },

  customModelRemove(index) {
    const draft = S.customDraft;
    if (!draft || !Number.isInteger(index)) return;
    draft.models.splice(index, 1);
    customProviderModalRefresh();
  },

  customModelToggle(index, checked) {
    const draft = S.customDraft;
    if (!draft || !draft.models[index]) return;
    draft.models[index].enabled = !!checked;
  },

  customModelField(index, field, value) {
    const draft = S.customDraft;
    if (!draft || !draft.models[index]) return;
    if (field === "contextWindow") {
      const parsed = parseInt(String(value || ""), 10);
      draft.models[index].contextWindow = Number.isFinite(parsed) && parsed > 0 ? parsed : null;
    } else {
      draft.models[index][field] = value;
    }
    draft.error = "";
  },

  async customProviderFetch() {
    const draft = S.customDraft;
    if (!draft || draft.fetching) return;
    const baseProblem = customBaseProblem(draft.baseUrl);
    if (baseProblem) {
      draft.error = baseProblem;
      customProviderModalRefresh();
      return;
    }
    if (!String(draft.apiKey || "").trim()) {
      draft.error = t("customKeyRequired");
      customProviderModalRefresh();
      return;
    }
    draft.fetching = true;
    draft.error = "";
    draft.status = "";
    customProviderModalRefresh();
    try {
      const result = await inv("custom_provider_models", {
        protocol: draft.protocol,
        baseUrl: customNormalizedBase(draft.baseUrl),
        apiKey: String(draft.apiKey).trim(),
      });
      const incoming = Array.isArray(result && result.models) ? result.models : [];
      const previous = new Map(
        (draft.models || []).map((model) => [String(model.id || "").trim(), model]),
      );
      const fetched = incoming.map((model) => {
        const old = previous.get(String(model.id || "").trim());
        return {
          id: String(model.id || "").trim(),
          display: String(model.display || (old && old.display) || model.id || "").trim(),
          contextWindow: model.contextWindow || (old && old.contextWindow) || null,
          enabled: old ? old.enabled !== false : true,
        };
      });
      const fetchedIds = new Set(fetched.map((model) => model.id));
      const kept = (draft.models || []).filter((model) => {
        const id = String(model.id || "").trim();
        return id && !fetchedIds.has(id);
      });
      draft.models = fetched.concat(kept);
      draft.status = fmt(t("customProviderFetchDone"), { n: fetched.length });
    } catch (error) {
      draft.error = errorText(error);
    } finally {
      draft.fetching = false;
      customProviderModalRefresh();
    }
  },

  async customProviderSave() {
    const draft = S.customDraft;
    if (!draft) return;
    const providers = (S.settings && S.settings.customProviders) || [];
    const problem = customProviderProblem(draft, providers);
    if (problem) {
      draft.error = problem;
      customProviderModalRefresh();
      toast(problem, true);
      return;
    }
    const providerID = String(draft.id).trim();
    const provider = {
      id: providerID,
      name: String(draft.name).trim(),
      baseUrl: customNormalizedBase(draft.baseUrl),
      protocol: draft.protocol,
      apiKey: String(draft.apiKey).trim(),
      apiKeys: String(draft.apiKeysText || "")
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean),
      enabled: draft.enabled !== false,
      // The tier the engine prefers: a number, or null for no preference.
      // Kept out of the file when empty, so the field stays optional.
      priority: (() => {
        const raw = String(draft.priority ?? "").trim();
        if (!raw) return null;
        const value = Number(raw);
        return Number.isFinite(value) && value !== 0 ? Math.trunc(value) : null;
      })(),
      // No UI of its own yet: a provider keeps whatever headers it had, and
      // the store fills in the baseline user-agent when it has none.
      headers: draft.headers && typeof draft.headers === "object" ? draft.headers : {},

      models: (draft.models || [])
        .filter((model) => String(model.id || "").trim())
        .map((model) => {
          const id = String(model.id).trim();
          return {
            id,
            display: String(model.display || "").trim() || id,
            contextWindow: model.contextWindow || null,
            enabled: model.enabled !== false,
            alias: `${providerID}/${id}`,
          };
        }),
    };
    const wasEditing = !!draft.editing;
    const replacedID = wasEditing ? draft.editing : provider.id;
    await run("custom-provider-save", async () => {
      const next = providers
        .filter((item) => item.id !== replacedID && item.id !== provider.id)
        .concat(provider);
      S.settings = await inv("settings_set", {
        settings: { ...(S.settings || {}), customProviders: next },
      });
      S.customDraft = null;
      toast(wasEditing ? t("customProviderSaved") : t("customProviderCreated"));
      render(true);
    });
  },

  async customProviderToggle(id, enabled) {
    const providers = (S.settings && S.settings.customProviders) || [];
    if (!providers.some((provider) => provider.id === id)) return;
    await run(`custom-provider-toggle-${id}`, async () => {
      const next = providers.map((provider) => (
        provider.id === id ? { ...provider, enabled: !!enabled } : provider
      ));
      S.settings = await inv("settings_set", {
        settings: { ...(S.settings || {}), customProviders: next },
      });
    });
  },

  async customProviderDelete(id) {
    const providers = (S.settings && S.settings.customProviders) || [];
    const provider = providers.find((item) => item.id === id);
    if (!provider) return;
    if (!window.confirm(fmt(t("customProviderDeleteConfirm"), { name: provider.name || provider.id }))) return;
    await run(`custom-provider-delete-${id}`, async () => {
      const next = providers.filter((item) => item.id !== id);
      S.settings = await inv("settings_set", {
        settings: { ...(S.settings || {}), customProviders: next },
      });
      toast(t("customProviderDeleted"));
    });
  },

  codexRouteApply() {
    run("route", async () => {
      const result = await inv("codex_route_apply");
      S.route = result.route;
      toast(`${t("routeApply")}: ok · models +${result.catalogCustom}`);
    });
  },

  providerToggleChanged() {
    const openrouter = document.getElementById("or-enabled");
    const opencode = document.getElementById("oc-enabled");
    const deepinfra = document.getElementById("di-enabled");
    const nvidia = document.getElementById("nvidia-enabled");
    const vercel = document.getElementById("vc-enabled");
    const zai = document.getElementById("zai-enabled");
    const commandcode = document.getElementById("cc-enabled");
    const claude = document.getElementById("claude-enabled");
    S.settings = {
      ...S.settings,
      ...(openrouter ? { openrouterEnabled: openrouter.checked } : {}),
      ...(opencode ? { opencodeEnabled: opencode.checked } : {}),
      ...(deepinfra ? { deepinfraEnabled: deepinfra.checked } : {}),
      ...(nvidia ? { nvidiaEnabled: nvidia.checked } : {}),
      ...(vercel ? { vercelEnabled: vercel.checked } : {}),
      ...(zai ? { zaiEnabled: zai.checked } : {}),
      ...(commandcode ? { commandcodeEnabled: commandcode.checked } : {}),
      ...(claude ? { claudeEnabled: claude.checked } : {}),
    };
    inv("settings_set", { settings: S.settings })
      .then((settings) => { S.settings = settings; })
      .catch((error) => toast(errorText(error), true));
  },

  codexRouteRemove() {
    run("route", async () => {
      S.route = await inv("codex_route_remove");
      toast(t("done"));
    });
  },

  async bridgeLaunchCodex() {
    if (!window.confirm(t("bridgeRestartConfirm"))) return;
    run("launch", async () => {
      const result = await inv("bridge_launch_codex");
      toast(`${t("bridgeRestarted")}: ${result}`);
      setTimeout(() => A.refreshStatus(), 8000);
    });
  },

  refreshQuotas() {
    S.lastQuotaRefreshAt = Date.now();
    run("quotas", async () => {
      const result = await inv("quota_refresh");
      S.accounts = result.accounts;
      S.routing = await inv("routing_state");
      if (S.routing.accounts) S.accounts = S.routing.accounts;
      await A.historyLoad();
      if (result.errors && result.errors.length) toast(result.errors.join("\n"), true);
      else toast(`${t("refreshQuotas")}: ${t("done")}`);
    });
  },

  refreshQuota(id) {
    run("quotas", async () => {
      const result = await inv("quota_refresh", { id });
      S.accounts = result.accounts;
      S.routing = await inv("routing_state");
      if (S.routing.accounts) S.accounts = S.routing.accounts;
      await A.historyLoad();
      if (result.errors && result.errors.length) toast(result.errors.join("\n"), true);
    });
  },

  accountWake(id) {
    run("quotas", async () => {
      const result = await inv("account_wake", { id });
      S.accounts = result.accounts;
      S.routing = await inv("routing_state");
      if (S.routing.accounts) S.accounts = S.routing.accounts;
      await A.historyLoad();
      if (result.errors && result.errors.length) toast(result.errors.join("\n"), true);
      else toast(`${t("wake")}: ${t("done")}`);
    });
  },

  accountsWakeSelected() {
    const ids = (S.selectedAccounts || []).filter((id) => S.accounts.some((account) => account.id === id));
    if (!ids.length) return;
    return run("quotas", async () => {
      const result = await inv("accounts_wake_selected", { ids });
      S.accounts = result.accounts;
      S.routing = await inv("routing_state");
      if (S.routing.accounts) S.accounts = S.routing.accounts;
      await A.historyLoad();
      if (result.errors && result.errors.length) toast(result.errors.join("\n"), true);
      else toast(`${t("wake")}: ${t("done")}`);
    });
  },

  accountsWakeSleeping() {
    return run("quotas", async () => {
      const result = await inv("accounts_wake_sleeping");
      S.accounts = result.accounts;
      S.routing = await inv("routing_state");
      if (S.routing.accounts) S.accounts = S.routing.accounts;
      await A.historyLoad();
      if (result.errors && result.errors.length) toast(result.errors.join("\n"), true);
      else toast(`${t("wake")}: ${t("done")}`);
    });
  },

  resetActivate(id) {
    const account = (S.accounts || []).find((a) => a.id === id);
    const name = account ? account.email || account.displayName : id;
    if (!window.confirm(fmt(t("resetConfirm"), { name }))) return;
    run("reset-" + id, async () => {
      let result;
      try {
        result = await inv("reset_activate", { id });
      } catch (error) {
        const code = errorText(error);
        if (code === "reset_in_progress") throw new Error(t("resetAlreadyRunning"));
        if (code === "no_credit") throw new Error(t("resetNoCredit"));
        throw error;
      }
      S.accounts = result.accounts;
      S.routing = await inv("routing_state").catch(() => S.routing);
      await A.historyLoad();
      const key = {
        reset: "resetActivated",
        nothing_to_reset: "resetNothingToReset",
        no_credit: "resetNoCredit",
        already_redeemed: "resetAlreadyRedeemed",
      }[result.outcome] || "resetActivated";
      const details = result.errors && result.errors.length
        ? " · " + result.errors.join("; ")
        : "";
      toast(t(key) + details);
    });
  },

  refreshLogin(id) {
    run("login-" + id, async () => {
      S.accounts = await inv("account_refresh_tokens", { id });
      toast(t("done"));
    });
  },

  launchAccountInCodex(id) {
    if (!(S.accounts || []).some((account) => account.id === id)) return;
    // Match macOS: open Codex through the shared gateway, not a direct login.
    // Launching never changes currentAccountId or manual pool participation.
    return A.codexOpen();
  },

  switchAccount(id) {
    run("switch-" + id, async () => {
      const result = await inv("switch_account", { id });
      toast(`${t("makeCurrent")}: ${result.authPath}`);
      await A.refreshAccounts();
    });
  },

  async importAuth() {
    run("import", async () => {
      const result = await inv("import_current_auth");
      S.accounts = result.accounts;
      toast(`${t("importAuth")}: ${result.result}`);
    });
  },

  importJsonPick() {
    const input = document.getElementById("accounts-json-file");
    if (input) input.click();
  },

  importJsonFile(input) {
    const file = input && input.files ? input.files[0] : null;
    if (!file) return;
    run("import-json", async () => {
      const content = await file.text();
      const result = await inv("import_json_accounts", { content });
      S.accounts = result.accounts;
      // Provider files change outside the Codex vault: drop the cached cards
      // so the Connections page reads the freshly imported auth files.
      S.models = null;
      S.pool = null;
      S.claude = null;
      S.antigravity = null;
      S.lastClaudeUsageAt = 0;
      S.lastAntigravityAt = 0;
      const counts = result.result || {};
      toast(fmt(t("importJsonDone"), {
        n: counts.imported ?? 0,
        added: counts.added ?? 0,
        updated: counts.updated ?? 0,
        skipped: counts.skipped ?? 0,
        claude: counts.claude ?? 0,
        antigravity: counts.antigravity ?? 0,
      }));
    });
    input.value = "";
  },

  liftPoolPause() {
    const state = poolPauseState();
    if (!state || !state.liftable) return;
    if (!window.confirm(t("poolPauseConfirm"))) return;
    const targets = state.blocks
      .filter((block) => block.liftable)
      .map((block) => ({ block, windows: poolPauseWindows(block) }));
    run("poolPause", async () => {
      for (const { block, windows } of targets) {
        const account = block.account;
        await inv("save_reserves", {
          id: account.id,
          hourly: windows.has("hourly") ? null : (account.hourlyReservePercent ?? null),
          weekly: windows.has("weekly") ? null : (account.weeklyReservePercent ?? null),
        });
      }
      await inv("gateway_sync");
      await inv("quota_refresh");
      S.accounts = await inv("vault_list");
      S.routing = await inv("routing_state");
      toast(t("done"));
    });
  },

  saveReserves(id) {
    // Read before run(): its first render rebuilds the page from old state.
    const hourlyNode = document.getElementById("res-h-" + id);
    const weeklyNode = document.getElementById("res-w-" + id);
    const hourly = parseInt(hourlyNode ? hourlyNode.value : "", 10);
    const weekly = parseInt(weeklyNode ? weeklyNode.value : "", 10);
    run("reserves-" + id, async () => {
      S.accounts = await inv("save_reserves", {
        id,
        hourly: Number.isFinite(hourly) ? hourly : null,
        weekly: Number.isFinite(weekly) ? weekly : null,
      });
      toast(t("done"));
    });
  },

  async deleteAccount(id) {
    const account = (S.accounts || []).find((a) => a.id === id);
    const name = account ? account.email || account.displayName : id;
    if (!window.confirm(fmt(t("confirmDelete"), { name }))) return;
    run("delete-" + id, async () => {
      S.accounts = await inv("delete_account", { id });
      S.routing = await inv("routing_state");
      if (S.routing.accounts) S.accounts = S.routing.accounts;
      toast(t("done"));
    });
  },

  /// Rotation lives in Rust: the key format, the YAML rewrite and the Codex
  /// route all live on that side, so the renderer only confirms and re-reads.
  apiKeyRotate() {
    if (!window.confirm(t("rotateKeyConfirm"))) return;
    run("rotate", async () => {
      S.settings = await inv("gateway_rotate_key");
      toast(t("done"));
    });
  },

  saveKeys() {
    // Read fields before run() rebuilds the page. Falling back to the saved
    // value keeps a partial rerender from blanking a key the user did not edit.
    const openrouterNode = document.getElementById("or-key");
    const opencodeNode = document.getElementById("oc-key");
    const deepinfraNode = document.getElementById("di-key");
    const nvidiaNode = document.getElementById("nvidia-key");
    const vercelNode = document.getElementById("vc-key");
    const zaiNode = document.getElementById("zai-key");
    const commandcodeNode = document.getElementById("cc-key");
    const openrouterEnabledNode = document.getElementById("or-enabled");
    const opencodeEnabledNode = document.getElementById("oc-enabled");
    const deepinfraEnabledNode = document.getElementById("di-enabled");
    const nvidiaEnabledNode = document.getElementById("nvidia-enabled");
    const vercelEnabledNode = document.getElementById("vc-enabled");
    const zaiEnabledNode = document.getElementById("zai-enabled");
    const commandcodeEnabledNode = document.getElementById("cc-enabled");
    const openrouterKey = openrouterNode
      ? openrouterNode.value.trim()
      : (S.settings.openrouterKey || "");
    const opencodeKey = opencodeNode
      ? opencodeNode.value.trim()
      : (S.settings.opencodeKey || "");
    const deepinfraKey = deepinfraNode
      ? deepinfraNode.value.trim()
      : (S.settings.deepinfraKey || "");
    const nvidiaKey = nvidiaNode ? nvidiaNode.value.trim() : (S.settings.nvidiaKey || "");
    const vercelKey = vercelNode
      ? vercelNode.value.trim()
      : (S.settings.vercelKey || "");
    const zaiKey = zaiNode
      ? zaiNode.value.trim()
      : (S.settings.zaiKey || "");
    const commandcodeKey = commandcodeNode
      ? commandcodeNode.value.trim()
      : (S.settings.commandcodeKey || "");
    const openrouterEnabled = openrouterEnabledNode
      ? openrouterEnabledNode.checked
      : !!S.settings.openrouterEnabled;
    const opencodeEnabled = opencodeEnabledNode
      ? opencodeEnabledNode.checked
      : !!S.settings.opencodeEnabled;
    const deepinfraEnabled = deepinfraEnabledNode
      ? deepinfraEnabledNode.checked
      : !!S.settings.deepinfraEnabled;
    const nvidiaEnabled = nvidiaEnabledNode ? nvidiaEnabledNode.checked : !!S.settings.nvidiaEnabled;
    const vercelEnabled = vercelEnabledNode
      ? vercelEnabledNode.checked
      : !!S.settings.vercelEnabled;
    const zaiEnabled = zaiEnabledNode
      ? zaiEnabledNode.checked
      : !!S.settings.zaiEnabled;
    const commandcodeEnabled = commandcodeEnabledNode
      ? commandcodeEnabledNode.checked
      : !!S.settings.commandcodeEnabled;
    // Extra keys: one per line, order preserved. The backend merges them
    // with the primary key into one pool; a missing textarea keeps whatever
    // the saved state has.
    const extraKeys = (id, field) => {
      const node = document.getElementById(`${id}-extra-keys`);
      if (!node) return S.settings[field] || [];
      return node.value.split("\n").map((line) => line.trim()).filter(Boolean);
    };
    const openrouterConfig = {
      ...S.settings.openrouterConfig,
      defaultStrategy: document.getElementById("or-sort")?.value ?? S.settings.openrouterConfig?.defaultStrategy ?? "price",
      dataCollection: document.getElementById("or-data-collection")?.value ?? S.settings.openrouterConfig?.dataCollection ?? "deny",
      requireParameters: document.getElementById("or-require-parameters")?.checked ?? S.settings.openrouterConfig?.requireParameters ?? false,
      allowFallbacks: document.getElementById("or-fallbacks")?.checked ?? S.settings.openrouterConfig?.allowFallbacks ?? true,
      ...Object.fromEntries(["order", "only", "ignore", "quantizations"].map((key) => {
        const node = document.getElementById(`or-${key}`);
        return [key, node ? node.value.split(",").map((value) => value.trim()).filter(Boolean) : (S.settings.openrouterConfig?.[key] || [])];
      })),
      models: { ...((S.settings.openrouterConfig || {}).models || {}) },
      modelProviders: { ...((S.settings.openrouterConfig || {}).modelProviders || {}) },
    };
    const modelOrderNodes = new Map(Array.from(document.querySelectorAll(`[data-openrouter-model-order]`)).map((node) => [node.dataset.openrouterModelOrder, node]));
    const modelOnlyNodes = new Map(Array.from(document.querySelectorAll(`[data-openrouter-model-only]`)).map((node) => [node.dataset.openrouterModelOnly, node]));
    const modelIgnoreNodes = new Map(Array.from(document.querySelectorAll(`[data-openrouter-model-ignore]`)).map((node) => [node.dataset.openrouterModelIgnore, node]));
    const modelFallbackNodes = new Map(Array.from(document.querySelectorAll(`[data-openrouter-model-fallbacks]`)).map((node) => [node.dataset.openrouterModelFallbacks, node]));

    document.querySelectorAll("[data-openrouter-model-strategy]").forEach((node) => {
      const modelId = node.dataset.openrouterModelStrategy;
      if (node.value) openrouterConfig.models[modelId] = node.value;
      else delete openrouterConfig.models[modelId];

      const orderNode = modelOrderNodes.get(modelId);
      const onlyNode = modelOnlyNodes.get(modelId);
      const ignoreNode = modelIgnoreNodes.get(modelId);
      const fallbacksNode = modelFallbackNodes.get(modelId);
      if (orderNode && onlyNode && ignoreNode && fallbacksNode) {
        const order = orderNode.value.split(',').map((value) => value.trim()).filter(Boolean);
        const only = onlyNode.value.split(',').map((value) => value.trim()).filter(Boolean);
        const ignore = ignoreNode.value.split(',').map((value) => value.trim()).filter(Boolean);
        const allowFallbacks = fallbacksNode.value === "true" ? true
          : fallbacksNode.value === "false" ? false : null;
        if (order.length || only.length || ignore.length || allowFallbacks !== null) {
          openrouterConfig.modelProviders[modelId] = { order, only, ignore, allowFallbacks };
        } else {
          delete openrouterConfig.modelProviders[modelId];
        }
      }
    });
    const previous = {
      openrouter: S.settings.openrouterKey || "",
      deepinfra: S.settings.deepinfraKey || "",
      nvidia: S.settings.nvidiaKey || "",
      vercel: S.settings.vercelKey || "",
      zai: S.settings.zaiKey || "",
      commandcode: S.settings.commandcodeKey || "",
    };
    run("keys", async () => {
      S.settings = await inv("settings_set", {
        settings: {
          ...S.settings,
          openrouterKey,
          openrouterEnabled,
          openrouterConfig,
          opencodeKey,
          deepinfraKey,
          nvidiaKey,
          vercelKey,
          zaiKey,
          commandcodeKey,
          openrouterKeys: extraKeys("or", "openrouterKeys"),
          opencodeKeys: extraKeys("oc", "opencodeKeys"),
          deepinfraKeys: extraKeys("di", "deepinfraKeys"),
          nvidiaKeys: extraKeys("nvidia", "nvidiaKeys"),
          vercelKeys: extraKeys("vc", "vercelKeys"),
          zaiKeys: extraKeys("zai", "zaiKeys"),
          commandcodeKeys: extraKeys("cc", "commandcodeKeys"),
          opencodeEnabled,
          deepinfraEnabled,
          nvidiaEnabled,
          vercelEnabled,
          zaiEnabled,
          commandcodeEnabled,
        },
      });
      // Metrics and cached model lists belong to the key they were fetched
      // with; never leave the previous key's numbers on screen.
      if (openrouterKey !== previous.openrouter) {
        S.providers = null;
        S.providerModelsError.openrouter = null;
      }
      if (deepinfraKey !== previous.deepinfra) {
        S.providerModelsError.deepinfra = null;
      }
      if (nvidiaKey !== previous.nvidia) {
        S.providerModelsError.nvidia = null;
      }
      if (vercelKey !== previous.vercel) {
        S.providerModelsError.vercel = null;
        S.vercel = null;
        S.vercelLoaded = false;
      }
      if (zaiKey !== previous.zai) {
        S.providerModelsError.zai = null;
      }
      if (commandcodeKey !== previous.commandcode) {
        S.providerModelsError.commandcode = null;
      }
      toast(t("done"));
    });
  },

  loadProviderModels(provider) {
    const prefix =
      provider === "deepinfra" ? "di"
      : provider === "vercel" ? "vc"
      : provider === "commandcode" ? "cc"
      : provider === "opencode" ? "oc"
      : provider === "openrouter" ? "or"
      : provider;
    const keyNode = document.getElementById(prefix + "-key");
    const field = provider + "Key";
    const modelsField = provider + "Models";
    const key = keyNode ? keyNode.value.trim() : (S.settings[field] || "");
    if (!key) {
      toast(t("keyRequired"), true);
      return;
    }
    run("models-" + provider, async () => {
      S.providerModelsError[provider] = null;
      try {
        // The Rust loader reads the key from the saved settings.
        S.settings = await inv("settings_set", {
          settings: { ...S.settings, [field]: key },
        });
        const result = await inv("provider_models_load", { provider });
        const models = Array.isArray(result.models) ? result.models : [];
        S.settings = await inv("settings_set", {
          settings: { ...S.settings, [modelsField]: models },
        });
        if (provider === "vercel") {
          S.vercelLoaded = false;
          S.vercel = null;
        }
        toast(`${t("models")}: ${result.count === undefined ? models.length : result.count}`);
      } catch (error) {
        S.providerModelsError[provider] = errorText(error);
        throw error;
      }
    });
  },

  openrouterRefresh() {
    run("openrouter", async () => {
      S.providers = await inv("openrouter_refresh");
      await A.historyLoad();
    });
  },

  vercelLoad() {
    S.vercelLoaded = true;
    return inv("vercel_refresh").then((value) => {
      S.vercel = value;
      if (S.section === "providers") render();
    }).catch((error) => {
      S.vercel = { error: errorText(error) };
      if (S.section === "providers") render();
    });
  },

  vercelRefresh() {
    const node = document.getElementById("vc-key");
    const key = node ? node.value.trim() : (S.settings.vercelKey || "");
    if (!key) {
      toast(t("keyRequired"), true);
      return;
    }
    run("vercel", async () => {
      if (key !== (S.settings.vercelKey || "")) {
        S.settings = await inv("settings_set", {
          settings: { ...S.settings, vercelKey: key },
        });
        S.providerModelsError.vercel = null;
        S.vercel = null;
      }
      S.vercelLoaded = true;
      S.vercel = await inv("vercel_refresh");
      toast(t("done"));
    });
  },

  claudeUsageLoad() {
    S.lastClaudeUsageAt = Date.now();
    return inv("claude_usage").then(async (usage) => {
      S.claude = usage;
      await A.historyLoad();
    });
  },

  claudeRefreshUsage() {
    run("claudeUsage", async () => {
      await A.claudeUsageLoad();
    });
  },

  claudeConnect() {
    run("claudeConnect", async () => {
      const session = await inv("claude_login_start");
      if (!session || !session.url || !session.state) throw new Error(t("claudeLoginError"));
      S.claudeLogin = { state: session.state, startedAt: Date.now(), done: false };
      render();
      inv("open_url", { url: session.url }).catch(() => {});
      clearInterval(A._claudeTimer);
      A._claudeTimer = setInterval(async () => {
        if (!S.claudeLogin) {
          clearInterval(A._claudeTimer);
          return;
        }
        // C-F9: the poll must not run forever — 10 minutes, then an honest error.
        if (Date.now() - S.claudeLogin.startedAt >= LOGIN_TIMEOUT_MS) {
          clearInterval(A._claudeTimer);
          S.claudeLogin = null;
          toast(t("loginTimeout"), true);
          render();
          return;
        }
        try {
          const result = await inv("claude_login_status", { stateToken: S.claudeLogin.state });
          if (!S.claudeLogin) return;
          if (result.status === "ok") {
            clearInterval(A._claudeTimer);
            S.claudeLogin = null;
            toast(t("done"));
            await A.claudeUsageLoad().catch(() => {});
            A.modelsLoad();
          } else if (result.status === "error") {
            clearInterval(A._claudeTimer);
            S.claudeLogin = null;
            toast(t("claudeLoginError"), true);
          }
          render();
        } catch (error) {
          clearInterval(A._claudeTimer);
          S.claudeLogin = null;
          toast(String(error), true);
          render();
        }
      }, 2000);
    });
  },

  claudeCancel() {
    const login = S.claudeLogin;
    if (!login) return;
    clearInterval(A._claudeTimer);
    S.claudeLogin = null;
    render();
    inv("claude_login_cancel", { stateToken: login.state }).catch(() => {});
  },

  claudeDisconnect() {
    // Destructive: the engine-written auth files are deleted, so the account
    // must be reconnected. Same confirmation pattern as account deletion.
    if (!window.confirm(t("confirmClaudeDisconnect"))) return;
    run("claudeDisconnect", async () => {
      const result = await inv("claude_disconnect");
      S.claude = null;
      S.lastClaudeUsageAt = 0;
      toast(`${t("claudeDisconnected")} (${(result && result.removed) || 0})`);
      await A.claudeUsageLoad().catch(() => {});
      A.modelsLoad();
    });
  },

  claudeSaveKeys() {
    // Read fields before run() rebuilds the page.
    const enabledNode = document.getElementById("claude-enabled");
    const keyNode = document.getElementById("claude-key");
    const claudeEnabled = enabledNode ? enabledNode.checked : !!S.settings.claudeEnabled;
    const claudeApiKey = keyNode ? keyNode.value.trim() : "";
    const claudeExtrasNode = document.getElementById("claude-extra-keys");
    const claudeKeys = claudeExtrasNode
      ? claudeExtrasNode.value.split("\n").map((line) => line.trim()).filter(Boolean)
      : (S.settings.claudeKeys || []);
    run("claudeKeys", async () => {
      S.settings = await inv("settings_set", { settings: { ...S.settings, claudeEnabled, claudeApiKey, claudeKeys } });
      toast(t("done"));
      A.claudeUsageLoad().catch(() => {});
    });
  },

  antigravityUsageLoad() {
    S.lastAntigravityAt = Date.now();
    return inv("antigravity_metrics").then((metrics) => {
      S.antigravity = metrics;
    });
  },

  antigravityRefresh() {
    run("antigravityUsage", async () => {
      await A.antigravityUsageLoad();
    });
  },

  antigravityConnect() {
    run("antigravityConnect", async () => {
      const session = await inv("antigravity_login_start");
      if (!session || !session.url || !session.state) throw new Error(t("antigravityLoginError"));
      S.antigravityLogin = { state: session.state, startedAt: Date.now(), done: false };
      render();
      inv("open_url", { url: session.url }).catch(() => {});
      clearInterval(A._antigravityTimer);
      A._antigravityTimer = setInterval(async () => {
        if (!S.antigravityLogin) {
          clearInterval(A._antigravityTimer);
          return;
        }
        // C-F9: the poll must not run forever — 10 minutes, then an honest error.
        if (Date.now() - S.antigravityLogin.startedAt >= LOGIN_TIMEOUT_MS) {
          clearInterval(A._antigravityTimer);
          S.antigravityLogin = null;
          toast(t("loginTimeout"), true);
          render();
          return;
        }
        try {
          const result = await inv("antigravity_login_status", { stateToken: S.antigravityLogin.state });
          if (!S.antigravityLogin) return;
          if (result.status === "ok") {
            clearInterval(A._antigravityTimer);
            S.antigravityLogin = null;
            toast(t("done"));
            await A.antigravityUsageLoad().catch(() => {});
            A.modelsLoad();
          } else if (result.status === "error") {
            clearInterval(A._antigravityTimer);
            S.antigravityLogin = null;
            toast(t("antigravityLoginError"), true);
          }
          render();
        } catch (error) {
          clearInterval(A._antigravityTimer);
          S.antigravityLogin = null;
          toast(String(error), true);
          render();
        }
      }, 2000);
    });
  },

  antigravityCancel() {
    const login = S.antigravityLogin;
    if (!login) return;
    clearInterval(A._antigravityTimer);
    S.antigravityLogin = null;
    render();
    inv("antigravity_login_cancel", { stateToken: login.state }).catch(() => {});
  },

  antigravityPriority(name, priority) {
    const account = ((S.antigravity && S.antigravity.accounts) || []).find((item) => item.name === name);
    if (!account) return;
    run("antigravityPriority", async () => {
      const result = await inv("antigravity_account_action", {
        action: "priority",
        name,
        value: Number.isFinite(priority) ? priority : account.priority + 1,
      });
      if (!result || !result.ok) throw new Error(t("error"));
      await A.antigravityUsageLoad();
      render();
    });
  },

  /// Bind one account to one egress proxy. Google ties an OAuth grant to the
  /// address it was issued from, so pinning each account to its own egress
  /// keeps that stable and stops one banned address from sinking the pool.
  antigravityProxy(name) {
    const account = ((S.antigravity && S.antigravity.accounts) || []).find((item) => item.name === name);
    if (!account) return;
    const current = account.proxyUrl || "";
    const next = window.prompt(t("proxyPrompt"), current);
    if (next === null) return;
    run("antigravityProxy", async () => {
      const result = await inv("antigravity_account_action", {
        action: "proxy",
        name,
        proxy: next.trim(),
      });
      if (!result || !result.ok) throw new Error(t("error"));
      await A.antigravityUsageLoad();
      render();
    });
  },

  antigravityPause(name) {
    const account = ((S.antigravity && S.antigravity.accounts) || []).find((item) => item.name === name);
    if (!account) return;
    run("antigravityPause", async () => {
      const result = await inv("antigravity_account_action", {
        action: account.disabled ? "resume" : "pause",
        name,
        authIndex: account.authIndex,
      });
      if (!result || !result.ok) throw new Error(t("error"));
      toast(t("done"));
      await A.antigravityUsageLoad();
      render();
    });
  },

  antigravityRemove(name) {
    if (!window.confirm(t("confirmAntigravityRemove"))) return;
    run("antigravityRemove", async () => {
      const result = await inv("antigravity_account_action", { action: "remove", name });
      if (!result || !result.ok) throw new Error(t("error"));
      S.models = null;
      toast(t("done"));
      await A.antigravityUsageLoad();
      A.modelsLoad();
      render();
    });
  },

  antigravityProbe(name) {
    const account = ((S.antigravity && S.antigravity.accounts) || []).find((item) => item.name === name);
    if (!account) return;
    // One timeout can quarantine several models of the same account: release
    // every first-token cooldown, or the account stays quarantined after a
    // successful probe.
    const models = (account.cooldowns || [])
      .filter((item) => item.http_status === 504)
      .map((item) => item.model_key)
      .filter(Boolean);
    run("antigravityProbe", async () => {
      const result = await inv("antigravity_account_action", {
        action: "probe",
        name,
        authIndex: account.authIndex,
        models,
      });
      toast(result && result.ok ? t("done") : t("error"), !(result && result.ok));
      await A.antigravityUsageLoad();
      render();
    });
  },

  antigravityWarmup(name) {
    const account = ((S.antigravity && S.antigravity.accounts) || []).find((item) => item.name === name);
    if (!account) return;
    run("antigravityWarmup", async () => {
      const result = await inv("antigravity_account_action", {
        action: "warmup",
        name,
        authIndex: account.authIndex,
      });
      if (!result || !result.ok) throw new Error(t("error"));
      toast(t("done"));
      await A.antigravityUsageLoad();
      render();
    });
  },

  antigravityWarmupAll() {
    run("antigravityWarmupAll", async () => {
      await inv("antigravity_warmup_all");
      toast(t("done"));
      await A.antigravityUsageLoad();
      render();
    });
  },

  antigravityDisconnect() {
    // Destructive: the engine-written auth files are deleted, so the account
    // must be reconnected. Same confirmation pattern as Claude.
    if (!window.confirm(t("confirmAntigravityDisconnect"))) return;
    run("antigravityDisconnect", async () => {
      const result = await inv("antigravity_disconnect");
      S.antigravity = null;
      S.lastAntigravityAt = 0;
      toast(`${t("antigravityDisconnected")} (${(result && result.removed) || 0})`);
      await A.antigravityUsageLoad().catch(() => {});
      A.modelsLoad();
    });
  },

  async backupLastLoad() {
    if (S.backupLastLoaded) return;
    S.backupLastLoaded = true;
    try {
      const result = await inv("backup_last");
      S.backupLast = result && result.createdAt ? result.createdAt : null;
      if (S.section === "settings") render();
    } catch {
      // Keep the card usable even if the state file cannot be read.
    }
  },

  backupExport() {
    const passwordNode = document.getElementById("backup-password");
    const password = passwordNode ? passwordNode.value : "";
    if (!password) {
      toast(t("backupPasswordRequired"), true);
      return;
    }
    run("backup-export", async () => {
      const result = await inv("backup_export", { password });
      S.backupLast = result && result.createdAt ? result.createdAt : null;
      S.backupLastLoaded = true;
      toast(fmt(t("backupExported"), {
        path: result.path || "",
        bytes: result.bytes || 0,
      }));
    });
  },

  backupImportPick() {
    const input = document.getElementById("backup-file");
    if (input) input.click();
  },

  backupImportFile(input) {
    const file = input && input.files ? input.files[0] : null;
    if (input) input.value = "";
    if (!file) return;
    const passwordNode = document.getElementById("backup-password");
    const password = passwordNode ? passwordNode.value : "";
    if (!password) {
      toast(t("backupPasswordRequired"), true);
      return;
    }
    if (!window.confirm(t("backupImportConfirm"))) return;
    run("backup-import", async () => {
      const content = await file.text();
      // Stop the engine before replacing vault/auth files: Windows cannot
      // rename over files the gateway still has open, and a running engine
      // would keep stale credentials. Always try to start it again.
      try {
        await inv("gateway_stop");
      } catch {
        // It may already be stopped; the import remains safe.
      }
      let summary;
      try {
        summary = await inv("backup_import", { content, password });
      } finally {
        try {
          await inv("gateway_start");
        } catch {
          toast(t("backupImportRestartFailed"), true);
        }
      }
      let message = fmt(t("backupImported"), {
        tasks: summary.schedulerTasks || 0,
        accounts: summary.accounts || 0,
        auths: summary.authFiles || 0,
        settings: summary.settingsKeys || 0,
      });
      if (summary.modelSourcesIncluded) message += t("backupImportModels");
      toast(message);
      S.backupLast = Math.floor(Date.now() / 1000);
      S.backupLastLoaded = true;
      try {
        S.settings = await inv("settings_get");
        S.lang = (S.settings && S.settings.lang) === "en" ? "en" : "ru";
        await A.refreshStatus();
      } catch {
        // The import itself succeeded; the next refresh will resync state.
      }
    });
  },

  applySettings() {
    // Read fields before run() rebuilds the page.
    const langNode = document.getElementById("set-lang");
    const portNode = document.getElementById("set-port");
    const intervalNode = document.getElementById("set-interval");
    const proxyEnabledNode = document.getElementById("set-proxy-enabled");
    const proxyUrlNode = document.getElementById("set-proxy-url");
    const proxyBypassNode = document.getElementById("set-proxy-bypass");
    const streamTimeoutNode = document.getElementById("set-stream-timeout");
    const lang = langNode ? langNode.value : S.lang;
    const port = parseInt(portNode ? portNode.value : "", 10);
    const quotaInterval = parseInt(intervalNode ? intervalNode.value : "", 10);
    const proxyEnabled = proxyEnabledNode ? proxyEnabledNode.checked : !!(S.settings && S.settings.proxyEnabled);
    const proxyUrl = proxyUrlNode ? proxyUrlNode.value.trim() : ((S.settings && S.settings.proxyUrl) || "");
    const proxyBypass = proxyBypassNode ? proxyBypassNode.value.trim() : ((S.settings && S.settings.proxyBypass) || "127.0.0.1,localhost");
    const parsedTimeout = parseInt(streamTimeoutNode ? streamTimeoutNode.value : "", 10);
    const streamBootstrapTimeoutSeconds = Number.isFinite(parsedTimeout)
      ? Math.max(0, Math.min(300, parsedTimeout))
      : ((S.settings && S.settings.streamBootstrapTimeoutSeconds) ?? 180);
    run("settings", async () => {
      S.settings = await inv("settings_set", {
        settings: {
          ...S.settings,
          lang,
          port: Number.isFinite(port) ? port : S.settings.port,
          quotaInterval: Number.isFinite(quotaInterval) ? quotaInterval : S.settings.quotaInterval,
          proxyEnabled,
          proxyUrl,
          proxyBypass,
          streamBootstrapTimeoutSeconds,
        },
      });
      S.proxyUrlDraft = null;
      S.lang = lang;
      toast(t("done"));
      await A.refreshStatus();
    });
  },

  proxyUrlChanged(value) {
    S.proxyUrlDraft = value;
    const button = document.getElementById("proxy-save");
    if (!button) return;
    const saved = String((S.settings && S.settings.proxyUrl) || "").trim();
    button.hidden = String(value || "").trim() === saved;
  },

  saveProxyUrl() {
    const node = document.getElementById("set-proxy-url");
    const value = (node ? node.value : (S.proxyUrlDraft || "")).trim();
    const saved = String((S.settings && S.settings.proxyUrl) || "").trim();
    if (value === saved) {
      S.proxyUrlDraft = null;
      const button = document.getElementById("proxy-save");
      if (button) button.hidden = true;
      return;
    }
    run("proxy-save", async () => {
      S.settings = await inv("settings_set", {
        settings: { ...S.settings, proxyUrl: value },
      });
      S.proxyUrlDraft = null;
      const button = document.getElementById("proxy-save");
      if (button) button.hidden = true;
      if (node) node.value = value;
      toast(t("proxySaved"));
    });
  },

  setStrategy(value) {
    run("routing", async () => {
      S.routing = await inv("set_routing_strategy", { strategy: value });
      if (S.routing.accounts) S.accounts = S.routing.accounts;
      toast(t("done"));
    });
  },

  setScoringMode(value) {
    run("routing", async () => {
      S.routing = await inv("set_scoring_mode", { mode: value });
      if (S.routing.accounts) S.accounts = S.routing.accounts;
      toast(t("done"));
    });
  },

  // Engine-side strategy: the account order is untouched, only config.yaml
  // changes, so the gateway reloads the routing block.
  setGatewayStrategy(value) {
    run("routing", async () => {
      await inv("set_gateway_strategy", { strategy: value });
      S.settings = Object.assign({}, S.settings || {}, { gatewayStrategy: value });
      if (S.routing && S.routing.accounts) S.accounts = S.routing.accounts;
      render();
      toast(t("done"));
    });
  },

  movePriority(id, up) {
    run("order", async () => {
      S.routing = await inv("move_priority", { id, up });
      if (S.routing.accounts) S.accounts = S.routing.accounts;
      // Moving a card is what the manual order is: the planner follows the
      // list only in custom mode, and the switch happens silently otherwise.
      toast(t("orderCustom"));
    });
  },

  resetOrder() {
    run("order", async () => {
      S.routing = await inv("reset_priority");
      if (S.routing.accounts) S.accounts = S.routing.accounts;
      toast(t("done"));
    });
  },

  setRole(id, preferred, backup) {
    run("role-" + id, async () => {
      S.routing = await inv("set_account_role", { id, preferred, backup });
      if (S.routing.accounts) S.accounts = S.routing.accounts;
    });
  },

  /// Browser OAuth: the backend binds a loopback port, this opens the URL and
  /// polls until the exchange finishes. Mirrors `startBrowserLogin` on macOS.
  browserLoginStart() {
    run("browser-login", async () => {
      const session = await inv("browser_login_start");
      S.browserLogin = { id: session.id, status: "waiting", url: session.url };
      render();
      inv("open_url", { url: session.url }).catch(() => {});
      clearInterval(A._browserTimer);
      const startedAt = Date.now();
      A._browserTimer = setInterval(async () => {
        if (Date.now() - startedAt > 10 * 60 * 1000) {
          clearInterval(A._browserTimer);
          S.browserLogin = null;
          toast(t("browserLoginTimeout"), true);
          render();
          return;
        }
        try {
          const result = await inv("browser_login_status");
          if (result.status === "waiting" || result.status === "idle") return;
          clearInterval(A._browserTimer);
          S.browserLogin = null;
          if (result.status === "done") {
            S.accounts = await inv("vault_list");
            S.routing = await inv("routing_state").catch(() => S.routing);
            toast(`${t("browserLoginDone")}: ${result.account || ""}`);
          } else if (result.status === "error") {
            toast(result.error || t("browserLoginFailed"), true);
          }
          render();
        } catch (error) {
          clearInterval(A._browserTimer);
          S.browserLogin = null;
          toast(String(error), true);
          render();
        }
      }, 1000);
    });
  },

  browserLoginCancel() {
    clearInterval(A._browserTimer);
    S.browserLogin = null;
    inv("browser_login_cancel").catch(() => {});
    render();
  },

  /// Opens the paste sheet. The clipboard read is a convenience only: keeping
  /// it inside the sheet means a blocked clipboard never dead-ends the flow.
  async loginJsonPaste() {
    S.pasteLogin = { text: "" };
    render();
    let content = "";
    try {
      content = await navigator.clipboard.readText();
    } catch {
      content = "";
    }
    if (content.trim() && S.pasteLogin) {
      S.pasteLogin.text = content;
      render();
    }
  },

  loginJsonPasteClose() {
    S.pasteLogin = null;
    render();
  },

  loginJsonPasteImport() {
    const area = document.getElementById("paste-login-text");
    const content = area ? area.value : (S.pasteLogin ? S.pasteLogin.text : "");
    if (!content || !content.trim()) {
      toast(t("pasteEmpty"), true);
      return;
    }
    run("import-json", async () => {
      const result = await inv("import_json_accounts", { content });
      S.accounts = result.accounts;
      S.models = null;
      S.pool = null;
      S.claude = null;
      S.antigravity = null;
      const counts = result.result || {};
      toast(fmt(t("importJsonDone"), {
        n: counts.imported ?? 0,
        added: counts.added ?? 0,
        updated: counts.updated ?? 0,
        skipped: counts.skipped ?? 0,
        claude: counts.claude ?? 0,
        antigravity: counts.antigravity ?? 0,
      }));
      S.pasteLogin = null;
    });
  },

  deviceStart() {
    run("device", async () => {
      const session = await inv("device_login_start");
      S.deviceLogin = { ...session, done: false };
      A.deviceOpen();
      const interval = Math.max(3, session.interval || 5) * 1000;
      const startedAt = Date.now();
      clearInterval(A._deviceTimer);
      A._deviceTimer = setInterval(async () => {
        if (Date.now() - startedAt > 10 * 60 * 1000) {
          clearInterval(A._deviceTimer);
          S.deviceLogin = null;
          toast(t("deviceTimeout"), true);
          render();
          return;
        }
        try {
          const result = await inv("device_login_poll", {
            deviceAuthId: session.deviceAuthId,
            userCode: session.userCode,
          });
          if (result.done) {
            clearInterval(A._deviceTimer);
            S.accounts = result.accounts;
            S.deviceLogin = null;
            toast(`${t("addAccount")}: ${result.result}`);
            render();
          }
        } catch (error) {
          clearInterval(A._deviceTimer);
          toast(String(error), true);
        }
      }, interval);
    });
  },

  deviceOpen() {
    if (S.deviceLogin && S.deviceLogin.verificationURL) {
      inv("open_url", { url: S.deviceLogin.verificationURL }).catch(() => {});
    }
  },

  localAiConnectionsOpen() {
    S.localAi.tab = "models";
    A.go("local_ai");
  },

  async localAiConnectionsRefresh() {
    try {
      const [models, runtime] = await Promise.all([
        window.api.localAi.modelsList(), window.api.localAi.runtimeStatus(),
      ]);
      S.localAi.models = models;
      S.localAi.runtime = runtime;
    } catch (error) {
      S.localAi.error = errorText(error);
    }
    render();
    return A.modelsLoad();
  },

  localAiConnectionsCheck() {
    const alias = (id) => {
      const value = String(id || "");
      return value.startsWith("local/") ? value : `local/${value}`;
    };
    return run("localAiCheck", async () => {
      let models;
      let runtime;
      let check;
      try {
        [models, runtime] = await Promise.all([
          window.api.localAi.modelsList(),
          window.api.localAi.runtimeStatus(),
        ]);
      } catch (error) {
        // An IPC failure is not evidence of a healthy catalogue. Reporting it
        // as a pass would tell the user everything works while the app cannot
        // even read its own state.
        check = { ok: false, text: fmt(t("localAiCheckFailed"), { error: errorText(error) }) };
        S.localAi.connectionCheck = check;
        render();
        toast(check.text, true);
        return;
      }
      S.localAi.models = models || [];
      S.localAi.runtime = runtime || {};
      S.localAi.error = null;
      // The gateway is the public catalogue: this is what a client sees in
      // /v1/models, independent of what the registry says.
      const gateway = (await inv("gateway_models").catch(() => null)) || [];
      const served = gateway
        .map((model) => String((model && model.id) || ""))
        .filter((id) => id.startsWith("local/"));
      const ready = (models || [])
        .filter((model) => model.runtimeStatus === "ready")
        .map((model) => alias(model.id));
      const missing = ready.filter((id) => !served.includes(id));
      const stale = served.filter((id) => !ready.includes(id));
      if (runtime && runtime.publicationError) {
        // The alias may be visible while the last publication attempt still
        // failed (a lost reload, a failed catalogue refresh). That is not a
        // pass: the card shows the reason and the check must not contradict it.
        check = { ok: false, text: fmt(t("localAiCheckFailed"), { error: runtime.publicationError }) };
      } else if (runtime && runtime.error) {
        check = { ok: false, text: fmt(t("localAiCheckFailed"), { error: runtime.error }) };
      } else if (!runtime || !runtime.isRunning) {
        check = stale.length
          ? { ok: false, text: fmt(t("localAiCheckStale"), { models: stale.join(", ") }) }
          : { ok: true, text: t("localAiCheckStopped") };
      } else if (!ready.length) {
        check = { ok: false, text: t("localAiCheckNoReady") };
      } else if (missing.length) {
        // A model the router serves but the gateway has not republished yet is
        // a publication lag, not a dead engine: say which one it is.
        const routerAliases = ((S.localAi.apiCatalogue && S.localAi.apiCatalogue.verified
          ? S.localAi.apiCatalogue.models
          : []) || []).map(alias);
        const unpublished = missing.filter((id) => routerAliases.includes(id));
        check = unpublished.length
          ? { ok: false, text: fmt(t("localAiCheckNotPublished"), { models: unpublished.join(", ") }) }
          : { ok: false, text: fmt(t("localAiCheckMissing"), { missing: missing.join(", ") }) };
      } else if (stale.length) {
        // The engine advertises an alias that no Ready row backs any more.
        // Clients can call it and get a 404, so this is a failure even though
        // every expected alias is present.
        check = { ok: false, text: fmt(t("localAiCheckStale"), { models: stale.join(", ") }) };
      } else {
        check = { ok: true, text: fmt(t("localAiCheckOk"), { models: ready.join(", ") }) };
      }
      S.localAi.connectionCheck = check;
      render();
      if (check.ok) toast(t("done"));
      else toast(check.text, true);
    });
  },

  localAiApiCheck() {
    return run("localAiApiCheck", async () => {
      let catalogue;
      try {
        catalogue = await window.api.localAi.apiCatalogue();
      } catch (error) {
        catalogue = { models: [], verified: false, error: errorText(error) };
      }
      S.localAi.apiCatalogue = catalogue;
      render();
      if (catalogue.verified) toast(fmt(t("localAiLocalApiVerifiedToast"), { n: (catalogue.models || []).length }));
      else toast(catalogue.error || t("localAiLocalApiUnverified"), true);
    });
  },

  modelsLoad() {
    return run("models", async () => {
      // Connections can be opened without visiting the Local AI page first.
      const [localModels, localRuntime, localCatalogue] = await Promise.all([
        window.api.localAi.modelsList().catch(() => null),
        window.api.localAi.runtimeStatus().catch(() => null),
        window.api.localAi.apiCatalogue().catch(() => null),
      ]);
      if (localModels) S.localAi.models = localModels;
      if (localRuntime) S.localAi.runtime = localRuntime;
      if (localCatalogue) S.localAi.apiCatalogue = localCatalogue;
      let rawModels = [];
      try {
        rawModels = (await inv("gateway_models")) || [];
        S.modelsError = null;
      } catch (error) {
        S.models = [];
        S.modelsError = String(error && error.message ? error.message : error);
        return;
      }
      // Dedupe the gateway list by id first; the provider lists below reuse the
      // same set so a model served by two sources renders once.
      const models = [];
      const seen = new Set();
      for (const model of rawModels) {
        const id = String((model && model.id) || "");
        if (seen.has(id)) continue;
        seen.add(id);
        models.push(model);
      }
      // Claude ids are served by the gateway too, but a direct fetch keeps the
      // list fresh right after a login, before the next gateway sync.
      try {
        const claude = await inv("claude_models");
        for (const model of (claude && claude.models) || []) {
          const id = String(model.id);
          if (!seen.has(id)) {
            seen.add(id);
            models.push({ id: model.id, owned_by: "claude", displayName: model.displayName });
          }
        }
      } catch (error) {
        // Gateway down or no Claude account — the base list stays valid.
      }
      // Antigravity ids drive the row tag by membership (not by prefix), since
      // it overlaps the claude-*/gemini-*/gpt-oss id space.
      try {
        const ag = await inv("antigravity_models");
        const ids = new Set();
        for (const model of (ag && ag.models) || []) {
          const id = String(model.id);
          ids.add(id);
          if (!seen.has(id)) {
            seen.add(id);
            models.push({ id, owned_by: "antigravity", displayName: model.displayName });
          }
        }
        S.antigravityIds = ids;
      } catch (error) {
        // Gateway down or no Antigravity account — the base list stays valid.
      }
      S.models = models;
      // Keep Codex's catalog in step after a provider login/disconnect.
      if (IS_TAURI) inv("catalog_sync").catch(() => {});
    });
  },

  modelsSearch(value) {
    S.modelsQuery = value;
    const input = document.getElementById("models-search");
    const list = document.getElementById("provider-model-list");
    if (!list) {
      searchClearSync(input, value);
      render();
      return;
    }
    // Repaint the rows only: a full render() tore the focused input out from
    // under the caret on every keystroke and needed a timeout to put it back.
    // There is no count element on the redesigned screen, so the guard below
    // keeps this working if one returns.
    list.innerHTML = providerModelRowsMarkup();
    searchClearSync(input, value);
  },

  modelsClearSearch() {
    S.modelsQuery = "";
    const input = document.getElementById("models-search");
    if (input) input.value = "";
    A.modelsSearch("");
    if (input) input.focus();
  },

  openrouterModelsSearch(value) {
    S.openrouterModelsQuery = String(value || "");
    const query = S.openrouterModelsQuery.trim().toLowerCase();
    document.querySelectorAll("[data-openrouter-filter-row]").forEach((row) => {
      row.hidden = (!!S.openrouterModelsFreeOnly && row.dataset.free !== "true") || !row.dataset.search.includes(query);
    });
    searchClearSync(document.getElementById("openrouter-models-search"), S.openrouterModelsQuery);
  },

  openrouterModelsClearSearch() {
    const input = document.getElementById("openrouter-models-search");
    if (input) input.value = "";
    A.openrouterModelsSearch("");
    if (input) input.focus();
  },

  openrouterModelsFreeToggle() {
    S.openrouterModelsFreeOnly = !!document.getElementById("openrouter-models-free-only")?.checked;
    A.openrouterModelsSearch(S.openrouterModelsQuery || "");
  },


  // MARK: - Codex model pool

  async poolLoad() {
    try {
      S.pool = await inv("codex_pool_models");
      S.poolError = null;
    } catch (error) {
      S.pool = null;
      S.poolError = String(error);
    }
    render();
  },

  async poolRefresh() {
    await run("pool-refresh", async () => {
      S.pool = await inv("codex_models_refresh");
      S.poolError = null;
      poolModalRefresh();
    });
  },

  async poolOpen() {
    S.poolModal = { mode: "pool" };
    S.poolQuery = "";
    S.poolError = null;
    if (!S.pool) await A.poolLoad();
    render();
    focusPoolSearch();
  },

  async poolOpenAccount(id) {
    S.poolModal = { mode: "account", accountId: id };
    S.poolQuery = "";
    S.poolError = null;
    if (!S.pool) await A.poolLoad();
    const account = (S.accounts || []).find((a) => a.id === id);
    const selected = account ? account.selectedModels : null;
    // null = every visible pool model is on for this account.
    S.poolDraft = selected
      ? selected.slice()
      : ((S.pool && S.pool.models) || []).map((m) => m.slug);
    render();
    focusPoolSearch();
  },

  poolClose() {
    const modal = S.poolModal;
    S.poolModal = null;
    S.poolQuery = "";
    S.poolError = null;
    S.poolDraft = null;
    // Forced: Esc closes the dialog while focus is still inside its search
    // field, and the edit guard would otherwise skip this render.
    render(true);
    // When the dialog was opened from account settings, that dialog is back on
    // screen and must own focus, not the card behind it.
    const settingsCard = S.accountSettings ? document.querySelector(".account-settings-card") : null;
    const settingsField = settingsCard
      ? settingsCard.querySelector("button:not([disabled]), input:not([disabled]), select:not([disabled]), a[href]")
      : null;
    if (settingsField) { settingsField.focus(); return; }
    // Return focus to the control that opened the dialog instead of dropping it
    // on <body>, which would restart Tab from the top of the page.
    const accountId = modal && modal.mode === "account" ? modal.accountId : null;
    const trigger = accountId
      ? Array.from(document.querySelectorAll('[data-action="poolOpenAccount"]')).find((el) => el.dataset.id === accountId)
      : null;
    const target = trigger || document.querySelector('[data-action="poolOpen"]');
    if (target) target.focus();
  },

  poolSearch(value) {
    S.poolQuery = value;
    poolModalRefresh();
    searchClearSync(document.getElementById("pool-search"), value);
  },

  poolClearSearch() {
    S.poolQuery = "";
    const input = document.getElementById("pool-search");
    if (input) input.value = "";
    poolModalRefresh();
    searchClearSync(input, "");
    if (input) input.focus();
  },

  poolToggleGlobal(slug, enabled) {
    run("pool-toggle-" + slug, async () => {
      const result = await inv("set_pool_model", { slug, enabled });
      S.pool = result.pool;
      S.accounts = result.accounts;
      if (result.catalogError) toast(result.catalogError, true);
      // The modal list patches in place: the search field may hold focus.
      poolModalRefresh();
    });
  },

  poolToggleAccount(slug) {
    const draft = new Set(S.poolDraft || []);
    if (draft.has(slug)) draft.delete(slug);
    else draft.add(slug);
    S.poolDraft = Array.from(draft);
    poolModalRefresh();
  },

  // Both buttons act on the filtered list, so a search narrows what
  // select-all/clear touch. Clearing is allowed; Save blocks an empty draft.
  poolSelectAll() {
    S.poolDraft = poolFilteredModels().map((m) => m.slug);
    poolModalRefresh();
  },

  poolClearAll() {
    S.poolDraft = [];
    poolModalRefresh();
  },

  poolSaveAccount() {
    const modal = S.poolModal;
    if (!modal || modal.mode !== "account") return;
    const selected = (S.poolDraft || []).slice();
    if (!selected.length) return;
    run("pool-save-" + modal.accountId, async () => {
      const result = await inv("save_account_models", { id: modal.accountId, selected });
      S.accounts = result.accounts;
      S.pool = result.pool;
      if (result.catalogError) toast(result.catalogError, true);
      A.poolClose();
    });
  },

  async poolApply() {
    await run("pool-apply", async () => {
      const result = await inv("apply_codex_models");
      S.pool = result.pool;
      S.accounts = result.accounts;
      if (result.catalogError) toast(result.catalogError, true);
      else toast(t("done"));
      poolModalRefresh();
    });
  },

  instancesLoad() {
    run("instances", async () => {
      S.instancesData = await inv("instances_list");
    });
  },

  instanceCreate() {
    const input = document.getElementById("instance-name");
    const name = input ? input.value.trim() : "";
    if (!name) return;
    run("instance-create", async () => {
      S.instancesData = await inv("instance_create", { name });
      toast(t("done"));
    });
  },

  async instanceDelete(id) {
    // The confirmation must name the instance, like account deletion.
    const instance = (S.instancesData || []).find((item) => item.id === id);
    const name = (instance && instance.name) || id;
    if (!window.confirm(fmt(t("confirmDeleteInstance"), { name }))) return;
    run("instance-delete", async () => {
      S.instancesData = await inv("instance_delete", { id });
    });
  },

  instanceBind(id, accountId) {
    run("instance-bind", async () => {
      S.instancesData = await inv("instance_bind", { id, accountId: accountId || null });
    });
  },

  instanceLaunch(id) {
    run("instance-launch", async () => {
      const home = await inv("instance_launch", { id });
      toast(`${t("instanceLaunch")}: ${home}`);
    });
  },

  schedulerLoad() {
    run("scheduler", async () => {
      try {
        const [tasks, history] = await Promise.all([
          inv("scheduler_tasks"),
          inv("scheduler_history", { page: 1, limit: 50 }).catch(() => null),
        ]);
        S.scheduler = {
          path: (S.schedulerSummary && S.schedulerSummary.path) || "",
          tasks: Array.isArray(tasks) ? tasks : [],
          history: history && Array.isArray(history.items) ? history.items : [],
        };
        S.schedulerHistoryPage = 1;
        S.schedulerHistoryMore = !!(history && history.hasMore);
        S.schedulerResults = {};
        S.schedulerError = null;
      } catch (error) {
        // Older backend: keep the page usable with the compatibility command.
        try {
          S.scheduler = await inv("scheduler_list");
          S.schedulerHistoryMore = false;
          S.schedulerError = null;
        } catch (fallbackError) {
          S.schedulerError = errorText(fallbackError || error);
        }
      }
    });
  },

  schedulerModelsLoad() {
    run("sched-models", async () => {
      try {
        S.schedulerModels = await inv("scheduler_models");
        S.schedulerModelsError = null;
      } catch (error) {
        S.schedulerModels = null;
        S.schedulerModelsError = errorText(error);
      }
    });
  },

  schedulerToggleResult(id) {
    S.schedulerOpen = S.schedulerOpen === id ? null : id;
    render();
  },

  schedulerResultLoad(id) {
    run("scheduler-result-" + id, async () => {
      const entry = await inv("scheduler_result", { id });
      S.schedulerResults = { ...(S.schedulerResults || {}), [id]: entry };
    });
  },

  schedulerHistoryMore() {
    run("scheduler-history-more", async () => {
      const next = (S.schedulerHistoryPage || 1) + 1;
      const page = await inv("scheduler_history", { page: next, limit: 50 });
      if (!page || !Array.isArray(page.items)) return;
      S.scheduler = {
        ...(S.scheduler || {}),
        history: [...((S.scheduler && S.scheduler.history) || []), ...page.items],
      };
      S.schedulerHistoryPage = next;
      S.schedulerHistoryMore = !!page.hasMore;
    });
  },

  schedulerEdit(id) {
    const task = id ? ((S.scheduler && S.scheduler.tasks) || []).find((item) => item.id === id) : null;
    S.schedulerForm = task
      ? {
        id: task.id,
        name: task.name,
        prompt: task.prompt,
        model: task.model,
        reasoningEffort: task.reasoningEffort || "",
        intervalMinutes: task.intervalMinutes,
        scheduleKind: task.scheduleKind || "interval",
        cronExpression: task.cronExpression || "",
        timeZone: task.timeZone || "",
        workingDirectory: task.workingDirectory || "",
        includeGitContext: !!task.includeGitContext,
        maxTokens: task.maxTokens || 0,
        retryLimit: task.retryLimit || 0,
        retryDelayMinutes: task.retryDelayMinutes || 5,
        dailyTokenLimit: task.dailyTokenLimit || 0,
        enabled: task.enabled,
      }
      : {
        id: "", name: "", prompt: "", model: "", reasoningEffort: "", intervalMinutes: 60,
        scheduleKind: "interval", cronExpression: "", timeZone: "",
        workingDirectory: "", includeGitContext: false, maxTokens: 0,
        retryLimit: 0, retryDelayMinutes: 5, dailyTokenLimit: 0, enabled: true,
        templateId: "", variables: null,
      };
    render();
    if (!S.schedulerModels) A.schedulerModelsLoad();
  },

  schedulerTemplateApply(id) {
    if (!S.schedulerForm) return;
    const template = schedulerTemplate(id);
    if (!template) {
      S.schedulerForm = {
        ...S.schedulerForm,
        templateId: "",
        variables: null,
      };
      render();
      return;
    }
    S.schedulerForm = {
      ...S.schedulerForm,
      templateId: template.id,
      name: t(template.nameKey),
      prompt: template.prompt,
      scheduleKind: template.scheduleKind,
      cronExpression: template.cronExpression || "",
      intervalMinutes: template.intervalMinutes,
      timeZone: S.schedulerForm.timeZone || "",
      variables: Object.fromEntries(template.variables.map((variable) => [variable, ""])),
    };
    render();
  },

  schedulerVarInput(variable, value) {
    if (!S.schedulerForm || !S.schedulerForm.variables) return;
    if (!(variable in S.schedulerForm.variables)) return;
    S.schedulerForm.variables[variable] = value;
  },

  schedulerKindChanged(kind) {
    if (S.schedulerForm) S.schedulerForm.scheduleKind = kind === "cron" ? "cron" : "interval";
    const interval = document.getElementById("sched-interval-row");
    const cron = document.getElementById("sched-cron-row");
    if (interval) interval.style.display = kind === "cron" ? "none" : "";
    if (cron) cron.style.display = kind === "cron" ? "" : "none";
  },

  schedulerFormClose() {
    S.schedulerForm = null;
    S.schedulerModelsError = null;
    render();
  },

  schedulerFormSave() {
    const form = S.schedulerForm || {};
    const value = (id) => {
      const node = document.getElementById(id);
      return node && typeof node.value === "string" ? node.value : "";
    };
    // Read the fields before run(): its first render rebuilds the modal.
    const name = value("sched-name").trim();
    let prompt = value("sched-prompt").trim();
    const model = value("sched-model").trim();
    const reasoningEffort = value("sched-effort").trim();
    const scheduleKind = value("sched-schedule-kind") === "cron" ? "cron" : "interval";
    const cronExpression = value("sched-cron").trim().replace(/\s+/g, " ");
    const timeZone = value("sched-timezone").trim();
    const intervalMinutes = parseInt(value("sched-interval"), 10) || 60;
    const workingDirectory = value("sched-workdir").trim();
    const gitNode = document.getElementById("sched-git-context");
    const includeGitContext = !!(gitNode && gitNode.checked);
    const maxTokens = parseInt(value("sched-max-tokens"), 10) || 0;
    const retryLimit = parseInt(value("sched-retries"), 10) || 0;
    const retryDelayMinutes = parseInt(value("sched-retry-delay"), 10) || 5;
    // 0 means "no limit"; anything else must be a whole 1..1,000,000 value.
    // A cleared field is not a valid limit: the user has to type 0.
    const dailyLimitRaw = value("sched-daily-limit").trim();
    const dailyTokenLimit = dailyLimitRaw === "" ? NaN : Number(dailyLimitRaw);
    const enabledNode = document.getElementById("sched-enabled");
    const enabled = !!(enabledNode && enabledNode.checked);
    if (!name || !prompt || !model) {
      toast(t("schedulerRequired"), true);
      return;
    }
    if (scheduleKind === "interval" && (!Number.isFinite(intervalMinutes) || intervalMinutes < 1)) {
      toast(t("schedulerInterval"), true);
      return;
    }
    if (scheduleKind === "cron" && cronExpression.split(" ").filter(Boolean).length !== 5) {
      toast(t("schedulerCronInvalid"), true);
      return;
    }
    if (!Number.isInteger(dailyTokenLimit) || dailyTokenLimit < 0 || dailyTokenLimit > 1000000) {
      toast(t("schedulerDailyLimitInvalid"), true);
      return;
    }
    // A template is rendered in the renderer: the backend stores the final
    // prompt and never needs to know about {{placeholders}}.
    if (!form.id && form.templateId) {
      const template = schedulerTemplate(form.templateId);
      if (template) {
        for (const variable of template.variables) {
          const raw = (form.variables && form.variables[variable]) || "";
          const replacement = raw.trim();
          if (!replacement) {
            toast(t("schedulerVariableRequired"), true);
            return;
          }
          prompt = prompt.split(`{{${variable}}}`).join(replacement);
        }
      }
    }
    const task = {
      id: form.id || "",
      name,
      prompt,
      model,
      reasoningEffort: reasoningEffort || null,
      scheduleKind,
      cronExpression: scheduleKind === "cron" ? cronExpression : null,
      timeZone: timeZone || null,
      workingDirectory: workingDirectory || null,
      includeGitContext,
      maxTokens: maxTokens > 0 ? maxTokens : null,
      retryLimit,
      retryDelayMinutes,
      dailyTokenLimit: dailyTokenLimit > 0 ? dailyTokenLimit : null,
      intervalMinutes,
      enabled,
    };
    run("sched-save", async () => {
      S.scheduler = await inv("scheduler_save", { task });
      S.schedulerError = null;
      S.schedulerForm = null;
      toast(t("done"));
    });
  },

  schedulerToggle(id, enabled) {
    const task = ((S.scheduler && S.scheduler.tasks) || []).find((item) => item.id === id);
    if (!task) return;
    run("sched-toggle-" + id, async () => {
      S.scheduler = await inv("scheduler_save", { task: { ...task, enabled } });
      S.schedulerError = null;
      toast(t("done"));
    });
  },

  schedulerRunNow(id) {
    run("sched-run-" + id, async () => {
      const name = schedulerTaskName(S.scheduler, id);
      const result = await inv("scheduler_run_now", { id });
      // A busy scheduler queues the request instead of starting it right away:
      // the snapshot goes to the queue bar, the task list stays untouched.
      if (result && result.status === "queued") {
        S.queue = result;
        toast(fmt(t("schedulerRunQueued"), { name }));
        schedulerQueuePoll();
        return;
      }
      S.scheduler = result;
      S.schedulerError = null;
      S.schedulerOpen = id;
      toast(t("done"));
    });
  },

  // Dashboard/tray entry point: one serial run of the earliest due/enabled
  // task. The scheduler page opens so the result is visible immediately.
  schedulerRunNext() {
    run("sched-run-next", async () => {
      if (!S.scheduler) {
        S.scheduler = await inv("scheduler_list");
      }
      const task = schedulerNextTask(S.scheduler);
      if (!task) {
        toast(t("dashNoTasks"));
        return;
      }
      S.section = "scheduler";
      S.busy["sched-run-" + task.id] = true;
      try {
        const result = await inv("scheduler_run_now", { id: task.id });
        if (result && result.status === "queued") {
          S.queue = result;
          toast(fmt(t("schedulerRunQueued"), { name: task.name }));
          schedulerQueuePoll();
          return;
        }
        S.scheduler = result;
        S.schedulerError = null;
        S.schedulerOpen = task.id;
        toast(fmt(t("dashRunNextDone"), { name: task.name }));
      } finally {
        S.busy["sched-run-" + task.id] = false;
      }
    });
  },

  // Stops the active run and drops every waiting request. The command answers
  // with `{status:"cancelling"|"idle"}` plus the new queue contents.
  schedulerCancel() {
    run("sched-cancel", async () => {
      const wasActive = schedulerQueueActive(S.queue);
      const result = await inv("scheduler_cancel");
      const snapshot = result && typeof result === "object" ? result : null;
      if (snapshot) {
        S.queue = {
          queued: Array.isArray(snapshot.queued) ? snapshot.queued : [],
          running: snapshot.running || null,
          cancelling: snapshot.status === "cancelling" || !!snapshot.cancelling,
        };
      }
      const cancelled = S.queue
        ? !!S.queue.cancelling || !!S.queue.running || schedulerQueuedIds(S.queue).length > 0
        : wasActive;
      toast(t(cancelled ? "schedulerCancelDone" : "schedulerCancelIdle"));
      schedulerQueuePoll();
      schedulerListQuiet();
    });
  },

  schedulerDelete(id) {
    const task = ((S.scheduler && S.scheduler.tasks) || []).find((item) => item.id === id);
    const name = (task && task.name) || id;
    if (!window.confirm(fmt(t("confirmDeleteTask"), { name }))) return;
    run("sched-delete-" + id, async () => {
      S.scheduler = await inv("scheduler_delete", { id });
      if (S.schedulerOpen === id) S.schedulerOpen = null;
      toast(t("done"));
    });
  },

  autostartToggle(enabled) {
    run("autostart", async () => {
      S.autostart = await inv("autostart_set", { enabled });
      toast(t("done"));
    });
  },

  notifyToggle(enabled) {
    run("notify", async () => {
      S.settings = await inv("settings_set", {
        settings: { ...S.settings, notifications: enabled },
      });
    });
  },

  /// Providers board: open one provider's own page, or go back to the list.
  /// `localAI` is its own section, so the row navigates instead of opening a
  /// provider page.
  providerOpen(id) {
    if (id === "localAI") {
      S.section = "local_ai";
      sectionLoads(S.section);
      render();
      return;
    }
    S.providerRoute = id || null;
    render();
  },

  providerBack() {
    S.providerRoute = null;
    S.providerSection = null;
    render();
  },

  /// Chip picker on a provider page. The cards are one scroll, so a chip
  /// scrolls to its card instead of swapping the content out.
  providerSection(key) {
    S.providerSection = key ? `${key}Section` : null;
    render();
    const target = document.querySelector(`[data-provider-section="${key}"]`);
    if (target && target.scrollIntoView) target.scrollIntoView({ block: "start" });
  },

  /// First-token failover switch. Off stores 0, which the engine reads as
  /// "never fail over"; on restores the default window.
  firstTokenFailoverToggle(enabled) {
    const seconds = enabled ? 180 : 0;
    run("first-token", async () => {
      S.settings = await inv("settings_set", {
        settings: { ...S.settings, streamBootstrapTimeoutSeconds: seconds },
      });
    });
  },

  /// Auto-continue after a capacity error. The chips read it from the status
  /// payload, so the next bridge tick picks a change up without a restart.
  autoRetryToggle(enabled) {
    run("auto-retry", async () => {
      S.settings = await inv("settings_set", {
        settings: { ...S.settings, autoRetryEnabled: enabled },
      });
    });
  },

  /// Start the API service together with the app. macOS keeps this in
  /// `gatewayAutoStart`; the two must stay named the same way in settings.
  gatewayAutoStartToggle(enabled) {
    run("gateway-auto-start", async () => {
      S.settings = await inv("settings_set", {
        settings: { ...S.settings, gatewayAutoStart: enabled },
      });
    });
  },

  notifyDetailToggle(key, enabled) {
    if (["notifyLowQuota", "notifyScheduler", "notifyQuotaReset", "notifyPoolSwitch", "notifyKeyHealth"].indexOf(key) < 0) return;
    run("notify-detail", async () => {
      S.settings = await inv("settings_set", {
        settings: { ...S.settings, [key]: enabled },
      });
    });
  },

  islandToggle(enabled) {
    S.settings = { ...(S.settings || {}), islandVisible: enabled };
    render();
    run("island", async () => {
      S.settings = await inv("settings_set", { settings: { ...S.settings } });
    });
  },

  taskbarWidgetToggle(enabled) {
    if (S.busy["taskbar-widget"]) return;
    const previous = S.settings?.taskbarWidgetVisible === true;
    // Keep sibling full-settings saves from sending the old widget value.
    S.settings = { ...(S.settings || {}), taskbarWidgetVisible: enabled };
    return run("taskbar-widget", async () => {
      try {
        S.settings = await inv("settings_set", { settings: { ...S.settings } });
      } catch (error) {
        S.settings = { ...S.settings, taskbarWidgetVisible: previous };
        throw error;
      }
    }).finally(() => render(true));
  },

  islandAutoCollapse(seconds) {
    if ([0, 5, 10, 15, 20].indexOf(seconds) < 0) return;
    S.settings = { ...(S.settings || {}), islandAutoCollapseSeconds: seconds };
    render();
    run("island-timer", async () => {
      S.settings = await inv("settings_set", { settings: { ...S.settings } });
    });
  },

  // Persisted per-card visibility. The optimistic update keeps the checkbox
  // responsive; a failed save surfaces as a toast.
  dashboardCardToggle(setting, enabled) {
    if (DASHBOARD_CARD_SETTINGS.indexOf(setting) < 0) return;
    S.settings = { ...(S.settings || {}), [setting]: enabled };
    render();
    run("dashboard-cards", async () => {
      S.settings = await inv("settings_set", { settings: { ...S.settings } });
    });
  },

  // MARK: Updater

  /// Two states of the sidebar control: quiet «Проверить обновление», and the
  /// gold CTA «Обновить» as soon as a newer release is known.
  updateButton() {
    const button = document.getElementById("update-btn");
    const label = document.getElementById("update-label");
    if (!button || !label) return;
    const newer = !!(S.update && S.update.newer);
    button.classList.toggle("primary", newer);
    label.textContent = newer ? t("update") : t("updateCheck");
  },

  async updateOpen() {
    const modal = document.getElementById("update-modal");
    const title = document.getElementById("update-title");
    const sub = document.getElementById("update-sub");
    const notes = document.getElementById("update-notes");
    const apply = document.getElementById("update-apply");
    const cancel = document.getElementById("update-cancel");
    modal.hidden = false;
    A._updateApplying = false;
    if (cancel) cancel.disabled = false;
    title.textContent = t("updateChecking");
    sub.textContent = "";
    notes.textContent = "";
    notes.style.display = "none";
    apply.style.display = "none";
    try {
      const result = await inv("update_check", { force: true });
      S.update = result;
      if (result.newer) {
        title.textContent = fmt(t("updateAvailable"), { v: result.version });
        const installed = result.current || (S.info && S.info.version) || "";
        sub.textContent = `${installed} → ${result.version}`;
        notes.textContent = result.notes || "";
        notes.style.display = "block";
        apply.style.display = "";
      } else {
        // The release feed can lag behind a pre-release build, so the "up to
        // date" line names the installed version, never the published one.
        const installed = result.current || (S.info && S.info.version) || result.version;
        title.textContent = fmt(t("updateUpToDate"), { v: installed });
      }
      A.updateButton();
    } catch (error) {
      title.textContent = t("updateFailed");
      sub.textContent = String(error && error.message ? error.message : error);
    }
  },

  // MARK: - Local AI Actions

  async localAiLoad() {
    try {
      const [hw, models, rt, dls, migration, install, registry, catalogue] = await Promise.all([
        window.api.localAi.hardwareInfo().catch(() => null),
        window.api.localAi.modelsList().catch(() => []),
        window.api.localAi.runtimeStatus().catch(() => null),
        window.api.localAi.downloadsList().catch(() => []),
        window.api.localAi.migrationReport().catch(() => null),
        window.api.localAi.runtimeInstallStatus().catch(() => null),
        window.api.localAi.registryHealth().catch(() => null),
        window.api.localAi.apiCatalogue().catch(() => null),
      ]);
      if (hw) S.localAi.hardware = hw;
      if (models) S.localAi.models = models;
      if (registry) S.localAi.registry = registry;
      if (rt) S.localAi.runtime = rt;
      if (catalogue) S.localAi.apiCatalogue = catalogue;
      if (migration) S.localAi.migration = migration;
      if (install) S.localAi.install = install;
      if (dls) {
        S.localAi.downloads = dls;
        S.localAi.activeDownloadCount = dls.filter(isDownloadActive).length;
      }
      // The token never touches localStorage: the backend keeps it encrypted
      // (DPAPI on Windows) and the UI only learns whether one is stored.
      if (!S.localAi.hfToken) {
        try {
          const stored = await window.api.localAi.hfTokenStatus();
          S.localAi.hfToken = stored ? "__stored__" : "";
        } catch {}
      }
      render();
    } catch (e) {
      console.error("localAiLoad failed", e);
    }
  },

  async localAiPoll() {
    if (S.section !== "local_ai") return;
    // A hung engine can make the status+metrics round trip outlast the 2 s
    // interval. One in-flight poll keeps requests from stacking.
    if (A._localAiPollBusy) return;
    A._localAiPollBusy = true;
    try {
      const [rt, dls, install] = await Promise.all([
        window.api.localAi.runtimeStatus().catch(() => null),
        window.api.localAi.downloadsList().catch(() => null),
        window.api.localAi.runtimeInstallStatus().catch(() => null),
      ]);
      let changed = false;
      if (rt && JSON.stringify(rt) !== JSON.stringify(S.localAi.runtime)) {
        const wasRunning = !!(S.localAi.runtime && S.localAi.runtime.isRunning);
        S.localAi.runtime = rt;
        // A fresh engine has a new router process, so the previous catalogue
        // answer no longer describes it.
        if (wasRunning !== !!rt.isRunning) S.localAi.apiCatalogue = null;
        changed = true;
      }
      if (install && JSON.stringify(install) !== JSON.stringify(S.localAi.install)) {
        S.localAi.install = install;
        changed = true;
      }
      if (dls) {
        const activeCount = dls.filter(isDownloadActive).length;
        if (activeCount !== S.localAi.activeDownloadCount || JSON.stringify(dls) !== JSON.stringify(S.localAi.downloads)) {
          // Transition-driven refresh: the model list is re-read exactly when
          // the last active transfer finished, not on a guessed timer.
          const hadActive = (S.localAi.downloads || []).some(isDownloadActive);
          const hasActive = activeCount > 0;
          if (hadActive && !hasActive) {
            const models = await window.api.localAi.modelsList().catch(() => null);
            if (models) S.localAi.models = models;
          }
          S.localAi.downloads = dls;
          S.localAi.activeDownloadCount = activeCount;
          changed = true;
        }
      }
      // The direct-access card needs one answer per engine generation: the
      // router list is stable while the process lives, and re-probing it on
      // every poll would only add 401-free noise.
      if (rt && rt.isRunning && S.localAi.tab === "runtime" && !S.localAi.apiCatalogue) {
        const catalogue = await window.api.localAi.apiCatalogue().catch(() => null);
        if (catalogue) {
          S.localAi.apiCatalogue = catalogue;
          changed = true;
        }
      }
      // Metrics are loopback-only and unnecessary on other tabs: poll them
      // only while the Runtime tab is visible and the engine is running.
      if (rt && rt.isRunning && S.localAi.tab === "runtime") {
        try {
          const metrics = await window.api.localAi.runtimeMetrics();
          if (JSON.stringify(metrics) !== JSON.stringify(S.localAi.metrics) || S.localAi.metricsError) {
            S.localAi.metrics = metrics;
            S.localAi.metricsError = null;
            changed = true;
          }
        } catch (e) {
          const message = errorText(e);
          if (message !== S.localAi.metricsError) {
            S.localAi.metricsError = message;
            changed = true;
          }
        }
      } else if (S.localAi.metrics || S.localAi.metricsError) {
        S.localAi.metrics = null;
        S.localAi.metricsError = null;
        changed = true;
      }
      // The Console is the tail of the engine log. It is refreshed in place so
      // that a full re-render cannot reset a reader's scroll position.
      if (S.localAi.tab === "runtime") {
        try {
          const logs = await window.api.localAi.runtimeLogs(500);
          const signature = JSON.stringify(logs);
          if (signature !== S.localAi.logsSignature) {
            S.localAi.logs = Array.isArray(logs) ? logs : [];
            S.localAi.logsSignature = signature;
            updateRuntimeLogBox();
          }
        } catch (e) {
          // Keep the last good console when the engine log cannot be read.
        }
      }
      if (changed) {
        render();
      }
    } catch (e) {
      // silent
    } finally {
      A._localAiPollBusy = false;
    }
  },

  localAiTab(tab) {
    S.localAi.tab = tab;
    if (tab === "runtime") {
      // Show the tail immediately instead of waiting up to a poll interval.
      loadRuntimeLogs();
    }
    if (tab === "catalog" && !S.localAi.catalogSearched && !S.localAi.catalogLoading) {
      render();
      A.localAiHfSearch();
    } else {
      render();
    }
  },

  // The search field must keep focus and caret while the list narrows, so only
  // the result block is repainted instead of the whole board.
  localAiSearch(query) {
    S.localAi.searchQuery = query;
    const input = document.getElementById("local-ai-search");
    const list = document.getElementById("local-ai-model-list");
    if (!list) {
      searchClearSync(input, query);
      render();
      return;
    }
    list.innerHTML = localAiModelListMarkup();
    searchClearSync(input, query);
  },

  localAiClearSearch() {
    S.localAi.searchQuery = "";
    const input = document.getElementById("local-ai-search");
    if (input) {
      input.value = "";
      input.focus();
    }
    const list = document.getElementById("local-ai-model-list");
    if (list) list.innerHTML = localAiModelListMarkup();
    searchClearSync(input, "");
  },

  async localAiImport() {
    try {
      const selected = await inv("plugin:dialog|open", {
        options: {
          multiple: false,
          directory: false,
          filters: [{ name: "GGUF Model", extensions: ["gguf"] }],
        },
      });
      const filePath = Array.isArray(selected) ? selected[0] : selected;
      if (!filePath) return;
      toast(t("loading"));
      await window.api.localAi.importFile(filePath);
      const models = await window.api.localAi.modelsList();
      S.localAi.models = models;
      toast(t("localAiImportSuccess"));
      render();
    } catch (e) {
      toast(errorText(e), true);
    }
  },

  async localAiStart(id) {
    if (!id) return;
    // The Mac build starts with a bundled engine. On Windows the first start
    // downloads it, so show the download instead of a frozen "Starting..." —
    // the install card on the Runtime tab reads the same status object.
    const hasEngine = Boolean(S.localAi.runtime && S.localAi.runtime.binaryPath);
    let installPoll = null;
    try {
      if (hasEngine) {
        toast(t("localAiStarting"));
      } else {
        toast(t("localAiEngineInstalling"));
        installPoll = setInterval(async () => {
          const status = await window.api.localAi.runtimeInstallStatus().catch(() => null);
          if (!status) return;
          S.localAi.install = status;
          if (S.section === "local_ai") render();
        }, 1500);
      }
      await window.api.localAi.startModel(id);
      const rt = await window.api.localAi.runtimeStatus();
      S.localAi.runtime = rt;
      render();
      // The Models page and Connections read the public catalogue, which the
      // gateway rewrites asynchronously after this transition.
      await A.modelsLoad();
      toast(t("localAiStarted"));
    } catch (e) {
      toast(localAiStartErrorText(e), true);
      const rt = await window.api.localAi.runtimeStatus().catch(() => null);
      if (rt) S.localAi.runtime = rt;
      render();
    } finally {
      if (installPoll) clearInterval(installPoll);
    }
  },

  async localAiStop() {
    try {
      await window.api.localAi.stopRuntime();
      const rt = await window.api.localAi.runtimeStatus();
      S.localAi.runtime = rt;
      S.localAi.metrics = null;
      S.localAi.metricsError = null;
      render();
      await A.modelsLoad();
      toast(t("localAiStopped"));
    } catch (e) {
      toast(errorText(e), true);
    }
  },

  async localAiRuntimeCatalogOpen() {
    S.localAi.runtimeCatalogOpen = true;
    if (S.localAi.runtimeCatalog) {
      render();
      return;
    }
    await A.localAiRuntimeCatalogLoad();
  },

  async localAiRuntimeCatalogLoad() {
    if (S.localAi.runtimeCatalogLoading) return;
    S.localAi.runtimeCatalogLoading = true;
    S.localAi.runtimeCatalogError = null;
    render();
    try {
      const releases = await window.api.localAi.runtimeCatalog();
      S.localAi.runtimeCatalog = Array.isArray(releases) ? releases : [];
    } catch (e) {
      S.localAi.runtimeCatalogError = errorText(e);
    } finally {
      S.localAi.runtimeCatalogLoading = false;
      render();
    }
  },

  async localAiRuntimeCatalogRefresh() {
    await A.localAiRuntimeCatalogLoad();
  },

  localAiRuntimeCatalogClose() {
    S.localAi.runtimeCatalogOpen = false;
    render();
  },

  /// Picks a release asset and starts the existing installer. The catalog
  /// modal closes so the Runtime card owns the single progress display.
  async localAiRuntimeCatalogInstall(tag, variantId) {
    const release = (S.localAi.runtimeCatalog || []).find((item) => item.tag === tag);
    const variant = release && (release.variants || []).find((item) => item.id === variantId);
    if (!variant) {
      toast(t("localAiRuntimeCatalogError"), true);
      return;
    }
    const install = S.localAi.install || {};
    if (["downloading", "verifying", "extracting", "validating", "publishing"].includes(install.stage)) {
      toast(t("localAiRuntimeCatalogInstalling"), true);
      return;
    }
    try {
      await window.api.localAi.runtimeInstall(variant.url, variant.sha256);
      const status = await window.api.localAi.runtimeInstallStatus().catch(() => null);
      if (status) S.localAi.install = status;
      S.localAi.runtimeCatalogOpen = false;
      toast(fmt(t("localAiRuntimeCatalogStarted"), {
        tag: release.tag,
        variant: localAiRuntimeVariantLabel(variant),
      }));
      render();
    } catch (e) {
      toast(errorText(e), true);
    }
  },

  async localAiInstallRuntime() {
    const urlInput = document.getElementById("local-ai-runtime-url");
    const shaInput = document.getElementById("local-ai-runtime-sha");
    const url = urlInput ? urlInput.value.trim() : "";
    const sha256 = shaInput ? shaInput.value.trim() : "";
    if (!url || !/^[0-9a-fA-F]{64}$/.test(sha256)) {
      toast(t("localAiRuntimeInstallInvalid"), true);
      return;
    }
    try {
      await window.api.localAi.runtimeInstall(url, sha256);
      const install = await window.api.localAi.runtimeInstallStatus().catch(() => null);
      if (install) S.localAi.install = install;
      toast(t("localAiRuntimeInstallStarted"));
      render();
    } catch (e) {
      toast(errorText(e), true);
    }
  },

  async localAiCancelRuntimeInstall() {
    try {
      await window.api.localAi.runtimeInstallCancel();
    } catch (e) {
      toast(errorText(e), true);
    }
  },

  /// The archive is never executed during install. Selecting the validated
  /// binary is an explicit user action and only possible with the engine
  /// stopped, so a running model cannot switch under an active request.
  async localAiUseInstalledRuntime() {
    const install = S.localAi.install;
    const rt = S.localAi.runtime;
    if (!install || !install.binaryPath) return;
    if (rt && rt.isRunning) {
      toast(t("localAiRuntimeStopFirst"), true);
      return;
    }
    try {
      await window.api.localAi.setBinaryPath(install.binaryPath);
      if (S.localAi.hardware) S.localAi.hardware.binaryPath = install.binaryPath;
      const status = await window.api.localAi.runtimeStatus().catch(() => null);
      if (status) S.localAi.runtime = status;
      toast(t("saved"));
      render();
    } catch (e) {
      toast(errorText(e), true);
    }
  },

  async localAiStartRuntime() {
    const models = S.localAi.models || [];
    if (models.length === 0) {
      toast(t("localAiNoModels"), true);
      return;
    }
    await A.localAiStart(models[0].id);
  },

  async localAiStopRuntime() {
    await A.localAiStop();
  },

  async localAiRestartRuntime() {
    const cur = S.localAi.runtime && S.localAi.runtime.currentModel;
    if (!cur) return;
    await A.localAiStop();
    await A.localAiStart(cur.id);
  },

  /// Copies the exact value a client must send as `model`.
  async localAiCopyId(id) {
    try {
      await navigator.clipboard.writeText(id);
      toast(t("localAiCopied"));
    } catch {
      toast(t("localAiCopyFailed"), true);
    }
  },

  async localAiOpenFolder(id) {
    let dir = (S.localAi.hardware && S.localAi.hardware.modelsDir) || "";
    if (id) {
      const m = (S.localAi.models || []).find((x) => x.id === id);
      if (m && m.filePath) {
        dir = m.filePath;
      }
    }
    if (dir) {
      try {
        await inv("reveal_path", { path: dir });
      } catch (e) {
        toast(dir);
      }
    }
  },

  async localAiDelete(id) {
    if (!id) return;
    const m = (S.localAi.models || []).find((x) => x.id === id);
    const name = m ? (m.displayName || m.name || m.id) : id;
    if (!confirm(fmt(t("localAiDeleteConfirm"), { name }))) return;
    try {
      await window.api.localAi.deleteModel(id);
      S.localAi.models = (S.localAi.models || []).filter((x) => x.id !== id);
      const rt = await window.api.localAi.runtimeStatus().catch(() => null);
      if (rt) S.localAi.runtime = rt;
      render();
      toast(t("localAiDeleted"));
    } catch (e) {
      toast(errorText(e), true);
    }
  },

  async localAiSettingsModal(id) {
    if (S.localAi.savingSettings) return;
    const model = (S.localAi.models || []).find((m) => m.id === id);
    if (!model) return;
    S.localAi.estimateGeneration = (S.localAi.estimateGeneration || 0) + 1;
    S.localAi.editingModel = JSON.parse(JSON.stringify(model));
    S.localAi.estimate = null;
    S.localAi.estimateError = null;
    render();
    // The backend reads the real layer/head geometry from the installed GGUF
    // header; a hard-coded `totalLayers: 32` used to distort the KV estimate
    // for every model that is not a 32-layer 4096-hidden llama.
    A.localAiRefreshEstimate();
  },

  localAiSettingsClose() {
    if (S.localAi.savingSettings) return;
    S.localAi.estimateGeneration = (S.localAi.estimateGeneration || 0) + 1;
    if (A._localAiEstimateTimer) {
      clearTimeout(A._localAiEstimateTimer);
      A._localAiEstimateTimer = null;
    }
    S.localAi.editingModel = null;
    S.localAi.estimate = null;
    S.localAi.estimateError = null;
    S.localAi.estimating = false;
    render();
  },

  localAiSystemPromptInput(value) {
    if (!S.localAi.editingModel) return;
    if (!S.localAi.editingModel.userSettings) S.localAi.editingModel.userSettings = {};
    // Kept in state so a re-render (profile change, memory estimate) does not
    // drop what the user typed but has not saved yet.
    S.localAi.editingModel.userSettings.systemPrompt = value;
  },

  localAiProfileChange(profile) {
    const m = S.localAi.editingModel;
    if (!m) return;
    if (!m.userSettings) m.userSettings = {};
    const s = m.userSettings;
    const preset = LOCAL_AI_PROFILE_PRESETS[profile];
    // `custom` means "keep the numbers I typed", so it only relabels them.
    s.profile = preset ? profile : "custom";
    if (preset) Object.assign(s, preset);
    // The select still owns the focus here, and the status-poll guard skips a
    // normal render while a form field is focused — the four inputs would keep
    // the previous preset next to a select that already shows the new one.
    // A repaint rebuilds the dialog, so its scroll offset would jump back to
    // the top — the chips sit above a long form.
    const card = document.getElementById("local-ai-settings-card");
    const scrollTop = card ? card.scrollTop : 0;
    render(true);
    const nextCard = document.getElementById("local-ai-settings-card");
    if (nextCard) nextCard.scrollTop = scrollTop;
    const summary = document.querySelector('details[data-sync="local-ai-setting-profile"] > summary');
    if (summary) summary.focus();
    A.localAiRefreshEstimate();
  },

  /// Keeps a `<details>` picker, its hidden value holder and the rows in sync.
  localAiSyncSelect(id, value) {
    const input = document.getElementById(id);
    if (input) input.value = value;
    const box = document.querySelector(`details[data-sync="${id}"]`);
    if (!box) return;
    const buttons = [...box.querySelectorAll(".hf-select-panel [data-action]")];
    const picked = buttons.find((button) => button.value === value);
    const label = box.querySelector("[data-selected-label]");
    if (label && picked) label.textContent = picked.textContent.trim();
    buttons.forEach((button) => button.classList.toggle("selected", button.value === value));
  },

  /// KV cache picked from the custom dropdown: the estimate reads the hidden
  /// value holder, so storing it there keeps every reader unchanged.
  localAiKvPick(value) {
    A.localAiSyncSelect("local-ai-setting-kv-cache", value);
    A.localAiEstimateInput();
  },

  /// Context/KV edits change the memory figure, so they re-estimate without a
  /// full repaint (that would drop the caret in the field being typed into).
  localAiEstimateInput() {
    const m = S.localAi.editingModel;
    if (!m) return;
    if (!m.userSettings) m.userSettings = {};
    const s = m.userSettings;
    const read = (id) => {
      const el = document.getElementById(id);
      return el ? el.value : null;
    };
    const context = Number(read("local-ai-setting-context"));
    if (Number.isFinite(context) && context > 0) s.contextLength = context;
    const kv = read("local-ai-setting-kv-cache");
    if (kv) s.kvCacheType = kv;
    const layers = read("local-ai-setting-gpu-layers");
    if (layers !== null && Number.isFinite(Number(layers)) && Number(layers) >= 0) s.gpuOffloadLayers = Number(layers);
    const flash = document.getElementById("local-ai-setting-flash-attn");
    if (flash) s.flashAttention = !!flash.checked;
    // A hand-edited number no longer belongs to the preset it came from.
    s.profile = localAiProfileForSettings(s, s.profile);
    A.localAiSyncSelect("local-ai-setting-profile", s.profile);
    A.localAiRefreshEstimate();
  },

  /// Asks the backend for a fresh estimate and repaints only the memory card.
  /// Debounced because a number input fires on every keystroke and the estimate
  /// walks the installed model's GGUF header.
  localAiRefreshEstimate() {
    // Invalidate at input/debounce scheduling time, not when IPC starts: an
    // older response must not repaint during the next input's debounce window.
    const generation = (S.localAi.estimateGeneration || 0) + 1;
    S.localAi.estimateGeneration = generation;
    const m = S.localAi.editingModel;
    if (!m) return;
    const isCurrent = () => S.localAi.estimateGeneration === generation
      && S.localAi.editingModel === m;
    if (A._localAiEstimateTimer) clearTimeout(A._localAiEstimateTimer);
    S.localAi.estimating = true;
    paintLocalAiEstimate();
    A._localAiEstimateTimer = setTimeout(async () => {
      if (!isCurrent()) return;
      A._localAiEstimateTimer = null;
      const s = m.userSettings || {};
      const positive = (value, fallback) => {
        const n = Number(value);
        return Number.isFinite(n) && n > 0 ? n : fallback;
      };
      try {
        const est = await window.api.localAi.estimateMemory({
          weightsSize: Math.max(0, Number(m.fileSize) || 0),
          contextLength: Math.round(positive(s.contextLength, 8192)),
          kvCacheType: s.kvCacheType || "f16",
          batchSize: Math.round(positive(s.batchSize, 512)),
          modelId: m.id,
          gpuOffloadLayers: s.gpuOffloadLayers == null ? null : Number(s.gpuOffloadLayers),
          flashAttention: s.flashAttention !== false,
        });
        // Includes newer settings and close/reopen of the same model id.
        if (!isCurrent()) return;
        S.localAi.estimate = est;
        S.localAi.estimateError = null;
      } catch (error) {
        // Stale errors must not replace the newest result either.
        if (isCurrent()) {
          S.localAi.estimateError = errorText(error);
        }
      } finally {
        if (isCurrent()) {
          S.localAi.estimating = false;
          paintLocalAiEstimate();
        }
      }
    }, 180);
  },

  async localAiSettingsSave() {
    const m = S.localAi.editingModel;
    if (!m || S.localAi.savingSettings) return;
    // The backend owns save + conditional restart, using the live runtime
    // state rather than a potentially stale poll from this dialog.
    S.localAi.savingSettings = true;
    const saveButton = document.querySelector('[data-action="localAiSettingsSave"]');
    if (saveButton) saveButton.disabled = true;
    const value = (id) => {
      const el = document.getElementById(id);
      return el ? el.value : null;
    };
    const checked = (id) => {
      const el = document.getElementById(id);
      return el ? !!el.checked : null;
    };
    const stored = m.userSettings || {};

    // A patch, not a full object: fields without an input (top-k, repeat
    // penalty, batch size, …) keep their stored value instead of being reset
    // to constants. `numberOrNull` keeps a deliberate 0.
    const settings = {
      profile: value("local-ai-setting-profile") || stored.profile || "auto",
      contextLength: numberOrNull(value("local-ai-setting-context")),
      maxOutputTokens: numberOrNull(value("local-ai-setting-max-tokens")),
      gpuOffloadLayers: numberOrNull(value("local-ai-setting-gpu-layers")),
      cpuThreads: numberOrNull(value("local-ai-setting-threads")),
      kvCacheType: value("local-ai-setting-kv-cache") || stored.kvCacheType || "f16",
      flashAttention: checked("local-ai-setting-flash-attn"),
      temperature: numberOrNull(value("local-ai-setting-temp")),
      topP: numberOrNull(value("local-ai-setting-topp")),
    };
    const seed = numberOrNull(value("local-ai-setting-seed"));
    if (seed != null) settings.seed = Math.trunc(seed);
    const reasoning = checked("local-ai-setting-reasoning");
    if (reasoning != null) settings.reasoningEnabled = reasoning;
    // Sent even when empty: an empty field means "use the model's own
    // template", which clears a previously saved override.
    const templateEl = document.getElementById("local-ai-setting-chat-template");
    if (templateEl) settings.chatTemplate = templateEl.value.trim();
    // Same for the prompt: an empty field clears it so the relay stops adding
    // one to that model's requests.
    const promptEl = document.getElementById("local-ai-setting-system-prompt");
    if (promptEl) settings.systemPrompt = promptEl.value.trim();

    // Missing inputs are `null`, which means "not edited" — not "zero".
    Object.keys(settings).forEach((key) => {
      if (settings[key] === null) delete settings[key];
    });

    // The select can lag behind the numbers (a preset was applied, then one
    // field was corrected). Re-derive the profile from what is actually being
    // saved, but keep an explicit `custom`: that is a deliberate choice.
    if (settings.profile !== "custom") {
      settings.profile = localAiProfileForSettings({
        contextLength: settings.contextLength != null ? settings.contextLength : stored.contextLength,
        gpuOffloadLayers: settings.gpuOffloadLayers != null ? settings.gpuOffloadLayers : stored.gpuOffloadLayers,
        kvCacheType: settings.kvCacheType,
        flashAttention: settings.flashAttention,
      }, settings.profile);
    }

    try {
      const updated = await window.api.localAi.saveSettings(m.id, settings);
      const idx = (S.localAi.models || []).findIndex((x) => x.id === m.id);
      if (idx !== -1) {
        S.localAi.models[idx] = updated;
      }
      const [models, rt] = await Promise.all([
        window.api.localAi.modelsList().catch(() => null),
        window.api.localAi.runtimeStatus().catch(() => null),
      ]);
      if (models) S.localAi.models = models;
      if (rt) S.localAi.runtime = rt;
      if (A._localAiEstimateTimer) {
        clearTimeout(A._localAiEstimateTimer);
        A._localAiEstimateTimer = null;
      }
      S.localAi.editingModel = null;
      S.localAi.estimate = null;
      S.localAi.estimateError = null;
      S.localAi.estimating = false;
      // Close only after both persistence and the conditional restart succeed.
      render();
    } catch (e) {
      toast(errorText(e), true);
    } finally {
      S.localAi.savingSettings = false;
      if (saveButton) saveButton.disabled = false;
    }
  },

  /// Explicit recovery from a damaged `models.json`: the backend keeps a copy
  /// and only then starts an empty registry.
  async localAiRegistryRecover() {
    try {
      S.localAi.registry = await window.api.localAi.registryRecover();
      const models = await window.api.localAi.modelsList().catch(() => null);
      if (models) S.localAi.models = models;
      toast(t("localAiRegistryRecovered"));
      render();
    } catch (e) {
      toast(errorText(e), true);
    }
  },

  localAiTestModal(id) {
    A.localAiTestStop();
    const model = (S.localAi.models || []).find((item) => item.id === id);
    S.localAi.testModal = {
      modelId: id, modelName: model ? (model.displayName || model.name || id) : id,
      prompt: "Why is the sky blue? Answer in 2 sentences.", response: "", rawResponse: "",
      stats: localAiTestStats(), generating: false, mode: "engine", toolProbe: null,
    };
    render();
  },

  localAiTestClose() {
    A.localAiTestStop();
    S.localAi.testModal = null;
    render();
  },

  localAiTestStop() {
    const tm = S.localAi.testModal;
    if (tm && tm.controller) tm.controller.abort();
    // Keep the run owned until its finally block completes; a second start
    // must not race an IPC model launch that cannot be aborted by fetch.
  },

  localAiTestCancel() {
    A.localAiTestStop();
    render();
  },

  localAiTestMode(mode) {
    const tm = S.localAi.testModal;
    if (tm && !tm.generating) { tm.mode = mode; render(); }
  },

  localAiTestPromptInput(value) {
    if (S.localAi.testModal) S.localAi.testModal.prompt = value;
  },

  localAiTestSend() { return A.localAiTestRun(false); },
  localAiTestTool() { return A.localAiTestRun(true); },

  async localAiTestRun(tools) {
    const tm = S.localAi.testModal;
    if (!tm || tm.generating) return;
    const input = document.getElementById("local-ai-test-prompt-input");
    tm.prompt = input ? input.value : tm.prompt;
    if (!tools && !tm.prompt.trim()) return;
    const rt = S.localAi.runtime || {};
    if ((rt.isRunning || rt.isStarting) && (rt.modelId || rt.startingModelId) !== tm.modelId) {
      if (!confirm(t("localAiSwitchTestConfirm"))) return;
    }
    const controller = new AbortController();
    tm.controller = controller;
    tm.generating = true;
    tm.response = ""; tm.rawResponse = ""; tm.error = null;
    tm.hadReasoning = false; tm.truncated = false; tm.toolProbe = null;
    tm.stats = localAiTestStats();
    const startedAt = performance.now();
    let lastPaint = 0;
    const paint = () => {
      if (S.localAi.testModal !== tm) return;
      tm.stats.elapsed = (performance.now() - startedAt) / 1000;
      const box = document.getElementById("local-ai-test-response");
      if (box) {
        const follow = box.scrollHeight - box.scrollTop - box.clientHeight <= 32;
        box.innerHTML = tm.response ? renderMarkdown(tm.response) : `<span class="muted">${esc(t("localAiWaitingFirstToken"))}</span>`;
        if (follow) box.scrollTop = box.scrollHeight;
      }
      const metrics = document.getElementById("local-ai-test-metrics");
      if (metrics) metrics.innerHTML = localAiTestMetricsMarkup(tm);
    };
    const ticker = setInterval(paint, 200);
    render();
    try {
      if (!rt.isRunning || (rt.modelId || (rt.currentModel && rt.currentModel.id)) !== tm.modelId) {
        await window.api.localAi.startModel(tm.modelId);
      }
      if (controller.signal.aborted) return;
      S.localAi.runtime = await window.api.localAi.runtimeStatus();
      if (controller.signal.aborted) return;
      const model = (S.localAi.models || []).find((item) => item.id === tm.modelId);
      const body = {
        model: tm.modelId,
        messages: [{ role: "user", content: tools ? "What is the weather in Paris? Use the get_weather tool." : tm.prompt.trim() }],
        stream: !tools, max_tokens: 1536,
        temperature: model && model.userSettings ? model.userSettings.temperature : 0.7,
      };
      if (tools) {
        body.tools = [{ type: "function", function: { name: "get_weather",
          description: "Get the current weather for a city",
          parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] } } }];
        body.tool_choice = "auto";
      } else body.stream_options = { include_usage: true };
      const result = await window.api.localAi.testRequest({
        runtime: S.localAi.runtime, settings: S.settings || {}, gateway: tm.mode === "gateway",
        body, signal: controller.signal,
        onChunk: (chunk) => {
          localAiTestNote(tm, chunk, startedAt);
          if (performance.now() - lastPaint > 80) { paint(); lastPaint = performance.now(); }
        },
      });
      if (tools) {
        localAiTestNote(tm, result, startedAt);
        const call = result.choices && result.choices[0] && result.choices[0].message
          && result.choices[0].message.tool_calls && result.choices[0].message.tool_calls[0];
        const fn = call && call.type === "function" && call.function;
        let args;
        try { args = fn && JSON.parse(fn.arguments); } catch (_) {}
        tm.toolProbe = fn && fn.name === "get_weather" && args && typeof args.city === "string" && args.city.trim()
          ? { ok: true, name: fn.name, arguments: fn.arguments }
          : { ok: false };
      }
    } catch (error) {
      if (!controller.signal.aborted) tm.error = localAiStartErrorText(error);
    } finally {
      clearInterval(ticker);
      tm.stats.elapsed = (performance.now() - startedAt) / 1000;
      if (tm.controller === controller) { tm.generating = false; tm.controller = null; }
      if (S.localAi.testModal === tm) render();
    }
  },

  localAiHfSearchInput(val) {
    S.localAi.catalogQuery = val;
    // Invalidate immediately, not after debounce: stale responses never select
    // a repository while the user is already typing the next query.
    S.localAi.catalogGeneration = (S.localAi.catalogGeneration || 0) + 1;
    S.localAi.catalogHasMore = false;
    const more = document.querySelector(".hf-more");
    if (more) more.disabled = true;
    clearTimeout(A._hfDebounce);
    searchClearSync(document.getElementById("hf-search"), val);
    A._hfDebounce = setTimeout(() => A.localAiHfSearch(), 350);
  },

  localAiHfClear() {
    clearTimeout(A._hfDebounce);
    S.localAi.catalogQuery = "";
    const input = document.getElementById("hf-search");
    if (input) { input.value = ""; input.focus(); }
    searchClearSync(input, "");
    A.localAiHfSearch();
  },

  async localAiHfSearch(loadMore = false) {
    const state = S.localAi;
    const query = (state.catalogQuery || "").trim(), sort = state.catalogSort || "trendingScore";
    if (loadMore && (state.catalogResultQuery !== query || state.catalogResultSort !== sort)) return;
    clearTimeout(A._hfDebounce);
    const generation = state.catalogGeneration = (state.catalogGeneration || 0) + 1;
    const offset = loadMore ? (state.catalogNextOffset || 0) : 0;
    state.catalogError = null;
    state.catalogLoading = !loadMore;
    state.catalogLoadingMore = loadMore;
    if (!loadMore) {
      state.catalogResults = [];
      state.selectedRepoId = null;
      state.repoDetails = null;
      state.repoDetailsLoading = false;
      state.repoDetailsError = null;
    }
    hfRefreshCatalog();
    try {
      const repositoryID = !loadMore && hfRepositoryID(query);
      if (repositoryID) {
        if (generation !== state.catalogGeneration) return;
        state.catalogResults = [{ id: repositoryID, author: repositoryID.split("/")[0] }];
        state.catalogSearched = true;
        state.catalogHasMore = false;
        A.localAiSelectRepo(repositoryID);
        return;
      }
      const results = await window.api.localAi.hfSearch(query, 30, hfTokenArg(), sort, offset);
      if (generation !== state.catalogGeneration) return;
      const rows = results || [];
      state.catalogResults = loadMore ? [...state.catalogResults, ...rows.filter(row => !state.catalogResults.some(old => old.id === row.id))] : rows;
      state.catalogSearched = true;
      state.catalogHasMore = rows.length === 30;
      state.catalogResultQuery = query;
      state.catalogResultSort = sort;
      state.catalogNextOffset = offset + rows.length;
    } catch (error) {
      if (generation !== state.catalogGeneration) return;
      state.catalogError = errorText(error);
    } finally {
      if (generation === state.catalogGeneration) {
        state.catalogLoading = false;
        state.catalogLoadingMore = false;
        hfRefreshCatalog();
      }
    }
  },

  localAiHfMore() {
    const state = S.localAi;
    if (state.catalogHasMore && !state.catalogLoadingMore && !state.catalogLoading
        && state.catalogResultQuery === (state.catalogQuery || "").trim()
        && state.catalogResultSort === (state.catalogSort || "trendingScore")) A.localAiHfSearch(true);
  },

  localAiHfSort(sort) {
    S.localAi.catalogSort = sort;
    A.localAiHfSearch();
  },

  localAiHfCompatible() {
    S.localAi.hfCompatibleOnly = !S.localAi.hfCompatibleOnly;
    hfRefreshCatalog();
  },

  localAiHfVariant(filename) {
    S.localAi.hfSelectedFile = filename;
    hfRefreshCatalog();
  },

  localAiHfPreset(query) {
    S.localAi.catalogQuery = query;
    A.localAiHfSearch();
  },

  async localAiSelectRepo(repoId) {
    const state = S.localAi;
    const generation = state.repoDetailsGeneration = (state.repoDetailsGeneration || 0) + 1;
    state.selectedRepoId = repoId;
    state.hfSelectedFile = null;
    state.repoDetailsLoading = true;
    state.repoDetails = null;
    state.repoDetailsError = null;
    hfRefreshCatalog();
    const detail = document.getElementById("hf-detail");
    if (detail) detail.scrollTop = 0;
    try {
      const details = await window.api.localAi.hfModelDetails(repoId, hfTokenArg());
      if (state.selectedRepoId !== repoId || generation !== state.repoDetailsGeneration) return;
      state.repoDetails = details;
    } catch (error) {
      if (state.selectedRepoId !== repoId || generation !== state.repoDetailsGeneration) return;
      state.repoDetailsError = errorText(error);
    } finally {
      if (state.selectedRepoId === repoId && generation === state.repoDetailsGeneration) {
        state.repoDetailsLoading = false;
        hfRefreshCatalog();
      }
    }
  },

  async localAiDownloadQuant(repoId, filename, size, sha256, downloadUrl) {
    if (!repoId || !filename) return;
    // The backend already built (and percent-encoded) the resolve URL; only
    // fall back to a local one when an older payload has no `downloadUrl`.
    const url = downloadUrl || `https://huggingface.co/${repoId}/resolve/main/${filename}`;
    const quantMatch = filename.match(/(Q\d+_[A-Z0-9_]+|F16|F32|IQ\d+_[A-Z0-9_]+)/i);
    const quantization = quantMatch ? quantMatch[1].toUpperCase() : "GGUF";

    try {
      toast(t("localAiDownloadStarting"));
      await window.api.localAi.downloadStart({
        repoId,
        filename,
        downloadUrl: url,
        quantization,
        token: hfTokenArg(),
        sha256: sha256 || null,
      });
      toast(t("localAiDownloadStarted"));
      S.localAi.tab = "downloads";
      const dls = await window.api.localAi.downloadsList().catch(() => []);
      S.localAi.downloads = dls;
      S.localAi.activeDownloadCount = dls.filter(isDownloadActive).length;
      render();
    } catch (e) {
      toast(errorText(e), true);
    }
  },

  async localAiCancelDownload(modelId) {
    if (!modelId) return;
    try {
      await window.api.localAi.downloadCancel(modelId);
      const dls = await window.api.localAi.downloadsList().catch(() => []);
      S.localAi.downloads = dls;
      S.localAi.activeDownloadCount = dls.filter(isDownloadActive).length;
      render();
      toast(t("localAiDownloadCancelled"));
    } catch (e) {
      toast(errorText(e), true);
    }
  },

  /// Removes finished transfers in the backend, then re-reads the list. Only
  /// filtering the local array made the rows reappear on the next poll.
  async localAiClearDownloads() {
    try {
      await window.api.localAi.downloadsClear();
    } catch (e) {
      toast(errorText(e), true);
      return;
    }
    const dls = await window.api.localAi.downloadsList().catch(() => []);
    S.localAi.downloads = dls;
    S.localAi.activeDownloadCount = dls.filter(isDownloadActive).length;
    render();
  },

  // The backend owns the models directory location, so the honest action is to
  // open it instead of offering a picker that could not move the files.
  async localAiOpenModelsFolder() {
    const dir = (S.localAi.hardware && S.localAi.hardware.modelsDir) || "";
    if (!dir) {
      toast(t("localAiUnknown"), true);
      return;
    }
    try {
      await inv("reveal_path", { path: dir });
    } catch (e) {
      toast(dir);
    }
  },

  async localAiPickBinary() {
    try {
      const selected = await inv("plugin:dialog|open", {
        options: {
          directory: false,
          multiple: false,
          filters: [{ name: "Executable", extensions: ["exe", ""] }],
        },
      });
      const binPath = Array.isArray(selected) ? selected[0] : selected;
      if (!binPath) return;
      const input = document.getElementById("local-ai-bin-path");
      if (input) input.value = binPath;
      await A.localAiSaveBinary();
    } catch (e) {
      toast(errorText(e), true);
    }
  },

  async localAiSaveBinary() {
    const input = document.getElementById("local-ai-bin-path");
    const path = input ? input.value.trim() : "";
    try {
      await window.api.localAi.setBinaryPath(path || null);
      if (S.localAi.hardware) S.localAi.hardware.binaryPath = path;
      toast(t("saved"));
      render();
    } catch (e) {
      toast(errorText(e), true);
    }
  },

  // Engine scheduling mirrors the three selects macOS keeps in the Local AI
  // settings tab. Values are persisted now and picked up on the next start.
  async localAiSaveScheduling() {
    const read = (id, fallback) => {
      const node = document.getElementById(id);
      const value = node ? Number(node.value) : NaN;
      return Number.isFinite(value) ? value : fallback;
    };
    const parallel = read("local-ai-parallel", 1);
    const idle = read("local-ai-idle", 0);
    const modelsMax = read("local-ai-models-max", 1);
    try {
      const saved = await inv("local_ai_set_scheduling", {
        parallel,
        idleUnloadSeconds: idle,
        modelsMax,
      });
      S.settings = Object.assign({}, S.settings || {}, {
        localParallelRequests: saved ? saved.parallel : parallel,
        localIdleUnloadSeconds: saved ? saved.idleUnloadSeconds : idle,
        localModelsMax: saved ? saved.modelsMax : modelsMax,
      });
      toast(t("saved"));
      render();
    } catch (e) {
      toast(errorText(e), true);
    }
  },

  async localAiSaveHfToken() {
    const input = document.getElementById("local-ai-hf-token");
    const token = input ? input.value.trim() : "";
    try {
      await window.api.localAi.hfTokenSet(token);
      S.localAi.hfToken = token ? "__stored__" : "";
      toast(t("saved"));
      render();
    } catch (e) {
      toast(errorText(e), true);
    }
  },

  localAiHfTokenModal() {
    S.localAi.showHfTokenModal = true;
    render();
  },

  localAiHfTokenModalClose() {
    S.localAi.showHfTokenModal = false;
    render();
  },

  async localAiHfTokenModalSave() {
    const input = document.getElementById("modal-hf-token-input");
    const token = input ? input.value.trim() : "";
    try {
      await window.api.localAi.hfTokenSet(token);
      S.localAi.hfToken = token ? "__stored__" : "";
      S.localAi.showHfTokenModal = false;
      render();
      toast(t("saved"));
    } catch (e) {
      toast(errorText(e), true);
    }
  },

  localAiCopyLogs() {
    const logs = (S.localAi.logs || []).join("\n");
    if (typeof A.copy === "function") {
      A.copy(logs);
    } else if (navigator.clipboard) {
      navigator.clipboard.writeText(logs).then(() => toast(t("copied")));
    }
  },

  async localAiClearLogs() {
    try {
      await window.api.localAi.clearRuntimeLogs();
    } catch (e) {
      toast(errorText(e), true);
      return;
    }
    S.localAi.logs = [];
    S.localAi.logsSignature = "[]";
    updateRuntimeLogBox();
  },

  updateClose() {
    // While the swap runs the window must not be able to hide.
    if (A._updateApplying) return;
    const modal = document.getElementById("update-modal");
    if (modal) modal.hidden = true;
  },

  async updateApply() {
    if (!S.update || !S.update.newer) return;
    const sub = document.getElementById("update-sub");
    const apply = document.getElementById("update-apply");
    const cancel = document.getElementById("update-cancel");
    const box = document.getElementById("update-progress");
    const bar = document.getElementById("update-progress-bar");
    // Cancel disappears as soon as applying starts; it comes back only if
    // the swap fails and the window stays.
    A._updateApplying = true;
    if (cancel) cancel.disabled = true;
    apply.style.display = "none";
    sub.textContent = t("updateDownloading");

    // The backend emits one event per ~200 ms while the ranges download.
    let unsubscribe = null;
    if (window.melon && typeof window.melon.listen === "function") {
      try {
        unsubscribe = await window.melon.listen("update-progress", (payload) => {
          const total = Number(payload && payload.total) || 0;
          const received = Math.min(Number(payload && payload.received) || 0, total);
          if (!total) return;
          const pct = Math.min(100, Math.floor((received / total) * 100));
          if (box) box.hidden = false;
          if (bar) bar.style.width = pct + "%";
          sub.textContent = t("updateProgress")
            .replace("{pct}", String(pct))
            .replace("{done}", formatBytes(received))
            .replace("{total}", formatBytes(total))
            .replace("{speed}", formatBytes(Number(payload && payload.bytesPerSecond) || 0));
        });
      } catch (error) {
        // Progress is optional: the modal still shows the plain status text.
        unsubscribe = null;
      }
    }

    try {
      await inv("update_apply", { url: S.update.assetURL, digest: S.update.digest });
      sub.textContent = t("updateInstalling");
    } catch (error) {
      sub.textContent = String(error && error.message ? error.message : error);
      A._updateApplying = false;
      if (cancel) cancel.disabled = false;
      apply.style.display = "";
    } finally {
      if (unsubscribe) unsubscribe();
      if (box) box.hidden = true;
      if (bar) bar.style.width = "0%";
    }
  },

};

window.A = A;
