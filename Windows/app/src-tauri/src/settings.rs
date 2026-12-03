//! Settings: a small JSON file next to the vault.

use serde::{Deserialize, Serialize};

use crate::{dpapi, paths};

/// One filtered upstream model cached after a successful key check. Prices are
/// USD per token; existing JSON files without these fields decode as empty.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ProviderModel {
    pub id: String,
    pub display: String,
    pub context_window: Option<u64>,
    pub prompt_per_token: Option<f64>,
    pub completion_per_token: Option<f64>,
    pub cache_read_per_token: Option<f64>,
    pub supports_images: Option<bool>,
    /// CommandCode: the model is served only through the Anthropic
    /// `/messages` endpoint and must ride `api-keys.claude`.
    pub anthropic_only: Option<bool>,
    /// OpenRouter routing suffix: default | floor | nitro.
    pub routing_strategy: String,
}

/// One model of a user-defined provider. The alias is stored for the UI but
/// always recomputed from the provider identifier when the config is built.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct CustomProviderModel {
    pub id: String,
    pub display: String,
    pub context_window: Option<u64>,
    pub enabled: bool,
    pub alias: String,
}

/// A user-defined endpoint. `protocol` selects the gateway group:
/// openai-chat, openai-responses, anthropic or gemini.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct CustomProvider {
    pub id: String,
    pub name: String,
    pub base_url: String,
    pub protocol: String,
    pub api_key: String,
    /// Extra API keys beyond `api_key`. The canonical pool is the merge of
    /// both forms (primary first, deduplicated), see [`merged_keys`]; the
    /// engine receives the whole pool in the provider's `keys:` list and
    /// rotates it with the configured routing strategy.
    pub api_keys: Vec<String>,
    pub enabled: bool,
    pub models: Vec<CustomProviderModel>,
    /// Selection tier for this provider. The engine prefers the highest tier
    /// that still has a healthy credential and only then falls back, so a
    /// faster provider can be picked first without leaving the failover
    /// chain. Zero, the engine's default, means no preference; the value is
    /// omitted from the config rather than written as a zero.
    pub priority: Option<i64>,
    /// Extra headers for every request to this provider. A value starting
    /// with `$` is resolved from the client's own headers. The engine applies
    /// these after its own user-agent default, so `User-Agent` here wins,
    /// which is what gets past a Cloudflare front that refuses `Go-http-client`.
    pub headers: std::collections::BTreeMap<String, String>,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct OpenRouterModelProviders {
    pub order: Vec<String>,
    pub only: Vec<String>,
    pub ignore: Vec<String>,
    pub allow_fallbacks: Option<bool>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct OpenRouterConfig {
    /// Routing mode: price | throughput | latency | floor | nitro.
    pub default_strategy: String,
    /// Provider preference list sent as OpenRouter's `provider.order`.
    pub order: Vec<String>,
    /// Restrict requests to this provider set (`provider.only`).
    pub only: Vec<String>,
    /// Exclude these providers (`provider.ignore`).
    pub ignore: Vec<String>,
    /// Per-model provider preferences keyed by upstream model id.
    #[serde(default)]
    pub model_providers: std::collections::HashMap<String, OpenRouterModelProviders>,
    /// Whether OpenRouter may fall back to another compatible provider.
    pub allow_fallbacks: bool,
    /// Require provider support for the request's parameters.
    pub require_parameters: bool,
    /// Data collection policy: allow | deny.
    pub data_collection: String,
    /// Optional provider quantization preference, e.g. fp16.
    pub quantizations: Vec<String>,
    /// Per-model OpenRouter routing by upstream model id.
    pub models: std::collections::HashMap<String, String>,
}

impl Default for OpenRouterConfig {
    fn default() -> Self {
        Self {
            default_strategy: "price".to_string(),
            order: Vec::new(),
            only: Vec::new(),
            ignore: Vec::new(),
            allow_fallbacks: true,
            require_parameters: true,
            data_collection: "deny".to_string(),
            quantizations: Vec::new(),
            models: std::collections::HashMap::new(),
            model_providers: std::collections::HashMap::new(),
        }
    }
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    pub port: u16,
    pub api_key: String,
    pub lang: String,
    /// `system`, `light` or `dark`. The window chrome and the WebView palette
    /// follow it; `system` leaves both to the OS.
    pub theme: String,
    pub quota_interval: u32,
    pub openrouter_key: String,
    pub openrouter_enabled: bool,
    pub openrouter_config: OpenRouterConfig,
    pub opencode_key: String,
    /// CommandCode provider API key (`CMD_API_KEY`).
    pub commandcode_key: String,
    pub deepinfra_key: String,
    pub nvidia_key: String,
    pub vercel_key: String,
    pub zai_key: String,
    /// Extra API keys per provider (`openrouterKeys`, `zaiKeys`, ...). The
    /// legacy `*_key` field stays the primary key for older builds and the
    /// renderer; the canonical pool merges both forms, see [`merged_keys`],
    /// and the engine rotates the pool with the configured routing strategy.
    pub openrouter_keys: Vec<String>,
    pub opencode_keys: Vec<String>,
    pub commandcode_keys: Vec<String>,
    pub deepinfra_keys: Vec<String>,
    pub nvidia_keys: Vec<String>,
    pub vercel_keys: Vec<String>,
    pub zai_keys: Vec<String>,
    /// Anthropic console API keys beyond `claude_api_key`.
    pub claude_keys: Vec<String>,
    /// opencode / commandcode / openrouter / deepinfra / vercel / zai
    /// upstreams in the gateway config.
    pub opencode_enabled: bool,
    pub commandcode_enabled: bool,
    pub deepinfra_enabled: bool,
    pub nvidia_enabled: bool,
    pub vercel_enabled: bool,
    pub zai_enabled: bool,
    /// Filtered model lists from the last successful key check. They are
    /// emitted explicitly into the gateway config.
    pub deepinfra_models: Vec<ProviderModel>,
    pub nvidia_models: Vec<ProviderModel>,
    pub vercel_models: Vec<ProviderModel>,
    pub zai_models: Vec<ProviderModel>,
    /// OpenCode and CommandCode keep their fetched catalogues too; an empty
    /// list falls back to the built-in OpenCode set or leaves the provider
    /// out of the config.
    pub opencode_models: Vec<ProviderModel>,
    pub commandcode_models: Vec<ProviderModel>,
    /// OpenRouter models loaded from its public catalogue.
    pub openrouter_models: Vec<ProviderModel>,
    /// Claude (Anthropic) provider: engine-managed OAuth account and/or the
    /// API-key fallback.
    pub claude_enabled: bool,
    /// Anthropic console API key — the fallback connection method.
    pub claude_api_key: String,
    /// User-defined providers (relays, self-hosted gateways).
    pub custom_providers: Vec<CustomProvider>,
    /// Plaintext secret for the engine management API. The engine hashes it
    /// when it loads the config, so config.yaml carries the plaintext value
    /// and management calls authenticate with it. Generated once, persisted.
    pub management_secret: String,
    /// Routing: auto | quotaHighFirst | quotaLowFirst | planHighFirst |
    /// planLowFirst | expirySoonFirst | survivalFirst | scored | custom
    pub routing_strategy: String,
    /// Weight set of the `scored` routing strategy: shipFast | costSaver |
    /// qualityFirst | reliabilityFirst | chaos. Ignored by every other
    /// strategy.
    pub scoring_mode: String,
    /// Gateway strategy written to `config.yaml`: weighted | roundRobin |
    /// fillFirst. Separate from `routing_strategy`, which orders the accounts
    /// inside the pool before the engine ever sees them.
    pub gateway_strategy: String,
    /// Manual order of account ids (for the custom strategy).
    pub priority_order: Vec<String>,
    /// Keep one conversation on one account so the upstream cache is reused.
    pub session_affinity: bool,
    /// How long the engine keeps that binding, in seconds.
    pub session_affinity_ttl: u32,
    /// Extra attempts on another credential before the client sees an error.
    pub request_retry: u32,
    /// Seconds a credential rests after a transient stream error.
    pub transient_cooldown: u32,
    /// Auto-continue in the Codex composer after a model-capacity error:
    /// press Codex "Retry" and, when that control disappears, send a short
    /// continuation. macOS stores this as `composer.autoRetryEnabled`.
    #[serde(default = "default_true")]
    pub auto_retry_enabled: bool,
    /// Master switch for every toast notification.
    pub notifications: bool,
    /// Toast when an hourly/weekly window crosses below its account reserve
    /// (10 % when no reserve is configured).
    pub notify_low_quota: bool,
    /// Toast after an automatic or manual scheduler run.
    pub notify_scheduler: bool,
    /// Toast when a blocked account becomes usable after a refresh.
    pub notify_quota_reset: bool,
    /// Toast when the routing leader changes because the old leader got
    /// blocked. Opt-in: it narrates a handover the user did not ask for.
    #[serde(default)]
    pub notify_pool_switch: bool,
    /// Toast when a provider credential trips the key-health breaker. Opt-in
    /// for the same reason: the engine already routes around the failure.
    #[serde(default)]
    pub notify_key_health: bool,
    /// Account id that led the routing order after the last quota pass.
    #[serde(default)]
    pub pool_leader_id: Option<String>,
    /// `<from>|<to>` of the last pool switch notice, to debounce one burst.
    #[serde(default)]
    pub pool_switch_notified: Option<String>,
    /// Unix seconds of the last pool switch notice.
    #[serde(default)]
    pub pool_switch_notified_at: Option<i64>,
    /// Start the local API service together with the app. macOS exposes the
    /// same switch as `gatewayAutoStart`. A user who stops the service keeps
    /// that decision for the session; this only decides the next launch.
    #[serde(default = "default_true")]
    pub gateway_auto_start: bool,
    /// Status island above the screen. Default on.
    #[serde(default = "default_island_visible")]
    pub island_visible: bool,
    /// Seconds the expanded island stays open after the pointer leaves.
    /// One of 0 (never), 5, 10, 15 or 20. Default 15.
    #[serde(default = "default_island_auto_collapse_seconds")]
    pub island_auto_collapse_seconds: u32,
    /// Separate compact overlay next to the primary taskbar tray. Opt-in.
    pub taskbar_widget_visible: bool,
    /// Dashboard 2.0 card visibility. Default on.
    pub dashboard_show_pool_health: bool,
    pub dashboard_show_antigravity_pool: bool,
    pub dashboard_show_spend: bool,
    pub dashboard_show_scheduler: bool,
    /// `<account>:<window>:<reset>` markers for reset notifications. Bounded.
    pub quota_reset_notified: Vec<String>,
    /// Unix seconds of the last update check (auto-check runs hourly).
    pub last_update_check: Option<i64>,
    /// Upstream network proxy. Empty URL with the switch on means system proxy.
    pub proxy_enabled: bool,
    pub proxy_url: String,
    pub proxy_bypass: String,
    /// 0 disables the first-token watchdog; the engine retries the request on
    /// another account when no payload arrives within this window. 180 s is the
    /// shipped default: thinking models can stay silent past a minute before the
    /// first visible delta.
    pub stream_bootstrap_timeout_seconds: i64,
    /// Set once the old 60 s default has been raised to 180 s. A user who later
    /// picks 60 on purpose keeps it: the marker stops the migration from
    /// running again.
    #[serde(default)]
    pub stream_timeout_migrated_180: bool,
    /// User-selected path to `ChatGPT.exe`. Empty means automatic discovery.
    /// The environment override stays available as a hidden fallback.
    pub codex_exe_path: String,
    /// Parallel slots served by the local engine. macOS stores the same value
    /// as `localAIParallel`; 1 keeps the whole context for one request.
    pub local_parallel_requests: u32,
    /// Seconds an idle local model stays loaded. 0 keeps it resident.
    pub local_idle_unload_seconds: u32,
    /// Models the local engine may keep loaded at once. macOS stores it as
    /// `localAIModelsMax`.
    pub local_models_max: u32,
    /// Persisted format version. Missing in files written before 2.4.1.
    pub schema_version: u32,
    /// Set when a newer build owns the file; never serialized.
    #[serde(skip)]
    pub schema_error: Option<String>,
}

fn default_island_visible() -> bool {
    true
}

/// Serde default for switches that are on unless a saved file says otherwise.
fn default_true() -> bool {
    true
}

fn default_island_auto_collapse_seconds() -> u32 {
    15
}

pub const ISLAND_AUTO_COLLAPSE_CHOICES: [u32; 5] = [0, 5, 10, 15, 20];

impl Default for Settings {
    fn default() -> Self {
        Self {
            port: 18317,
            api_key: String::new(),
            lang: "ru".to_string(),
            theme: "system".to_string(),
            quota_interval: 300,
            openrouter_key: String::new(),
            openrouter_enabled: true,
            openrouter_config: OpenRouterConfig::default(),
            opencode_key: String::new(),
            commandcode_key: String::new(),
            deepinfra_key: String::new(),
            nvidia_key: String::new(),
            vercel_key: String::new(),
            zai_key: String::new(),
            openrouter_keys: Vec::new(),
            opencode_keys: Vec::new(),
            commandcode_keys: Vec::new(),
            deepinfra_keys: Vec::new(),
            nvidia_keys: Vec::new(),
            vercel_keys: Vec::new(),
            zai_keys: Vec::new(),
            claude_keys: Vec::new(),
            opencode_enabled: true,
            commandcode_enabled: true,
            deepinfra_enabled: true,
            nvidia_enabled: true,
            vercel_enabled: true,
            zai_enabled: true,
            deepinfra_models: Vec::new(),
            nvidia_models: Vec::new(),
            vercel_models: Vec::new(),
            zai_models: Vec::new(),
            opencode_models: Vec::new(),
            commandcode_models: Vec::new(),
            openrouter_models: Vec::new(),
            claude_enabled: false,
            claude_api_key: String::new(),
            custom_providers: Vec::new(),
            management_secret: String::new(),
            routing_strategy: "auto".to_string(),
            scoring_mode: "shipFast".to_string(),
            gateway_strategy: "weighted".to_string(),
            priority_order: Vec::new(),
            session_affinity: true,
            session_affinity_ttl: 7200,
            request_retry: 2,
            transient_cooldown: 60,
            notifications: true,
            auto_retry_enabled: true,
            gateway_auto_start: true,
            notify_low_quota: true,
            notify_scheduler: true,
            notify_quota_reset: true,
            notify_pool_switch: false,
            notify_key_health: false,
            pool_leader_id: None,
            pool_switch_notified: None,
            pool_switch_notified_at: None,
            island_visible: true,
            island_auto_collapse_seconds: default_island_auto_collapse_seconds(),
            taskbar_widget_visible: false,
            dashboard_show_pool_health: true,
            dashboard_show_antigravity_pool: true,
            dashboard_show_spend: true,
            dashboard_show_scheduler: true,
            quota_reset_notified: Vec::new(),
            last_update_check: None,
            proxy_enabled: false,
            proxy_url: String::new(),
            proxy_bypass: "127.0.0.1,localhost".to_string(),
            stream_bootstrap_timeout_seconds: 180,
            stream_timeout_migrated_180: false,
            codex_exe_path: String::new(),
            local_parallel_requests: 1,
            local_idle_unload_seconds: 0,
            local_models_max: 1,
            schema_version: crate::schema::CURRENT,
            schema_error: None,
        }
    }
}

/// Cached model lists belong to the key they were loaded with. Preserve them
/// for an unchanged key and clear them when the key changes. The clear is
/// unconditional: a UI payload may still carry the previous list while the
/// user edits the key field.
/// Merge a settings payload that was edited by the UI against the state it
/// was built from (`before`) and the state as it is now (`current`).
///
/// The UI sends a whole `Settings` object, so a field the user did not touch
/// is indistinguishable from one that changed elsewhere while the save was in
/// flight (a routing command, a quota refresh, an update-check timestamp).
/// For exactly those fields a value equal to `before` is stale and the current
/// value wins; a value that differs from `before` is a real user edit and is
/// applied. App-managed secrets and notification markers fall back to
/// `current` when empty. Provider model lists are carried from `current`, not
/// from the snapshot read before the health probe.
pub fn merge_user_payload(payload: Settings, before: &Settings, current: &Settings) -> Settings {
    // A whole-object payload cannot say which fields the user edited. Field by
    // field, a value equal to the snapshot the UI built from is "not edited"
    // and the live value wins; a different value is an edit and is kept. The
    // comparison runs over the serialized objects so every user-visible field
    // is covered, including ones added later.
    let mut merged = match (
        serde_json::to_value(&payload),
        serde_json::to_value(before),
        serde_json::to_value(current),
    ) {
        (
            Ok(serde_json::Value::Object(mut payload)),
            Ok(serde_json::Value::Object(base)),
            Ok(serde_json::Value::Object(live)),
        ) => {
            for (key, value) in payload.iter_mut() {
                if base.get(key).is_some_and(|base| base == value) {
                    if let Some(live) = live.get(key) {
                        *value = live.clone();
                    }
                }
            }
            serde_json::from_value(serde_json::Value::Object(payload)).unwrap_or_else(|_| {
                // The payload was already typed; a round-trip failure can only
                // come from the live value, so keep the user's object.
                current.clone()
            })
        }
        _ => payload,
    };
    // The management secret is app-managed: a settings payload from an older
    // UI must not wipe the persisted value (a fresh one would invalidate every
    // management call until the engine reloads the config).
    if merged.api_key.trim().is_empty() {
        merged.api_key = current.api_key.clone();
    }
    if merged.management_secret.trim().is_empty() {
        merged.management_secret = current.management_secret.clone();
    }
    // Reset-notification markers are app-managed: an older UI payload without
    // them must not cause the same window to be announced again.
    if merged.quota_reset_notified.is_empty() {
        merged.quota_reset_notified = current.quota_reset_notified.clone();
    }
    // The pool leader baseline and its debounce marker are written by the
    // quota pass, never by the UI: a stale payload must not reset them.
    merged.pool_leader_id = current.pool_leader_id.clone();
    merged.pool_switch_notified = current.pool_switch_notified.clone();
    merged.pool_switch_notified_at = current.pool_switch_notified_at;
    // The on-disk schema version is written by `save`; an old UI payload must
    // not lower the in-memory value either.
    merged.schema_version = current.schema_version;
    // The one-shot timeout migration marker is app-managed too: a UI payload
    // never carries it, so reading it from the payload would re-run the bump.
    merged.stream_timeout_migrated_180 = current.stream_timeout_migrated_180;
    // When the UI edits the primary key of a provider pool without touching
    // the extras, the replaced key must not linger in the pool: the edit
    // reads as a replacement, not an addition. An untouched pool (payload
    // extras equal to the snapshot) keeps whatever the live state has.
    for (primary, extras, before_primary, before_extras) in [
        (
            &mut merged.openrouter_key,
            &mut merged.openrouter_keys,
            &before.openrouter_key,
            &before.openrouter_keys,
        ),
        (
            &mut merged.opencode_key,
            &mut merged.opencode_keys,
            &before.opencode_key,
            &before.opencode_keys,
        ),
        (
            &mut merged.commandcode_key,
            &mut merged.commandcode_keys,
            &before.commandcode_key,
            &before.commandcode_keys,
        ),
        (
            &mut merged.deepinfra_key,
            &mut merged.deepinfra_keys,
            &before.deepinfra_key,
            &before.deepinfra_keys,
        ),
        (
            &mut merged.nvidia_key,
            &mut merged.nvidia_keys,
            &before.nvidia_key,
            &before.nvidia_keys,
        ),
        (
            &mut merged.vercel_key,
            &mut merged.vercel_keys,
            &before.vercel_key,
            &before.vercel_keys,
        ),
        (
            &mut merged.zai_key,
            &mut merged.zai_keys,
            &before.zai_key,
            &before.zai_keys,
        ),
        (
            &mut merged.claude_api_key,
            &mut merged.claude_keys,
            &before.claude_api_key,
            &before.claude_keys,
        ),
    ] {
        if primary != before_primary && extras == before_extras {
            extras.retain(|key| key != before_primary);
        }
    }
    // Same replacement semantics for user-defined providers, matched by id.
    for provider in &mut merged.custom_providers {
        let Some(before_provider) = before
            .custom_providers
            .iter()
            .find(|candidate| candidate.id == provider.id)
        else {
            continue;
        };
        if provider.api_key != before_provider.api_key
            && provider.api_keys == before_provider.api_keys
        {
            provider
                .api_keys
                .retain(|key| key != &before_provider.api_key);
        }
    }
    carry_provider_models(&mut merged, current);
    merged
}

pub fn carry_provider_models(merged: &mut Settings, old: &Settings) {
    if merged.nvidia_key != old.nvidia_key {
        merged.nvidia_models.clear();
    } else if merged.nvidia_models.is_empty() {
        merged.nvidia_models = old.nvidia_models.clone();
    }
    if merged.deepinfra_key != old.deepinfra_key {
        merged.deepinfra_models.clear();
    } else if merged.deepinfra_models.is_empty() {
        merged.deepinfra_models = old.deepinfra_models.clone();
    }
    if merged.vercel_key != old.vercel_key {
        merged.vercel_models.clear();
    } else if merged.vercel_models.is_empty() {
        merged.vercel_models = old.vercel_models.clone();
    }
    if merged.zai_key != old.zai_key {
        merged.zai_models.clear();
    } else if merged.zai_models.is_empty() {
        merged.zai_models = old.zai_models.clone();
    }
    if merged.opencode_key != old.opencode_key {
        merged.opencode_models.clear();
    } else if merged.opencode_models.is_empty() {
        merged.opencode_models = old.opencode_models.clone();
    }
    if merged.openrouter_key != old.openrouter_key {
        merged.openrouter_models.clear();
    } else if merged.openrouter_models.is_empty() {
        merged.openrouter_models = old.openrouter_models.clone();
    }
    if merged.commandcode_key != old.commandcode_key {
        merged.commandcode_models.clear();
    } else if merged.commandcode_models.is_empty() {
        merged.commandcode_models = old.commandcode_models.clone();
    }
}

pub fn load() -> Settings {
    load_from(&paths::settings_path())
}

/// Same as [`load`] for an explicit path (backup export / tests).
pub fn load_from(path: &std::path::Path) -> Settings {
    let raw = std::fs::read_to_string(path).ok();
    let mut s: Settings = raw
        .as_deref()
        .and_then(|text| serde_json::from_str(text).ok())
        .unwrap_or_else(|| {
            if raw
                .as_deref()
                .map(|text| !text.trim().is_empty())
                .unwrap_or(false)
            {
                let _ = paths::quarantine(path);
            }
            Settings::default()
        });
    unprotect_secrets(&mut s);
    sync_key_pools(&mut s);
    crate::proxy::configure(&s);
    if let Some(found) = crate::schema::file_version(path) {
        if found > crate::schema::CURRENT {
            crate::schema::note_newer("settings", found);
            s.schema_error = crate::schema::error();
            return s;
        }
    }
    if s.port == 0 {
        s.port = 18317;
    }
    if s.lang.is_empty() {
        s.lang = "ru".to_string();
    }
    if s.routing_strategy.is_empty() {
        s.routing_strategy = "auto".to_string();
    }
    if s.scoring_mode.is_empty() {
        s.scoring_mode = "shipFast".to_string();
    }
    if s.gateway_strategy.is_empty() {
        s.gateway_strategy = "weighted".to_string();
    }
    if s.api_key.is_empty() {
        s.api_key = generate_api_key();
        let _ = save_to(path, &s);
    }
    if s.management_secret.is_empty() {
        s.management_secret = generate_management_secret();
        let _ = save_to(path, &s);
    }
    // 60 s cut thinking models off before their first visible delta. Older
    // builds shipped that value, so raise it once; 0 (watchdog off) and a
    // custom value are preserved.
    if !s.stream_timeout_migrated_180 {
        if s.stream_bootstrap_timeout_seconds == 60 {
            s.stream_bootstrap_timeout_seconds = 180;
        }
        s.stream_timeout_migrated_180 = true;
        let _ = save_to(path, &s);
    }
    s
}

pub fn save(s: &Settings) -> Result<(), String> {
    save_to(&paths::settings_path(), s)
}

/// Same as [`save`] for an explicit path (backup import / tests).
pub fn save_to(path: &std::path::Path, s: &Settings) -> Result<(), String> {
    crate::schema::ensure_writable(path, "settings")?;
    // Secrets are encrypted on disk only; the in-memory Settings stays
    // plaintext for the engine config and management calls.
    let mut stored = s.clone();
    stored.schema_version = crate::schema::CURRENT;
    stored.schema_error = None;
    sync_key_pools(&mut stored);
    protect_secrets(&mut stored)?;
    crate::proxy::configure(s);
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let data = serde_json::to_string_pretty(&stored).map_err(|e| e.to_string())?;
    let tmp = paths::tmp_path(path);
    std::fs::write(&tmp, data).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, path).map_err(|e| e.to_string())
}

/// The secrets stored in `settings.json`. Vault tokens use the same helpers.
fn secret_fields(s: &mut Settings) -> [&mut String; 10] {
    [
        &mut s.api_key,
        &mut s.openrouter_key,
        &mut s.opencode_key,
        &mut s.commandcode_key,
        &mut s.deepinfra_key,
        &mut s.nvidia_key,
        &mut s.vercel_key,
        &mut s.zai_key,
        &mut s.claude_api_key,
        &mut s.management_secret,
    ]
}

/// The canonical API-key pool of one provider: the legacy primary key first,
/// then the extras, trimmed, deduplicated, order preserved. Empty and
/// duplicate entries never reach the engine config.
fn merged_keys(primary: &str, extras: &[String]) -> Vec<String> {
    let mut keys: Vec<String> = Vec::new();
    let primary = primary.trim();
    if !primary.is_empty() {
        keys.push(primary.to_string());
    }
    for key in extras {
        let key = key.trim();
        if !key.is_empty() && !keys.iter().any(|known| known == key) {
            keys.push(key.to_string());
        }
    }
    keys
}

/// Store the canonical pool back into both forms: the legacy `*_key` field
/// carries the first key so older builds and the renderer keep working, the
/// array carries every key. Runs after every load and before every save.
fn write_key_pool(primary: &mut String, extras: &mut Vec<String>) {
    let pool = merged_keys(primary, extras);
    *primary = pool.first().cloned().unwrap_or_default();
    *extras = pool;
}

/// Rebuild every provider key pool from its two storage forms.
pub fn sync_key_pools(s: &mut Settings) {
    write_key_pool(&mut s.openrouter_key, &mut s.openrouter_keys);
    write_key_pool(&mut s.opencode_key, &mut s.opencode_keys);
    write_key_pool(&mut s.commandcode_key, &mut s.commandcode_keys);
    write_key_pool(&mut s.deepinfra_key, &mut s.deepinfra_keys);
    write_key_pool(&mut s.nvidia_key, &mut s.nvidia_keys);
    write_key_pool(&mut s.vercel_key, &mut s.vercel_keys);
    write_key_pool(&mut s.zai_key, &mut s.zai_keys);
    write_key_pool(&mut s.claude_api_key, &mut s.claude_keys);
    for provider in &mut s.custom_providers {
        write_key_pool(&mut provider.api_key, &mut provider.api_keys);
    }
}

impl Settings {
    /// The API-key pool of a built-in provider as the gateway config should
    /// render it. Order decides consumption under the fill-first engine
    /// strategy, so the legacy primary key is always the head.
    pub fn openrouter_key_pool(&self) -> Vec<String> {
        merged_keys(&self.openrouter_key, &self.openrouter_keys)
    }

    pub fn opencode_key_pool(&self) -> Vec<String> {
        merged_keys(&self.opencode_key, &self.opencode_keys)
    }

    pub fn commandcode_key_pool(&self) -> Vec<String> {
        merged_keys(&self.commandcode_key, &self.commandcode_keys)
    }

    pub fn deepinfra_key_pool(&self) -> Vec<String> {
        merged_keys(&self.deepinfra_key, &self.deepinfra_keys)
    }

    pub fn nvidia_key_pool(&self) -> Vec<String> {
        merged_keys(&self.nvidia_key, &self.nvidia_keys)
    }

    pub fn vercel_key_pool(&self) -> Vec<String> {
        merged_keys(&self.vercel_key, &self.vercel_keys)
    }

    pub fn zai_key_pool(&self) -> Vec<String> {
        merged_keys(&self.zai_key, &self.zai_keys)
    }

    pub fn claude_key_pool(&self) -> Vec<String> {
        merged_keys(&self.claude_api_key, &self.claude_keys)
    }
}

impl CustomProvider {
    /// The API-key pool as the gateway config should render it.
    pub fn api_key_pool(&self) -> Vec<String> {
        merged_keys(&self.api_key, &self.api_keys)
    }
}

fn protect_secrets(s: &mut Settings) -> Result<(), String> {
    for field in secret_fields(s) {
        let protected = dpapi::protect(field.as_str())?;
        *field = protected;
    }
    // Key pools are dynamic, so they cannot live in the fixed secret_fields
    // array. Encrypt every entry with the same helper.
    for list in [
        &mut s.openrouter_keys,
        &mut s.opencode_keys,
        &mut s.commandcode_keys,
        &mut s.deepinfra_keys,
        &mut s.nvidia_keys,
        &mut s.vercel_keys,
        &mut s.zai_keys,
        &mut s.claude_keys,
    ] {
        for key in list.iter_mut() {
            *key = dpapi::protect(key.as_str())?;
        }
    }
    for provider in &mut s.custom_providers {
        provider.api_key = dpapi::protect(provider.api_key.as_str())?;
        for key in &mut provider.api_keys {
            *key = dpapi::protect(key.as_str())?;
        }
    }
    Ok(())
}

/// Legacy plaintext values pass through unchanged and are encrypted by the
/// next save. An undecryptable value becomes an empty string (treated as
/// unset), never ciphertext that could be used as a key.
fn unprotect_secrets(s: &mut Settings) {
    for field in secret_fields(s) {
        let plaintext = dpapi::unprotect(field.as_str()).unwrap_or_default();
        *field = plaintext;
    }
    for list in [
        &mut s.openrouter_keys,
        &mut s.opencode_keys,
        &mut s.commandcode_keys,
        &mut s.deepinfra_keys,
        &mut s.nvidia_keys,
        &mut s.vercel_keys,
        &mut s.zai_keys,
        &mut s.claude_keys,
    ] {
        for key in list.iter_mut() {
            *key = dpapi::unprotect(key.as_str()).unwrap_or_default();
        }
    }
    for provider in &mut s.custom_providers {
        provider.api_key = dpapi::unprotect(provider.api_key.as_str()).unwrap_or_default();
        for key in &mut provider.api_keys {
            *key = dpapi::unprotect(key.as_str()).unwrap_or_default();
        }
    }
}

/// Issued to the renderer so "Rotate" can mint a new key without duplicating
/// the format here. The prefix matters: clients treat `melon-` keys as ours.
pub fn generate_api_key() -> String {
    let bytes: [u8; 12] = rand::random();
    let hex: String = bytes.iter().map(|b| format!("{:02X}", b)).collect();
    format!("melon-{}", hex)
}

/// The management secret is written into config.yaml verbatim, so it must stay
/// YAML-safe: hex only, no quotes, no whitespace.
fn generate_management_secret() -> String {
    let bytes: [u8; 16] = rand::random();
    let hex: String = bytes.iter().map(|b| format!("{:02x}", b)).collect();
    format!("melon-mgmt-{}", hex)
}

#[cfg(test)]
mod tests {
    #[test]
    fn openrouter_legacy_settings_preserve_inherited_fallback() {
        let legacy: super::Settings = serde_json::from_str(
            r#"{
            "openrouterConfig": {
                "allowFallbacks": false,
                "modelProviders": {"vendor/model": {"only": ["provider"]}}
            }
        }"#,
        )
        .unwrap();
        assert!(!legacy.openrouter_config.allow_fallbacks);
        let model = &legacy.openrouter_config.model_providers["vendor/model"];
        assert_eq!(model.only, vec!["provider"]);
        assert_eq!(model.allow_fallbacks, None);
        let encoded = serde_json::to_string(&legacy).unwrap();
        let restored: super::Settings = serde_json::from_str(&encoded).unwrap();
        assert_eq!(restored.openrouter_config, legacy.openrouter_config);
    }

    #[test]
    fn the_old_60s_timeout_is_raised_once() {
        let dir = std::env::temp_dir().join(format!(
            "melontools-settings-timeout-{}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("settings.json");

        // A file written by an older build carries 60 and no migration marker.
        let legacy = super::Settings {
            stream_bootstrap_timeout_seconds: 60,
            ..Default::default()
        };
        std::fs::write(&path, serde_json::to_vec(&legacy).unwrap()).unwrap();
        let loaded = super::load_from(&path);
        assert_eq!(loaded.stream_bootstrap_timeout_seconds, 180);
        assert!(loaded.stream_timeout_migrated_180);

        // The marker protects a later deliberate choice, including 60 and off.
        for chosen in [60, 0, 45] {
            let saved = super::Settings {
                stream_bootstrap_timeout_seconds: chosen,
                stream_timeout_migrated_180: true,
                ..Default::default()
            };
            std::fs::write(&path, serde_json::to_vec(&saved).unwrap()).unwrap();
            let loaded = super::load_from(&path);
            assert_eq!(loaded.stream_bootstrap_timeout_seconds, chosen);
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn taskbar_widget_is_opt_in_and_survives_settings_roundtrip() {
        let legacy: super::Settings = serde_json::from_str("{}").unwrap();
        assert!(!legacy.taskbar_widget_visible);
        let enabled: super::Settings =
            serde_json::from_str(r#"{"taskbarWidgetVisible":true,"islandVisible":false}"#).unwrap();
        assert!(enabled.taskbar_widget_visible);
        assert!(!enabled.island_visible);
        let stored = serde_json::to_value(&enabled).unwrap();
        assert_eq!(stored["taskbarWidgetVisible"], true);
        let loaded: super::Settings = serde_json::from_value(stored).unwrap();
        assert!(loaded.taskbar_widget_visible);
    }

    use super::{
        carry_provider_models, protect_secrets, secret_fields, unprotect_secrets, ProviderModel,
        Settings,
    };

    fn legacy_settings() -> Settings {
        Settings {
            api_key: "sk-legacy-api".to_string(),
            openrouter_key: "sk-or-legacy".to_string(),
            opencode_key: "sk-oc-legacy".to_string(),
            commandcode_key: "cc-legacy-key".to_string(),
            deepinfra_key: "sk-di-legacy".to_string(),
            nvidia_key: "nv-test-key".to_string(),
            vercel_key: "sk-vc-legacy".to_string(),
            zai_key: "id.secret-legacy".to_string(),
            claude_api_key: "sk-ant-legacy".to_string(),
            management_secret: "melon-mgmt-legacy".to_string(),
            ..Default::default()
        }
    }

    #[test]
    fn legacy_plaintext_settings_are_read_unchanged() {
        let mut s = legacy_settings();
        unprotect_secrets(&mut s);
        assert_eq!(s.api_key, "sk-legacy-api");
        assert_eq!(s.openrouter_key, "sk-or-legacy");
        assert_eq!(s.opencode_key, "sk-oc-legacy");
        assert_eq!(s.commandcode_key, "cc-legacy-key");
        assert_eq!(s.deepinfra_key, "sk-di-legacy");
        assert_eq!(s.nvidia_key, "nv-test-key");
        assert_eq!(s.vercel_key, "sk-vc-legacy");
        assert_eq!(s.zai_key, "id.secret-legacy");
        assert_eq!(s.claude_api_key, "sk-ant-legacy");
        assert_eq!(s.management_secret, "melon-mgmt-legacy");
    }

    #[test]
    fn save_roundtrip_preserves_every_secret() {
        let original = legacy_settings();
        let mut stored = original.clone();
        protect_secrets(&mut stored).unwrap();

        #[cfg(windows)]
        for field in secret_fields(&mut stored) {
            assert!(
                crate::dpapi::is_protected(field),
                "secret was not protected: {}",
                field.as_str()
            );
        }
        #[cfg(not(windows))]
        for field in secret_fields(&mut stored) {
            assert!(!crate::dpapi::is_protected(field));
        }

        unprotect_secrets(&mut stored);
        assert_eq!(stored.api_key, original.api_key);
        assert_eq!(stored.openrouter_key, original.openrouter_key);
        assert_eq!(stored.opencode_key, original.opencode_key);
        assert_eq!(stored.deepinfra_key, original.deepinfra_key);
        assert_eq!(stored.nvidia_key, original.nvidia_key);
        assert_eq!(stored.vercel_key, original.vercel_key);
        assert_eq!(stored.zai_key, original.zai_key);
        assert_eq!(stored.claude_api_key, original.claude_api_key);
        assert_eq!(stored.management_secret, original.management_secret);
    }

    #[test]
    fn empty_secrets_stay_empty() {
        let mut s = Settings::default();
        protect_secrets(&mut s).unwrap();
        for field in secret_fields(&mut s) {
            assert!(field.is_empty());
        }
        unprotect_secrets(&mut s);
        for field in secret_fields(&mut s) {
            assert!(field.is_empty());
        }
    }

    #[test]
    fn undecryptable_secrets_become_empty() {
        let mut s = Settings {
            api_key: "dpapi2:AAAA".to_string(),
            openrouter_key: "dpapi:AAAA".to_string(),
            opencode_key: "dpapi:not-base64!!!".to_string(),
            deepinfra_key: "dpapi2:".to_string(),
            vercel_key: "dpapi:not-base64!!!".to_string(),
            zai_key: "dpapi2:".to_string(),
            claude_api_key: "dpapi2:".to_string(),
            management_secret: "dpapi:not-base64!!!".to_string(),
            ..Default::default()
        };
        unprotect_secrets(&mut s);
        for field in secret_fields(&mut s) {
            assert!(field.is_empty(), "ciphertext leaked: {}", field.as_str());
        }
    }

    #[test]
    fn reserved_prefix_secrets_roundtrip() {
        for value in ["dpapi:literal", "dpapi2:literal", "plain:literal"] {
            let mut s = Settings {
                api_key: value.to_string(),
                ..Default::default()
            };
            protect_secrets(&mut s).unwrap();
            #[cfg(not(windows))]
            assert!(s.api_key.starts_with(crate::dpapi::PREFIX_PLAIN));
            unprotect_secrets(&mut s);
            assert_eq!(s.api_key, value);
        }
    }

    fn cached_model(id: &str) -> ProviderModel {
        ProviderModel {
            id: id.to_string(),
            display: id.to_string(),
            ..Default::default()
        }
    }

    #[test]
    fn cached_provider_models_follow_their_key() {
        let old = Settings {
            deepinfra_key: "di-old".to_string(),
            deepinfra_models: vec![cached_model("deepseek-ai/DeepSeek-V4")],
            nvidia_key: "nv-old".to_string(),
            nvidia_models: vec![cached_model("vendor/model")],
            vercel_key: "vc-old".to_string(),
            vercel_models: vec![cached_model("anthropic/claude-sonnet-4.6")],
            zai_key: "zai-old".to_string(),
            zai_models: vec![cached_model("glm-5.3")],
            ..Default::default()
        };

        // An unchanged key with an empty payload keeps the cached list.
        let mut same = old.clone();
        same.deepinfra_models.clear();
        same.nvidia_models.clear();
        same.vercel_models.clear();
        same.zai_models.clear();
        carry_provider_models(&mut same, &old);
        assert_eq!(same.deepinfra_models, old.deepinfra_models);
        assert_eq!(same.nvidia_models, old.nvidia_models);
        assert_eq!(same.vercel_models, old.vercel_models);
        assert_eq!(same.zai_models, old.zai_models);

        // A new key clears the list even when the payload still carries it.
        let mut changed = old.clone();
        changed.deepinfra_key = "di-new".to_string();
        changed.nvidia_key = "nv-new".to_string();
        changed.vercel_key = "vc-new".to_string();
        changed.zai_key = "zai-new".to_string();
        carry_provider_models(&mut changed, &old);
        assert!(changed.deepinfra_models.is_empty());
        assert!(changed.nvidia_models.is_empty());
        assert!(changed.vercel_models.is_empty());
        assert!(changed.zai_models.is_empty());
    }

    #[test]
    fn notification_and_dashboard_toggles_default_on() {
        let s = Settings::default();
        assert!(s.notifications);
        assert_eq!(s.island_auto_collapse_seconds, 15);
        assert!(s.notify_low_quota);
        assert!(s.notify_scheduler);
        assert!(s.notify_quota_reset);
        assert!(s.dashboard_show_pool_health);
        assert!(s.dashboard_show_antigravity_pool);
        assert!(s.dashboard_show_spend);
        assert!(s.dashboard_show_scheduler);
        assert!(s.quota_reset_notified.is_empty());
    }

    #[test]
    fn legacy_settings_get_21_defaults_and_keep_explicit_values() {
        let s: Settings = serde_json::from_str(r#"{"port":19000,"notifyLowQuota":false}"#).unwrap();
        assert_eq!(s.port, 19000);
        assert!(!s.notify_low_quota);
        assert!(s.notifications);
        assert_eq!(s.island_auto_collapse_seconds, 15);
        assert!(s.notify_scheduler);
        assert!(s.notify_quota_reset);
        assert!(s.dashboard_show_pool_health);
        assert!(s.dashboard_show_antigravity_pool);
        assert!(s.dashboard_show_spend);
        assert!(s.dashboard_show_scheduler);
        assert!(s.quota_reset_notified.is_empty());

        let raw = serde_json::to_value(&s).unwrap();
        for key in [
            "notifications",
            "notifyScheduler",
            "notifyQuotaReset",
            "dashboardShowPoolHealth",
            "dashboardShowAntigravityPool",
            "dashboardShowSpend",
            "dashboardShowScheduler",
            "quotaResetNotified",
        ] {
            assert!(raw.get(key).is_some(), "missing key {key}");
        }
    }

    #[test]
    fn custom_providers_decode_with_defaults_and_roundtrip() {
        let empty: Settings = serde_json::from_str("{}").unwrap();
        assert!(empty.custom_providers.is_empty());

        let provider = super::CustomProvider {
            id: "acme".to_string(),
            name: "Acme".to_string(),
            base_url: "https://relay.example/v1".to_string(),
            protocol: "openai-chat".to_string(),
            api_key: "sk-test".to_string(),
            api_keys: Vec::new(),
            enabled: true,
            models: vec![super::CustomProviderModel {
                id: "gpt-5".to_string(),
                display: "GPT-5".to_string(),
                context_window: Some(128_000),
                enabled: true,
                alias: "acme/gpt-5".to_string(),
            }],
            priority: None,
            headers: std::collections::BTreeMap::new(),
        };
        let settings = Settings {
            custom_providers: vec![provider],
            ..Settings::default()
        };
        let encoded = serde_json::to_value(&settings).unwrap();
        assert_eq!(
            encoded["customProviders"][0]["baseUrl"],
            "https://relay.example/v1"
        );
        assert_eq!(
            encoded["customProviders"][0]["models"][0]["contextWindow"],
            128_000
        );
        let decoded: Settings = serde_json::from_value(encoded).unwrap();
        assert_eq!(decoded.custom_providers, settings.custom_providers);
    }

    #[test]
    fn a_stale_payload_keeps_fields_changed_while_the_probe_was_running() {
        let before = super::Settings::default();
        let mut current = before.clone();
        current.routing_strategy = "custom".to_string();
        current.priority_order = vec!["account-a".to_string()];
        current.codex_exe_path = "C:/Codex/ChatGPT.exe".to_string();
        current.last_update_check = Some(123);
        current.management_secret = "live-secret".to_string();
        current.api_key = "live-key".to_string();
        current.quota_reset_notified = vec!["a:week:1".to_string()];
        current.port = 19000;

        let mut payload = before.clone();
        payload.notifications = false;

        let merged = super::merge_user_payload(payload, &before, &current);
        assert_eq!(merged.routing_strategy, "custom");
        assert_eq!(merged.priority_order, vec!["account-a".to_string()]);
        assert_eq!(merged.codex_exe_path, "C:/Codex/ChatGPT.exe");
        assert_eq!(merged.last_update_check, Some(123));
        assert_eq!(merged.management_secret, "live-secret");
        assert_eq!(merged.api_key, "live-key");
        assert_eq!(merged.quota_reset_notified, vec!["a:week:1".to_string()]);
        assert_eq!(
            merged.port, 19000,
            "a port edit made during the probe must survive"
        );
        assert!(!merged.notifications, "a real user edit must survive");
    }

    #[test]
    fn a_real_payload_edit_wins_over_the_live_value() {
        let before = super::Settings::default();
        let mut current = before.clone();
        current.routing_strategy = "custom".to_string();
        current.codex_exe_path = "old".to_string();

        let mut payload = before.clone();
        payload.routing_strategy = "expirySoonFirst".to_string();
        payload.codex_exe_path = "new".to_string();

        let merged = super::merge_user_payload(payload, &before, &current);
        assert_eq!(merged.routing_strategy, "expirySoonFirst");
        assert_eq!(merged.codex_exe_path, "new");
    }
    /// The Local AI scheduling controls were UI-less on Windows: the engine
    /// read `MELON_LOCAL_*` environment variables and nothing persisted them.
    /// These fields must round-trip and stay optional for older files.
    #[test]
    fn local_ai_scheduling_settings_roundtrip() {
        let dir = std::env::temp_dir().join(format!("mt-sched-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("settings.json");
        let mut s = super::Settings::default();
        assert_eq!(s.local_parallel_requests, 1);
        assert_eq!(s.local_idle_unload_seconds, 0);
        assert_eq!(s.local_models_max, 1);
        s.local_parallel_requests = 4;
        s.local_idle_unload_seconds = 1800;
        s.local_models_max = 2;
        super::save_to(&path, &s).unwrap();
        let back = super::load_from(&path);
        assert_eq!(back.local_parallel_requests, 4);
        assert_eq!(back.local_idle_unload_seconds, 1800);
        assert_eq!(back.local_models_max, 2);
        // A file written before these fields existed keeps the defaults.
        std::fs::write(&path, r#"{"port":18317,"lang":"ru"}"#).unwrap();
        let old = super::load_from(&path);
        assert_eq!(old.local_parallel_requests, 1);
        assert_eq!(old.local_idle_unload_seconds, 0);
        assert_eq!(old.local_models_max, 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn key_pools_merge_legacy_primary_and_extras() {
        let mut s = Settings {
            zai_key: "zai-one".to_string(),
            zai_keys: vec![
                "zai-one".to_string(),
                " zai-three ".to_string(),
                String::new(),
                "zai-one".to_string(),
            ],
            ..Default::default()
        };
        super::sync_key_pools(&mut s);
        assert_eq!(s.zai_key_pool(), vec!["zai-one", "zai-three"]);
        assert_eq!(s.zai_key, "zai-one");
        assert_eq!(
            s.zai_keys,
            vec!["zai-one".to_string(), "zai-three".to_string()]
        );

        // Only the array is present: the legacy field becomes its head, so an
        // older build keeps seeing a primary key.
        let mut array_only = Settings {
            claude_keys: vec!["sk-ant-two".to_string(), "sk-ant-one".to_string()],
            ..Default::default()
        };
        super::sync_key_pools(&mut array_only);
        assert_eq!(array_only.claude_api_key, "sk-ant-two");
        assert_eq!(
            array_only.claude_key_pool(),
            vec!["sk-ant-two", "sk-ant-one"]
        );
    }

    #[test]
    fn saved_settings_roundtrip_extra_keys_with_dpapi() {
        let dir = std::env::temp_dir().join(format!("mt-keypool-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("settings.json");
        let s = Settings {
            zai_key: "zai-one".to_string(),
            zai_keys: vec!["zai-one".to_string(), "zai-two".to_string()],
            custom_providers: vec![super::CustomProvider {
                id: "acme".to_string(),
                name: "Acme".to_string(),
                base_url: "https://relay.example/v1".to_string(),
                protocol: "openai-chat".to_string(),
                api_key: "acme-one".to_string(),
                api_keys: vec!["acme-one".to_string(), "acme-two".to_string()],
                enabled: true,
                ..Default::default()
            }],
            ..Default::default()
        };
        super::save_to(&path, &s).unwrap();
        let loaded = super::load_from(&path);
        assert_eq!(
            loaded.zai_key_pool(),
            vec!["zai-one".to_string(), "zai-two".to_string()]
        );
        assert_eq!(
            loaded.custom_providers[0].api_key_pool(),
            vec!["acme-one".to_string(), "acme-two".to_string()]
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn replacing_the_primary_key_replaces_it_in_the_pool_too() {
        // The renderer only edits the legacy field; the replaced key must not
        // linger in the pool as an extra after the merge and a sync.
        let before = Settings {
            zai_key: "zai-old".to_string(),
            zai_keys: vec!["zai-old".to_string(), "zai-two".to_string()],
            ..Default::default()
        };
        let mut payload = before.clone();
        payload.zai_key = "zai-new".to_string();
        let merged = super::merge_user_payload(payload, &before, &before);
        assert_eq!(merged.zai_keys, vec!["zai-two".to_string()]);
        let mut merged = merged;
        super::sync_key_pools(&mut merged);
        assert_eq!(
            merged.zai_key_pool(),
            vec!["zai-new".to_string(), "zai-two".to_string()]
        );
    }
}
