//! Melon Tools for Windows — Codex account pool, local API gateway, chips
//! bridge and the scheduler/instances tooling. Tauri 2 backend with the same
//! vault and gateway layout as the macOS app.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod account_import;
mod agents;
mod antigravity;
mod antigravity_identity;
mod backup;
mod bridge;
mod browser_login;
mod burn_rate;
mod catalog;
mod claude;
mod codex_models;
mod codex_route;
mod custom;
mod deep_link;
mod device_login;
mod dpapi;
mod engine;
mod engine_job;
mod gateway;
mod history;
mod instances;
mod key_health;
mod live_quota;
pub mod local_ai;
mod paths;
mod plugin_settings;
mod plugins;
mod provider_import;
mod providers;
mod proxy;
mod quota;
mod routing;
mod routing_groups;
mod scheduler;
mod schema;
mod settings;
mod taskbar_widget;
mod trash;
mod updater;
mod usage;
mod vault;

use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{Emitter, Manager, State};
use tauri_plugin_notification::NotificationExt;

pub struct AppState {
    pub gw: gateway::Gateway,
    pub bridge: bridge::BridgeState,
    pub settings: std::sync::Arc<Mutex<settings::Settings>>,
    /// Engine watchdog bookkeeping.
    pub watchdog: Mutex<Watchdog>,
    /// Last validated `update_check` result. `update_apply` uses only this
    /// copy and never trusts renderer-supplied URL/digest.
    pub update: Mutex<Option<updater::UpdateInfo>>,
    /// Cached status-island payload. The renderer polls it every few seconds;
    /// without this each poll re-reads the vault and parses the full scheduler
    /// history.
    pub island: Mutex<Option<(Instant, Value)>>,
    /// Generation counter for the pointer watcher that folds the panel.
    pub island_watch: AtomicU64,
    /// Set before the first stop on every exit path. The watchdog and the Local
    /// AI supervisor re-read it before starting an engine, so a tick that was
    /// already in flight cannot bring the gateway back during shutdown.
    pub shutting_down: AtomicBool,
    /// One model-stop budget per process exit. The tray quit stops the engine
    /// and `RunEvent::Exit` then repeats the call; a second five-second wait
    /// would double the worst-case shutdown without freeing anything the first
    /// wait could not.
    pub runtime_stop_attempted: AtomicBool,
    pub local_runtime: std::sync::Arc<local_ai::LocalRuntimeManager>,
    pub download_manager: std::sync::Arc<local_ai::ModelDownloadManager>,
}

/// Keeps the local engine alive: after we started (or adopted) the gateway,
/// two consecutive failed health probes trigger a bounded restart — unless
/// the user stopped it explicitly.
#[derive(Default, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Watchdog {
    pub supervised: bool,
    pub user_stopped: bool,
    #[serde(skip)]
    pub misses: u32,
    /// Last watchdog health probe; used to stop the 1.5 s quota loop while an
    /// adopted engine is down.
    #[serde(skip)]
    pub health_ok: bool,
    pub restarts: u32,
    pub last_restart: Option<String>,
    /// Consecutive successful health probes since the last restart. Reaching
    /// `WATCHDOG_RESET_AFTER_TICKS` returns the restart budget.
    #[serde(skip)]
    pub healthy_streak: u32,
    /// Why the watchdog stopped supervising, surfaced through `gateway_status`
    /// so a disabled watchdog is visible outside the log (§2.2, W7).
    pub disabled_reason: Option<String>,
    /// One-shot guard: a long-running log is rotated by a restart once per
    /// session, so a rotation that cannot shrink the file (adopted engine that
    /// keeps its handle) does not restart the gateway on every health tick.
    #[serde(skip)]
    pub log_rotated: bool,
}

/// Restarts allowed before the watchdog stops supervising. A manual start
/// resets the budget.
const WATCHDOG_MAX_RESTARTS: u32 = 3;

/// Successful probes that earn the restart budget back. One probe runs every
/// 30 s, so this is ten minutes of uninterrupted health.
const WATCHDOG_RESET_AFTER_TICKS: u32 = 20;

/// Hard budget for the final Local AI stop. The exit path runs on the UI thread
/// and the tray quit on its own, so a model that ignores `terminate` must not
/// keep the process alive: after this the exit proceeds.
const RUNTIME_STOP_BUDGET: Duration = Duration::from_secs(5);

impl AppState {
    fn settings(&self) -> settings::Settings {
        self.settings.lock().map(|s| s.clone()).unwrap_or_default()
    }

    /// Marks the process as exiting. The watchdog and the Local AI supervisor
    /// re-read this flag (and the same `watchdog` lock) immediately before they
    /// start an engine, so a tick that overlapped the exit cannot revive the
    /// gateway between the stop and process exit (§2.2, W8).
    fn begin_shutdown(&self) {
        self.shutting_down.store(true, Ordering::SeqCst);
        if let Ok(mut guard) = self.watchdog.lock() {
            guard.user_stopped = true;
            guard.supervised = false;
            guard.health_ok = false;
        }
    }
}

/// Stops the Local AI engine with a hard budget. `RunEvent::Exit` runs on the
/// UI thread and the tray quit on its own, so a model that ignores `terminate`
/// must not keep the process alive (§2.2, W6).
///
/// `LocalRuntimeManager` exposes only `stop`, no force-kill entry point, so the
/// timeout path is a loud log rather than a second kill. The engine still dies
/// with this process: the Windows job object is kill-on-close, and the next
/// launch reaps a recorded engine PID.
fn stop_runtime_bounded(state: &AppState) -> bool {
    if state.runtime_stop_attempted.swap(true, Ordering::SeqCst) {
        return true;
    }
    match tauri::async_runtime::block_on(tokio::time::timeout(
        RUNTIME_STOP_BUDGET,
        state.local_runtime.stop(),
    )) {
        Ok(()) => true,
        Err(_) => {
            eprintln!(
                "[local-ai] stop did not finish in {} s; exiting anyway (the next launch reaps the engine)",
                RUNTIME_STOP_BUDGET.as_secs()
            );
            false
        }
    }
}

#[cfg(windows)]
fn hidden_command(_command: &mut std::process::Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        _command.creation_flags(0x0800_0000);
    }
}

// MARK: - App info / settings

#[tauri::command]
fn app_info() -> Value {
    json!({
        "name": "Melon Tools",
        "version": env!("CARGO_PKG_VERSION"),
        "platform": std::env::consts::OS,
        "dataDir": paths::appdata_dir().to_string_lossy(),
        "codexHome": paths::codex_home().to_string_lossy(),
        "enginePath": engine::engine_path().to_string_lossy(),
        "schedulerPath": scheduler::path().to_string_lossy(),
    })
}

#[tauri::command]
async fn settings_get(state: State<'_, AppState>) -> Result<Value, String> {
    settings_view(&state.settings())
}

/// Renderer-facing settings. The management secret is app-internal (the engine
/// config and management calls need the plaintext value) and must not cross the
/// IPC boundary: it is redacted, the other fields pass through unchanged.
/// The native frame follows the same three-way choice as the page. Passing
/// `None` hands the decision back to Windows for "system".
fn apply_window_theme(window: &tauri::WebviewWindow, theme: &str) {
    let value = match theme {
        "light" => Some(tauri::Theme::Light),
        "dark" => Some(tauri::Theme::Dark),
        _ => None,
    };
    let _ = window.set_theme(value);
}

fn settings_view(settings: &settings::Settings) -> Result<Value, String> {
    let mut value = serde_json::to_value(settings).map_err(|e| e.to_string())?;
    if let Some(object) = value.as_object_mut() {
        object.insert("managementSecret".to_string(), json!(""));
        object.insert(
            "schemaError".to_string(),
            json!(settings.schema_error.clone().or_else(schema::error)),
        );
    }
    Ok(value)
}

/// settings.json is already durable when this runs, so a config publication
/// failure must not be reported as a failed save: the caller would discard the
/// new state, retry, and hit the same broken store again. The warning travels
/// with the returned state instead.
fn publish_config_warning(state: &State<'_, AppState>) -> Option<String> {
    match gateway::write_config_current(|| state.settings()) {
        Ok(()) => None,
        Err(error) => {
            eprintln!("[gateway] config write failed: {error}");
            Some(error)
        }
    }
}

fn settings_view_with_warning(
    settings: &settings::Settings,
    warning: Option<String>,
) -> Result<Value, String> {
    let mut value = settings_view(settings)?;
    if let (Some(object), Some(warning)) = (value.as_object_mut(), warning) {
        object.insert("configWarning".to_string(), json!(warning));
    }
    Ok(value)
}

/// A saved tuning whose auth sync failed is still saved. Reporting `Err` made
/// the UI discard a state that is already on disk, so the failure travels as a
/// warning on a successful result.
fn tuning_result(
    view: Result<Value, String>,
    config_warning: Option<String>,
) -> Result<Value, String> {
    match view {
        Ok(mut view) => {
            if let (Some(object), Some(warning)) = (view.as_object_mut(), config_warning) {
                object.insert("configWarning".to_string(), json!(warning));
            }
            Ok(view)
        }
        Err(error) => {
            let message = match config_warning {
                Some(warning) => format!("{warning}; auth sync: {error}"),
                None => format!("auth sync: {error}"),
            };
            Ok(json!({"saved": true, "configWarning": message}))
        }
    }
}

#[tauri::command]
async fn settings_set(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    settings: settings::Settings,
) -> Result<Value, String> {
    // Snapshot only for the health probe and for deciding whether a port
    // change must restart the engine. The payload is merged against the live
    // state under the settings lock after the probe returns: another command
    // can change routing, provider models, or the check timestamp while the
    // probe is in flight, and a whole-object write would silently undo it.
    let before = state.settings();
    let was_running = gateway::health(before.port, &before.api_key).await;
    let payload = settings;
    if !(1024..=65535).contains(&payload.port) {
        return Err("порт должен быть в диапазоне 1024–65535".to_string());
    }
    if payload.quota_interval != 0 && !(60..=86_400).contains(&payload.quota_interval) {
        return Err("интервал квот: 0 (выключено) или от 60 до 86400 секунд".to_string());
    }
    if payload.lang != "ru" && payload.lang != "en" {
        return Err("неизвестный язык".to_string());
    }
    if payload.theme != "system" && payload.theme != "light" && payload.theme != "dark" {
        return Err("неизвестная тема".to_string());
    }
    if !settings::ISLAND_AUTO_COLLAPSE_CHOICES.contains(&payload.island_auto_collapse_seconds) {
        return Err("автосворачивание островка: 0, 5, 10, 15 или 20 секунд".to_string());
    }
    let merged = {
        let mut guard = state
            .settings
            .lock()
            .map_err(|_| "settings lock".to_string())?;
        let mut merged = settings::merge_user_payload(payload, &before, &guard);
        // The in-memory state must carry canonical pools too: the gateway
        // renders key pools on the fly from both storage forms.
        settings::sync_key_pools(&mut merged);
        settings::save(&merged)?;
        *guard = merged.clone();
        merged
    };
    if let Ok(mut guard) = state.island.lock() {
        *guard = None;
    }
    proxy::configure(&merged);
    bridge::invalidate_providers(&state.bridge);
    // Write the config on every save, not only when the health probe said the
    // engine was up. A stopped or just-starting engine still needs the newest
    // file, and a false-negative probe must not leave the old port/key on disk.
    let config_warning = publish_config_warning(&state);
    if before.lang != merged.lang {
        let _ = refresh_tray_menu(&app, &merged.lang);
    }
    if let Some(window) = app.get_webview_window("main") {
        apply_window_theme(&window, &merged.theme);
    }
    set_island_visible(&app, merged.island_visible);
    taskbar_widget::set_visible(&app, merged.taskbar_widget_visible);
    if was_running && before.port != merged.port {
        let _ = stop_gateway(state.inner()).await;
        let _ = start_gateway(state.inner()).await;
    }
    settings_view_with_warning(&merged, config_warning)
}

// MARK: - Gateway

#[tauri::command]
async fn gateway_status(state: State<'_, AppState>) -> Result<Value, String> {
    let settings = state.settings();
    let running = gateway::health(settings.port, &settings.api_key).await;
    Ok(json!({
        "running": running,
        "port": settings.port,
        "requestsLastMinute": gateway::requests_last_minute(),
        "liveQuotaTickMs": live_quota::last_tick_ms(),
        "schemaError": schema::error(),
        "sidecarFound": gateway::resolve_sidecar().is_some(),
        "dataDir": paths::appdata_dir().to_string_lossy(),
        "logPath": paths::log_path().to_string_lossy(),
        "watchdog": state
            .watchdog
            .lock()
            .map(|w| w.clone())
            .unwrap_or_default(),
    }))
}

#[tauri::command]
async fn support_bundle(state: State<'_, AppState>) -> Result<Value, String> {
    let settings = state.settings();
    let running = gateway::health(settings.port, &settings.api_key).await;
    let accounts = vault::list_views();
    let blocked = accounts
        .iter()
        .filter(|account| {
            account
                .get("blocked")
                .and_then(Value::as_bool)
                .unwrap_or(false)
        })
        .count();
    let quota_errors = accounts
        .iter()
        .filter(|account| {
            account
                .get("quotaError")
                .map(|v| !v.is_null())
                .unwrap_or(false)
        })
        .count();
    let scheduler = scheduler::summary();
    let log = paths::log_path();
    let config = paths::config_path();
    let watchdog = state.watchdog.lock().map(|w| w.clone()).unwrap_or_default();
    Ok(json!({
        "generatedAt": chrono::Utc::now().to_rfc3339(),
        "app": {
            "version": env!("CARGO_PKG_VERSION"),
            "platform": std::env::consts::OS,
            "arch": std::env::consts::ARCH,
        },
        "gateway": {
            "running": running,
            "port": settings.port,
            "requestsLastMinute": gateway::requests_last_minute(),
            "liveQuotaTickMs": live_quota::last_tick_ms(),
            "watchdog": watchdog,
            "logBytes": std::fs::metadata(&log).map(|m| m.len()).unwrap_or(0),
            "configBytes": std::fs::metadata(&config).map(|m| m.len()).unwrap_or(0),
        },
        "settings": {
            "lang": settings.lang,
            "theme": settings.theme,
            "quotaInterval": settings.quota_interval,
            "routingStrategy": settings.routing_strategy,
            "gatewayStrategy": settings.gateway_strategy,
            "notifications": settings.notifications,
            "schemaVersion": settings.schema_version,
        },
        "accounts": {
            "count": accounts.len(),
            "blocked": blocked,
            "quotaErrors": quota_errors,
        },
        "scheduler": {
            "taskCount": scheduler.get("taskCount").cloned().unwrap_or(json!(0)),
            "historyCount": scheduler.get("historyCount").cloned().unwrap_or(json!(0)),
            "enabledCount": scheduler.get("enabledCount").cloned().unwrap_or(json!(0)),
        },
        "paths": {
            "dataDir": paths::appdata_dir().to_string_lossy(),
            "codexHome": paths::codex_home().to_string_lossy(),
            "enginePath": engine::engine_path().to_string_lossy(),
            "schedulerPath": scheduler::path().to_string_lossy(),
        },
        "schemaError": schema::error(),
    }))
}

async fn start_gateway(state: &AppState) -> Result<String, String> {
    let result = gateway::start(&state.gw, || state.settings()).await?;
    // The start path waits for the catalog refresh and may adopt an engine that
    // is already running. Read the settings again: the port or key can have
    // changed while that await was in flight, and Codex must point at the
    // engine that is actually listening now.
    let settings = state.settings();
    // Generate the catalog before pointing Codex at it; a dangling
    // model_catalog_json can stop the Codex app from starting.
    if let Ok(client) = quota::local_client() {
        let _ = codex_route::sync_catalog(&client, settings.port, &settings.api_key).await;
    }
    if std::path::Path::new(&codex_route::catalog_path()).exists() {
        let _ = codex_route::apply(settings.port, &settings.api_key);
    }
    if let Ok(mut guard) = state.watchdog.lock() {
        guard.supervised = true;
        guard.user_stopped = false;
        guard.misses = 0;
        guard.health_ok = true;
        // A manual start resets the restart budget: the user asked for it.
        guard.restarts = 0;
        guard.healthy_streak = 0;
        guard.disabled_reason = None;
    }
    Ok(result)
}

async fn stop_gateway(state: &AppState) -> Result<String, String> {
    let result = gateway::stop(&state.gw)?;
    let _ = codex_route::remove();
    if let Ok(mut guard) = state.watchdog.lock() {
        guard.user_stopped = true;
        guard.supervised = false;
        guard.health_ok = false;
    }
    Ok(result)
}

#[tauri::command]
async fn gateway_start(state: State<'_, AppState>) -> Result<String, String> {
    start_gateway(state.inner()).await
}

#[tauri::command]
async fn gateway_stop(state: State<'_, AppState>) -> Result<String, String> {
    stop_gateway(state.inner()).await
}

/// Mint a new gateway key and rewrite everything that holds the old one.
///
/// The engine authenticates clients against `config.yaml`, and the Codex route
/// writes the key into its own config, so both are refreshed while the gateway
/// is stopped. A live engine keeps the old key until the next start, which is
/// what the macOS app does too: it never restarts silently on rotation.
#[tauri::command]
async fn gateway_rotate_key(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<Value, String> {
    let key = settings::generate_api_key();
    mutate_settings(&state, |s| s.api_key = key.clone())?;
    let config_warning = publish_config_warning(&state);
    let settings = state.settings();
    if gateway::health(settings.port, &settings.api_key).await {
        // The running engine still holds the previous key: point Codex at the
        // service instead of at a key that no longer matches.
        let _ = codex_route::apply(settings.port, &settings.api_key);
    }
    let _ = app.emit("settings-changed", ());
    settings_view_with_warning(&settings, config_warning)
}

/// Rewrites config.yaml + gateway auth files from the vault.
#[tauri::command]
async fn gateway_sync(state: State<'_, AppState>) -> Result<Value, String> {
    // The config is written even when the engine is stopped: its next start
    // reads this file. Auth files are only touched while it runs, because a
    // stopped engine cannot need them and a failed probe must not turn into a
    // destructive sync of a stale vault.
    gateway::write_config_current(|| state.settings())?;
    let settings = state.settings();
    let running = gateway::health(settings.port, &settings.api_key).await;
    let written = if running {
        gateway::sync_accounts(&settings)?
    } else {
        0
    };
    Ok(json!({ "syncedAccounts": written, "gatewayRunning": running }))
}

#[tauri::command]
async fn gateway_check(state: State<'_, AppState>) -> Result<String, String> {
    let settings = state.settings();
    gateway::check_api(settings.port, &settings.api_key).await
}

#[tauri::command]
async fn gateway_recent_calls(limit: Option<usize>) -> Result<Value, String> {
    Ok(gateway::recent_calls(limit.unwrap_or(10)))
}

#[tauri::command]
async fn agents_state() -> Result<Value, String> {
    Ok(agents::snapshot())
}

#[tauri::command]
async fn agent_apply(
    id: String,
    model: Option<String>,
    effort: Option<String>,
) -> Result<Value, String> {
    agents::apply(
        &id,
        model.as_deref().unwrap_or(""),
        effort.as_deref().unwrap_or(""),
    )
}

#[tauri::command]
async fn agent_revert(id: String) -> Result<Value, String> {
    agents::revert(&id)
}

/// Opens Explorer with the file selected. Used by the agent backup list; a
/// missing path is an error instead of opening the default folder.
#[tauri::command]
async fn reveal_path(path: String) -> Result<(), String> {
    // A UNC target would make Explorer reach a network share chosen by the
    // renderer. Everything revealed here is local app data.
    if path.starts_with(r"\\") || path.starts_with("//") {
        return Err("pathNotFound".to_string());
    }
    let target = std::path::PathBuf::from(&path);
    if !target.exists() {
        return Err("pathNotFound".to_string());
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        std::process::Command::new("explorer")
            .arg(format!("/select,\"{}\"", target.display()))
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map_err(|error| error.to_string())?;
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg("-R")
            .arg(&target)
            .spawn()
            .map_err(|error| error.to_string())?;
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        let _ = target;
    }
    Ok(())
}

#[tauri::command]
async fn custom_agent_save(agent: Value) -> Result<Value, String> {
    agents::save_custom(&agent)
}

#[tauri::command]
async fn custom_agent_remove(id: String) -> Result<Value, String> {
    agents::remove_custom(&id)
}

/// Hands the renderer the page the app was asked to open. The window is shown
/// before the answer, so a link from a shortcut never leaves a hidden window.
#[tauri::command]
async fn deep_link_target(app: tauri::AppHandle) -> Result<Option<Value>, String> {
    let target = deep_link::from_args(std::env::args());
    if target.is_some() {
        show_main_window(&app);
    }
    serde_json::to_value(target)
        .map(Some)
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn routing_groups(state: State<'_, AppState>) -> Result<Value, String> {
    Ok(routing_groups::snapshot(&state.settings()))
}

#[tauri::command]
async fn routing_group_save(group: Value) -> Result<Value, String> {
    routing_groups::upsert(group)
}

#[tauri::command]
async fn routing_group_delete(id: String) -> Result<Value, String> {
    routing_groups::remove(&id)
}

#[tauri::command]
async fn routing_group_toggle(id: String, enabled: bool) -> Result<Value, String> {
    routing_groups::set_enabled(&id, enabled)
}

#[tauri::command]
async fn usage_load(limit: Option<usize>) -> Result<Value, String> {
    serde_json::to_value(usage::load(limit)).map_err(|error| error.to_string())
}

/// Key health report for the provider cards: reads the telemetry tail,
/// advances the breaker state and returns per-credential status.
#[tauri::command]
async fn key_health_get() -> Result<Value, String> {
    let refresh = key_health::refresh();
    Ok(key_health::report(&refresh.store))
}

/// Explicit "Clear history" action of the Usage screen: removes the day files
/// and reports how many went away, so the UI can refresh in one round trip.
#[tauri::command]
async fn usage_clear() -> Result<Value, String> {
    let removed = usage::clear()?;
    let snapshot = usage::load(None);
    serde_json::to_value(serde_json::json!({ "removed": removed, "usage": snapshot }))
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn gateway_recent_usage(limit: Option<usize>) -> Result<Value, String> {
    Ok(gateway::recent_usage(limit.unwrap_or(10)))
}

#[tauri::command]
async fn gateway_models(state: State<'_, AppState>) -> Result<Value, String> {
    let settings = state.settings();
    gateway::models(settings.port, &settings.api_key).await
}

// MARK: - Vault + quotas

#[tauri::command]
async fn vault_list() -> Result<Vec<Value>, String> {
    Ok(vault::list_views())
}

/// Last quota reading before a refresh, used to detect a crossing and a
/// recovered block.
type PreviousQuota = HashMap<String, PreviousAccount>;

#[derive(Clone)]
struct PreviousAccount {
    hourly: Option<f64>,
    weekly: Option<f64>,
    blocked: bool,
    block_code: Option<String>,
}

fn quota_snapshot() -> PreviousQuota {
    vault::accounts()
        .into_iter()
        .filter_map(|account| {
            let quota = account.quota.clone()?;
            let block_code = account.block_info().and_then(|info| {
                info.get("code")
                    .and_then(|code| code.as_str())
                    .map(String::from)
            });
            let id = account.id.clone();
            Some((
                id,
                PreviousAccount {
                    hourly: quota.hourly_remaining_percent,
                    weekly: quota.weekly_remaining_percent,
                    blocked: account.is_blocked(),
                    block_code,
                },
            ))
        })
        .collect()
}

#[tauri::command]
async fn quota_refresh(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    id: Option<String>,
) -> Result<Value, String> {
    let client = quota::client()?;
    let previous = quota_snapshot();
    let errors = quota::refresh_all(&client, id.as_deref()).await;
    let settings = state.settings();
    // Reconcile recovered sticky pauses before the UI and toasts read the
    // account state; otherwise the block lingers until the next live tick.
    live_quota::tick(&settings).await;
    let synced = if gateway::health(settings.port, &settings.api_key).await {
        gateway::sync_accounts(&settings)?
    } else {
        0
    };
    notify_after_refresh(&app, &state, &previous);
    Ok(json!({
        "accounts": vault::list_views(),
        "errors": errors,
        "syncedAccounts": synced,
    }))
}

/// Read-only quota history for the sparkline strips.
#[tauri::command]
fn quota_history() -> Vec<Value> {
    history::ipc_samples()
}

/// Redeem one banked Codex reset credit and refresh that account immediately.
/// The UI confirms before calling this command; `redeem_request_id` makes the
/// backend call idempotent, and the in-flight guard blocks double clicks.
#[tauri::command]
async fn reset_activate(state: State<'_, AppState>, id: String) -> Result<Value, String> {
    let account = vault::accounts()
        .into_iter()
        .find(|account| account.id == id)
        .ok_or_else(|| "аккаунт не найден".to_string())?;
    let available = vault::list_views()
        .into_iter()
        .find(|view| view.get("id").and_then(|value| value.as_str()) == Some(id.as_str()))
        .and_then(|view| {
            view.get("resetCreditsAvailable")
                .and_then(|value| value.as_i64())
        })
        .unwrap_or(0);
    if available <= 0 {
        return Err("no_credit".to_string());
    }
    let client = quota::client()?;
    if !quota::begin_reset(&id) {
        return Err("reset_in_progress".to_string());
    }
    let outcome = match quota::consume_reset_credit(&client, &account).await {
        Ok(outcome) => outcome,
        Err(error) => {
            quota::end_reset(&id);
            return Err(error);
        }
    };
    // Keep the card truthful even if the follow-up quota fetch fails: a
    // successful redemption always spends one credit.
    if outcome == "reset" {
        let remaining = (available - 1).max(0);
        let _ = vault::set_account_field(&id, move |item| {
            if !item
                .get("quota")
                .map(|value| value.is_object())
                .unwrap_or(false)
            {
                item["quota"] = json!({});
            }
            item["quota"]["resetCreditsAvailable"] = json!(remaining);
        });
    }
    let errors = quota::refresh_all(&client, Some(&id)).await;
    quota::end_reset(&id);
    let settings = state.settings();
    live_quota::tick(&settings).await;
    let synced = if gateway::health(settings.port, &settings.api_key).await {
        gateway::sync_accounts(&settings)?
    } else {
        0
    };
    Ok(json!({
        "accounts": vault::list_views(),
        "outcome": outcome,
        "errors": errors,
        "syncedAccounts": synced,
    }))
}

/// One place that runs every toast that depends on a fresh quota pass.
fn notify_after_refresh(app: &tauri::AppHandle, state: &AppState, previous: &PreviousQuota) {
    check_low_quota(app, state, previous);
    check_quota_reset(app, state, previous);
    check_pool_switch(app, state);
}

/// Toast when a provider credential trips the health breaker. Like the pool
/// switch notice, this narrates what the engine handles on its own, so it is
/// opt-in; key_health::take_toasts keeps the per-credential debounce.
/// Last `n` characters of a string, byte-slice safe.
fn tail(s: &str, n: usize) -> String {
    let count = s.chars().count();
    s.chars().skip(count.saturating_sub(n)).collect()
}

fn check_key_health(app: &tauri::AppHandle, state: &AppState, refresh: &key_health::Refresh) {
    if refresh.trips.is_empty() {
        return;
    }
    let settings = state.settings();
    if !settings.notifications || !settings.notify_key_health {
        return;
    }
    let now = chrono::Utc::now().timestamp();
    let mut store = refresh.store.clone();
    let toasts = key_health::take_toasts(&mut store, refresh.trips.clone(), now);
    let _ = key_health::persist(&store);
    let Some(trip) = toasts.into_iter().next() else {
        return;
    };
    let english = settings.lang == "en";
    let minutes = (trip.rest_secs / 60).max(1);
    let key_tail = tail(&trip.auth, 6);
    let body = if english {
        format!(
            "{} · key {}… rests {} min after {} failures",
            trip.provider, key_tail, minutes, trip.failures
        )
    } else {
        format!(
            "{} · ключ {}… отдыхает {} мин после {} ошибок",
            trip.provider, key_tail, minutes, trip.failures
        )
    };
    let _ = app
        .notification()
        .builder()
        .title(if english {
            "Melon Tools · key cooling down"
        } else {
            "Melon Tools · ключ остывает"
        })
        .body(body)
        .show();
}

/// Toast when the routing leader changes because the previous leader got
/// blocked. A manual reorder, a strategy switch or a removal stays silent: the
/// notice explains a forced handover, not every order change.
fn check_pool_switch(app: &tauri::AppHandle, state: &AppState) {
    let settings = state.settings();
    if !settings.notifications || !settings.notify_pool_switch {
        return;
    }
    let accounts = vault::accounts();
    let (order, _blocked) = routing::resolve(
        &accounts,
        &settings.routing_strategy,
        &settings.priority_order,
    );
    let Some(leader_id) = order.first().cloned() else {
        return;
    };
    let now = chrono::Utc::now().timestamp();
    let Ok(mut guard) = state.settings.lock() else {
        return;
    };
    let previous_leader = guard.pool_leader_id.replace(leader_id.clone());
    let Some(previous_id) = previous_leader else {
        // First pass after the update: seed the baseline without a toast.
        let _ = settings::save(&guard);
        return;
    };
    if previous_id == leader_id {
        return;
    }
    let Some(from) = accounts.iter().find(|account| account.id == previous_id) else {
        guard.pool_leader_id = Some(leader_id);
        let _ = settings::save(&guard);
        return;
    };
    if !from.is_blocked() {
        let _ = settings::save(&guard);
        return;
    }
    let Some(to) = accounts.iter().find(|account| account.id == leader_id) else {
        guard.pool_leader_id = Some(leader_id.clone());
        let _ = settings::save(&guard);
        return;
    };
    let pair = format!("{previous_id}|{leader_id}");
    let last_at = guard.pool_switch_notified_at.unwrap_or(0);
    if guard.pool_switch_notified.as_deref() == Some(pair.as_str()) && now - last_at < 600 {
        guard.pool_leader_id = Some(leader_id);
        let _ = settings::save(&guard);
        return;
    }
    let english = guard.lang == "en";
    let body = if english {
        format!(
            "{} → {} · {}% 5 h · {}% weekly",
            from.display_name(),
            to.display_name(),
            to.quota
                .as_ref()
                .and_then(|q| q.hourly_remaining_percent)
                .map(|v| v.round() as i64)
                .unwrap_or(0),
            to.quota
                .as_ref()
                .and_then(|q| q.weekly_remaining_percent)
                .map(|v| v.round() as i64)
                .unwrap_or(0),
        )
    } else {
        format!(
            "{} → {} · {}% 5 ч · {}% неделя",
            from.display_name(),
            to.display_name(),
            to.quota
                .as_ref()
                .and_then(|q| q.hourly_remaining_percent)
                .map(|v| v.round() as i64)
                .unwrap_or(0),
            to.quota
                .as_ref()
                .and_then(|q| q.weekly_remaining_percent)
                .map(|v| v.round() as i64)
                .unwrap_or(0),
        )
    };
    guard.pool_leader_id = Some(leader_id);
    guard.pool_switch_notified = Some(pair);
    guard.pool_switch_notified_at = Some(now);
    let _ = settings::save(&guard);
    drop(guard);
    let _ = app
        .notification()
        .builder()
        .title(if english {
            "Melon Tools · pool switched"
        } else {
            "Melon Tools · пул переключился"
        })
        .body(body)
        .show();
}

/// Toast when a refreshed window crosses below its account reserve (10 % when
/// the reserve is unset). `history::claim_notification` persists the reset
/// window id, so each window notifies at most once across restarts.
fn check_low_quota(app: &tauri::AppHandle, state: &AppState, previous: &PreviousQuota) {
    let settings = state.settings();
    if !settings.notifications || !settings.notify_low_quota {
        return;
    }
    let now = chrono::Utc::now().timestamp();
    let english = settings.lang == "en";
    for account in vault::accounts() {
        let Some(quota) = account.quota.clone() else {
            continue;
        };
        let before = previous.get(&account.id);
        let checks = [
            (
                "5h",
                quota.hourly_remaining_percent,
                quota.hourly_reset_at,
                account.hourly_reserve_percent,
                before.and_then(|value| value.hourly),
                3600i64,
                if english {
                    "5-hour window"
                } else {
                    "5-часовое окно"
                },
            ),
            (
                "week",
                quota.weekly_remaining_percent,
                quota.weekly_reset_at,
                account.weekly_reserve_percent,
                before.and_then(|value| value.weekly),
                21600i64,
                if english {
                    "weekly window"
                } else {
                    "недельное окно"
                },
            ),
        ];
        for (kind, remaining, reset_at, reserve, before_value, cooldown, label) in checks {
            let Some(remaining) = remaining else {
                continue;
            };
            let threshold = reserve
                .filter(|value| *value > 0)
                .map(|value| value as f64)
                .unwrap_or(10.0);
            let key = format!("{}:{}", account.id, kind);
            let claimed = history::claim_notification(
                &key,
                before_value,
                Some(remaining),
                threshold,
                reset_at,
                now,
                cooldown,
            )
            .unwrap_or(false);
            if !claimed {
                continue;
            }
            let body = if english {
                format!(
                    "{}: {}% left ≤ {}% threshold ({})",
                    account.display_name(),
                    remaining.round() as i64,
                    threshold.round() as i64,
                    label
                )
            } else {
                format!(
                    "{}: осталось {}% ≤ порога {}% ({})",
                    account.display_name(),
                    remaining.round() as i64,
                    threshold.round() as i64,
                    label
                )
            };
            let _ = app
                .notification()
                .builder()
                .title(if english {
                    "Melon Tools · low quota"
                } else {
                    "Melon Tools · низкая квота"
                })
                .body(body)
                .show();
        }
    }
}

/// One toast per account/window when a refresh turns a blocked account into a
/// usable one. The marker is stored in settings, so restarts cannot repeat it.
fn check_quota_reset(app: &tauri::AppHandle, state: &AppState, previous: &PreviousQuota) {
    let settings = state.settings();
    if !settings.notifications || !settings.notify_quota_reset {
        return;
    }
    let english = settings.lang == "en";
    let now = chrono::Utc::now().timestamp();
    let mut markers = settings.quota_reset_notified.clone();
    let mut changed = false;
    for account in vault::accounts() {
        let Some(before) = previous.get(&account.id) else {
            continue;
        };
        let Some(window) = before.block_code.as_deref().and_then(quota::block_window) else {
            continue;
        };
        let reset_at = match window {
            "hourly" => account
                .quota
                .as_ref()
                .and_then(|quota| quota.hourly_reset_at),
            "weekly" => account
                .quota
                .as_ref()
                .and_then(|quota| quota.weekly_reset_at),
            _ => None,
        }
        .map(|value| value + vault::APPLE_REF_UNIX_OFFSET);
        let key = quota::reset_notification_key(&account.id, window, reset_at, now);
        let notified = markers.iter().any(|marker| marker == &key);
        if !quota::should_notify_quota_reset(before.blocked, account.is_blocked(), notified) {
            continue;
        }
        markers.push(key);
        changed = true;
        let label = match (english, window) {
            (true, "hourly") => "5-hour window",
            (true, "weekly") => "weekly window",
            (false, "hourly") => "5-часовое окно",
            (false, "weekly") => "недельное окно",
            (true, _) => "quota",
            (false, _) => "квота",
        };
        let body = if english {
            format!("{}: {} is available again", account.display_name(), label)
        } else {
            format!("{}: {} снова доступна", account.display_name(), label)
        };
        let _ = app
            .notification()
            .builder()
            .title(if english {
                "Melon Tools · quota reset"
            } else {
                "Melon Tools · сброс квоты"
            })
            .body(body)
            .show();
    }
    if changed {
        if markers.len() > 200 {
            let excess = markers.len() - 200;
            markers.drain(0..excess);
        }
        if let Ok(mut guard) = state.settings.lock() {
            guard.quota_reset_notified = markers;
            let _ = settings::save(&guard);
        }
    }
}

#[tauri::command]
async fn switch_account(state: State<'_, AppState>, id: String) -> Result<Value, String> {
    let account = vault::accounts()
        .into_iter()
        .find(|a| a.id == id)
        .ok_or_else(|| "аккаунт не найден".to_string())?;
    let path = vault::write_codex_auth(&account)?;
    let mut raw = vault::load_raw();
    raw["currentAccountId"] = json!(id);
    vault::save_raw(&raw)?;
    let settings = state.settings();
    if gateway::health(settings.port, &settings.api_key).await {
        // A broken or partial vault must fail the caller and leave auth files
        // alone; swallowing this error is how a prune used to go unnoticed.
        gateway::sync_accounts(&settings)?;
    }
    Ok(json!({ "authPath": path.to_string_lossy() }))
}

#[tauri::command]
async fn import_current_auth(state: State<'_, AppState>) -> Result<Value, String> {
    let tokens = vault::read_codex_auth_tokens()
        .ok_or_else(|| "не нашёл %USERPROFILE%\\.codex\\auth.json — войдите в Codex".to_string())?;
    let result = vault::upsert_from_tokens(&tokens)?;
    let settings = state.settings();
    if gateway::health(settings.port, &settings.api_key).await {
        // A broken or partial vault must fail the caller and leave auth files
        // alone; swallowing this error is how a prune used to go unnoticed.
        gateway::sync_accounts(&settings)?;
    }
    Ok(json!({ "result": result, "accounts": vault::list_views() }))
}

#[tauri::command]
async fn import_json_accounts(
    state: State<'_, AppState>,
    content: String,
) -> Result<Value, String> {
    let result = account_import::import_json(&content)?;
    let settings = state.settings();
    if gateway::health(settings.port, &settings.api_key).await {
        // A broken or partial vault must fail the caller and leave auth files
        // alone; swallowing this error is how a prune used to go unnoticed.
        gateway::sync_accounts(&settings)?;
    }
    Ok(json!({
        "result": result,
        "accounts": vault::list_views(),
    }))
}

#[tauri::command]
async fn account_refresh_tokens(id: String) -> Result<Vec<Value>, String> {
    let account = vault::accounts()
        .into_iter()
        .find(|a| a.id == id)
        .ok_or_else(|| "аккаунт не найден".to_string())?;
    let client = quota::client()?;
    let tokens = quota::refresh_tokens(&client, &account).await?;
    vault::update_tokens(&id, &tokens, &chrono::Utc::now().to_rfc3339())?;
    Ok(vault::list_views())
}

#[tauri::command]
async fn account_wake(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    id: String,
    model: Option<String>,
) -> Result<Value, String> {
    let account = vault::accounts()
        .into_iter()
        .find(|a| a.id == id)
        .ok_or_else(|| "аккаунт не найден".to_string())?;
    let client = quota::client()?;
    let previous = quota_snapshot();
    let res = quota::wake_account(&client, &account, model.as_deref()).await;
    let errors = match res {
        Ok(()) => Vec::new(),
        Err(e) => vec![format!("{}: {}", account.display_name(), e)],
    };
    let settings = state.settings();
    live_quota::tick(&settings).await;
    let synced = if gateway::health(settings.port, &settings.api_key).await {
        gateway::sync_accounts(&settings)?
    } else {
        0
    };
    notify_after_refresh(&app, &state, &previous);
    Ok(json!({
        "accounts": vault::list_views(),
        "errors": errors,
        "syncedAccounts": synced,
    }))
}

#[tauri::command]
async fn accounts_wake_selected(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    ids: Vec<String>,
    model: Option<String>,
) -> Result<Value, String> {
    let client = quota::client()?;
    let previous = quota_snapshot();
    let errors = quota::wake_accounts(&client, &ids, model.as_deref()).await;
    let settings = state.settings();
    live_quota::tick(&settings).await;
    let synced = if gateway::health(settings.port, &settings.api_key).await {
        gateway::sync_accounts(&settings)?
    } else {
        0
    };
    notify_after_refresh(&app, &state, &previous);
    Ok(json!({
        "accounts": vault::list_views(),
        "errors": errors,
        "syncedAccounts": synced,
    }))
}

#[tauri::command]
async fn accounts_wake_sleeping(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    model: Option<String>,
) -> Result<Value, String> {
    let client = quota::client()?;
    let previous = quota_snapshot();
    let errors = quota::wake_sleeping(&client, model.as_deref()).await;
    let settings = state.settings();
    live_quota::tick(&settings).await;
    let synced = if gateway::health(settings.port, &settings.api_key).await {
        gateway::sync_accounts(&settings)?
    } else {
        0
    };
    notify_after_refresh(&app, &state, &previous);
    Ok(json!({
        "accounts": vault::list_views(),
        "errors": errors,
        "syncedAccounts": synced,
    }))
}

#[tauri::command]
async fn save_reserves(
    state: State<'_, AppState>,
    id: String,
    hourly: Option<i64>,
    weekly: Option<i64>,
    pool_enabled: Option<bool>,
) -> Result<Vec<Value>, String> {
    vault::set_account_field(&id, move |item| {
        item["hourlyReservePercent"] = json!(hourly);
        item["weeklyReservePercent"] = json!(weekly);
        if let Some(enabled) = pool_enabled {
            if item
                .get("poolEnabled")
                .and_then(Value::as_bool)
                .unwrap_or(true)
                != enabled
            {
                item["poolEnabled"] = json!(enabled);
            }
        }
    })?;
    let settings = state.settings();
    if gateway::health(settings.port, &settings.api_key).await {
        // A broken or partial vault must fail the caller and leave auth files
        // alone; swallowing this error is how a prune used to go unnoticed.
        gateway::sync_accounts(&settings)?;
    }
    Ok(vault::list_views())
}

#[tauri::command]
async fn delete_account(state: State<'_, AppState>, id: String) -> Result<Vec<Value>, String> {
    // Keep the removed account recoverable before its token is dropped. A
    // failure here must not block the delete: the user asked for it.
    if let Some(raw) = vault::load_raw()
        .get("accounts")
        .and_then(|value| value.as_array())
        .and_then(|accounts| {
            accounts
                .iter()
                .find(|item| item.get("id").and_then(|value| value.as_str()) == Some(id.as_str()))
                .cloned()
        })
    {
        let _ = trash::add_codex(&raw);
    }
    vault::delete_account(&id)?;
    let settings = state.settings();
    if gateway::health(settings.port, &settings.api_key).await {
        // A broken or partial vault must fail the caller and leave auth files
        // alone; swallowing this error is how a prune used to go unnoticed.
        gateway::sync_accounts(&settings)?;
    }
    Ok(vault::list_views())
}

// MARK: - Account trash

#[tauri::command]
fn trash_list() -> Value {
    trash::list()
}

#[tauri::command]
async fn trash_restore(state: State<'_, AppState>, id: String) -> Result<Value, String> {
    let platform = trash::restore(&id)?;
    let settings = state.settings();
    if platform == "codex" && gateway::health(settings.port, &settings.api_key).await {
        gateway::sync_accounts(&settings)?;
    }
    Ok(json!({
        "platform": platform,
        "accounts": vault::list_views(),
        "trash": trash::list(),
    }))
}

#[tauri::command]
fn trash_delete(id: String) -> Result<Value, String> {
    trash::delete(&id)?;
    Ok(trash::list())
}

#[tauri::command]
fn trash_empty() -> Result<Value, String> {
    trash::empty()?;
    Ok(trash::list())
}

#[tauri::command]
fn trash_export(id: String) -> Result<Value, String> {
    let path = trash::export_to_file(&id)?;
    Ok(json!({ "path": path.to_string_lossy() }))
}

// MARK: - Device login (add an account)

#[tauri::command]
async fn device_login_start() -> Result<Value, String> {
    let client = quota::client()?;
    device_login::start(&client).await
}

#[tauri::command]
async fn device_login_poll(
    state: State<'_, AppState>,
    device_auth_id: String,
    user_code: String,
) -> Result<Value, String> {
    let client = quota::client()?;
    match device_login::poll(&client, &device_auth_id, &user_code).await? {
        Some(tokens) => {
            let result = vault::upsert_from_tokens(&tokens)?;
            let settings = state.settings();
            if gateway::health(settings.port, &settings.api_key).await {
                gateway::sync_accounts(&settings)?;
            }
            Ok(json!({ "done": true, "result": result, "accounts": vault::list_views() }))
        }
        None => Ok(json!({ "done": false })),
    }
}

// MARK: - Browser login (PKCE + loopback)

/// Starts a PKCE login and returns the authorize URL the UI opens. The exchange
/// runs in the background; `browser_login_status` reports the outcome.
#[tauri::command]
async fn browser_login_start() -> Result<Value, String> {
    browser_login::start()
}

#[tauri::command]
async fn browser_login_status(state: State<'_, AppState>) -> Result<Value, String> {
    let snapshot = browser_login::status();
    // A finished login changed the vault outside the renderer, so refresh the
    // engine's account table here instead of waiting for the next poll tick.
    if snapshot.get("status").and_then(Value::as_str) == Some("done") {
        let settings = state.settings();
        if gateway::health(settings.port, &settings.api_key).await {
            gateway::sync_accounts(&settings)?;
        }
    }
    Ok(snapshot)
}

#[tauri::command]
async fn browser_login_cancel() -> Result<Value, String> {
    browser_login::cancel();
    Ok(browser_login::status())
}

// MARK: - Routing

#[tauri::command]
async fn routing_state(state: State<'_, AppState>) -> Result<Value, String> {
    let settings = state.settings();
    let accounts = vault::accounts();
    let burn = routing::burn_factors(&accounts);
    let (ordered, blocked) = routing::resolve_scored(
        &accounts,
        &settings.routing_strategy,
        &settings.priority_order,
        &settings.scoring_mode,
        &burn,
    );
    Ok(json!({
        "strategy": settings.routing_strategy,
        "strategies": routing::STRATEGIES,
        "scoringMode": settings.scoring_mode,
        "scoringModes": routing::SCORING_MODES,
        "priorityOrder": settings.priority_order,
        "orderedIds": ordered,
        "blockedIds": blocked,
    }))
}

/// Gateway strategy: the three engine values macOS exposes on the Routing
/// screen. `routing_strategy` orders accounts inside the pool; this one tells
/// the engine how to pick among the ordered credentials.
pub const GATEWAY_STRATEGIES: [&str; 3] = ["weighted", "roundRobin", "fillFirst"];

#[tauri::command]
async fn set_gateway_strategy(
    state: State<'_, AppState>,
    strategy: String,
) -> Result<Value, String> {
    if !GATEWAY_STRATEGIES.contains(&strategy.as_str()) {
        return Err(format!("неизвестная стратегия шлюза: {}", strategy));
    }
    mutate_settings(&state, |s| s.gateway_strategy = strategy)?;
    resync(&state).await
}

#[tauri::command]
async fn set_routing_strategy(
    state: State<'_, AppState>,
    strategy: String,
) -> Result<Value, String> {
    if !routing::STRATEGIES.contains(&strategy.as_str()) {
        return Err(format!("неизвестная стратегия: {}", strategy));
    }
    mutate_settings(&state, |s| s.routing_strategy = strategy)?;
    resync(&state).await
}

/// Weight set of the `scored` strategy. Re-syncs like a strategy change: the
/// auth file order must follow the new pack immediately.
#[tauri::command]
async fn set_scoring_mode(state: State<'_, AppState>, mode: String) -> Result<Value, String> {
    if !routing::SCORING_MODES.contains(&mode.as_str()) {
        return Err(format!("неизвестный набор весов: {}", mode));
    }
    mutate_settings(&state, |s| s.scoring_mode = mode)?;
    resync(&state).await
}

#[tauri::command]
async fn set_routing_tuning(
    state: State<'_, AppState>,
    affinity: bool,
    affinity_ttl: u32,
    retry: u32,
    cooldown: u32,
) -> Result<Value, String> {
    mutate_settings(&state, |s| {
        s.session_affinity = affinity;
        s.session_affinity_ttl = affinity_ttl.clamp(30, 86_400);
        s.request_retry = retry.min(5);
        s.transient_cooldown = cooldown.min(600);
    })?;
    // The tuning lives in `config.yaml`, so the file is replaced even when the
    // health probe is about to fail: a stopped engine still needs the newest
    // document on disk before its next start. A failed publication is returned
    // to the UI instead of being logged and hidden behind a successful tuning.
    // The tuning is saved even when auth sync fails. Returning a bare error
    // here made the UI show a failed action while settings.json had changed.
    // Keep the warning on the partial result: the caller must see the saved
    // state and know that neither config nor accounts were applied.
    let config_warning = publish_config_warning(&state);
    tuning_result(resync(&state).await, config_warning)
}

#[tauri::command]
async fn move_priority(state: State<'_, AppState>, id: String, up: bool) -> Result<Value, String> {
    mutate_settings(&state, |s| {
        let mut order = s.priority_order.clone();
        if order.is_empty() {
            order = vault::accounts().iter().map(|a| a.id.clone()).collect();
        }
        let enabled: std::collections::HashSet<String> = vault::accounts()
            .iter()
            .filter(|account| account.pool_enabled())
            .map(|account| account.id.clone())
            .collect();
        move_enabled_priority(&mut order, &id, up, &enabled);
        s.priority_order = order;
    })?;
    mutate_settings(&state, |s| s.routing_strategy = "custom".to_string())?;
    resync(&state).await
}

fn move_enabled_priority(
    order: &mut [String],
    id: &str,
    up: bool,
    enabled: &std::collections::HashSet<String>,
) {
    if !enabled.contains(id) {
        return;
    }
    let Some(index) = order.iter().position(|value| value == id) else {
        return;
    };
    let target = if up {
        (0..index)
            .rev()
            .find(|&candidate| enabled.contains(&order[candidate]))
    } else {
        (index + 1..order.len()).find(|&candidate| enabled.contains(&order[candidate]))
    };
    if let Some(target) = target {
        order.swap(index, target);
    }
}

#[tauri::command]
async fn reset_priority(state: State<'_, AppState>) -> Result<Value, String> {
    mutate_settings(&state, |s| {
        s.priority_order = vault::accounts().iter().map(|a| a.id.clone()).collect();
    })?;
    resync(&state).await
}

#[tauri::command]
async fn set_account_role(
    state: State<'_, AppState>,
    id: String,
    preferred: bool,
    backup: bool,
) -> Result<Value, String> {
    vault::set_account_field(&id, move |item| {
        item["preferredFirst"] = json!(preferred);
        item["isBackup"] = json!(backup);
    })?;
    resync(&state).await
}

fn mutate_settings(
    state: &State<'_, AppState>,
    mutate: impl FnOnce(&mut settings::Settings),
) -> Result<(), String> {
    let mut guard = state
        .settings
        .lock()
        .map_err(|_| "settings lock".to_string())?;
    mutate(&mut guard);
    settings::save(&guard)
}

async fn resync(state: &State<'_, AppState>) -> Result<Value, String> {
    let settings = state.settings();
    if gateway::health(settings.port, &settings.api_key).await {
        // A broken or partial vault must fail the caller and leave auth files
        // alone; swallowing this error is how a prune used to go unnoticed.
        gateway::sync_accounts(&settings)?;
    }
    let accounts = vault::accounts();
    let burn = routing::burn_factors(&accounts);
    let (ordered, blocked) = routing::resolve_scored(
        &accounts,
        &settings.routing_strategy,
        &settings.priority_order,
        &settings.scoring_mode,
        &burn,
    );
    Ok(json!({
        "strategy": settings.routing_strategy,
        "scoringMode": settings.scoring_mode,
        "priorityOrder": settings.priority_order,
        "orderedIds": ordered,
        "blockedIds": blocked,
        "accounts": vault::list_views(),
    }))
}

// MARK: - Codex route + chips bridge

#[tauri::command]
async fn codex_route_status() -> Result<Value, String> {
    Ok(codex_route::status())
}

#[tauri::command]
async fn catalog_sync(state: State<'_, AppState>) -> Result<usize, String> {
    let settings = state.settings();
    let client = quota::local_client().map_err(|e| e.to_string())?;
    codex_route::sync_catalog(&client, settings.port, &settings.api_key).await
}

#[tauri::command]
async fn codex_route_apply(state: State<'_, AppState>) -> Result<Value, String> {
    let settings = state.settings();
    let custom = if let Ok(client) = quota::local_client() {
        codex_route::sync_catalog(&client, settings.port, &settings.api_key).await?
    } else {
        0
    };
    codex_route::apply(settings.port, &settings.api_key)?;
    Ok(json!({ "route": codex_route::status(), "catalogCustom": custom }))
}

#[tauri::command]
async fn codex_route_remove() -> Result<Value, String> {
    codex_route::remove()?;
    Ok(codex_route::status())
}

// MARK: - Codex desktop app

#[tauri::command]
async fn codex_app_status(state: State<'_, AppState>) -> Result<Value, String> {
    Ok(bridge::codex_app_status(&state.settings()))
}

#[tauri::command]
async fn codex_app_set_path(state: State<'_, AppState>, path: String) -> Result<Value, String> {
    let path = path.trim().to_string();
    if !bridge::valid_codex_exe(&path) {
        return Err("codex_path_invalid".to_string());
    }
    mutate_settings(&state, |settings| {
        settings.codex_exe_path = path.clone();
    })?;
    Ok(bridge::codex_app_status(&state.settings()))
}

#[tauri::command]
async fn codex_app_forget_path(state: State<'_, AppState>) -> Result<Value, String> {
    mutate_settings(&state, |settings| settings.codex_exe_path.clear())?;
    Ok(bridge::codex_app_status(&state.settings()))
}

/// One click from the API page: make sure the gateway is running, point Codex
/// at it, then reopen the desktop app with the chips debug port.
#[tauri::command]
async fn codex_app_open(state: State<'_, AppState>) -> Result<Value, String> {
    let settings = state.settings();
    if !gateway::health(settings.port, &settings.api_key).await {
        start_gateway(state.inner())
            .await
            .map_err(|_| "service_failed".to_string())?;
    }
    let settings = state.settings();
    if let Ok(client) = quota::local_client() {
        let _ = codex_route::sync_catalog(&client, settings.port, &settings.api_key).await;
    }
    codex_route::apply(settings.port, &settings.api_key)
        .map_err(|_| "codex_route_failed".to_string())?;
    let mut result = bridge::launch_codex_with_debug_port(&settings).await?;
    if let Some(object) = result.as_object_mut() {
        object.insert("route".to_string(), codex_route::status());
    }
    Ok(result)
}

// MARK: - Codex model pool (accounts × pool models)

/// Picker payload: the visible pool models with how many accounts select each
/// one. Read-only, so the UI can poll it without touching the vault.
fn pool_snapshot() -> Value {
    pool_snapshot_of(
        &codex_route::pool_models(),
        &vault::accounts(),
        &codex_route::visible_pool_slugs(),
    )
}

/// [`pool_snapshot`] against explicit inputs. The pool is read once, so the
/// per-model counts and the union cannot disagree. The union matches
/// `selected_pool_slugs` — same helper with the already-loaded pool.
fn pool_snapshot_of(
    models: &[codex_route::PoolModel],
    accounts: &[vault::Account],
    all: &HashSet<String>,
) -> Value {
    let mut selected_counts: HashMap<String, usize> = HashMap::new();
    for account in accounts {
        for slug in codex_route::effective_selected_models(account, all) {
            *selected_counts.entry(slug).or_insert(0) += 1;
        }
    }
    let account_count = accounts.len();
    let models: Vec<Value> = models
        .iter()
        .map(|model| {
            let mut entry = serde_json::to_value(model).unwrap_or_else(|_| json!({}));
            if let Some(object) = entry.as_object_mut() {
                object.insert(
                    "selectedCount".to_string(),
                    json!(selected_counts.get(&model.slug).copied().unwrap_or(0)),
                );
                object.insert("accountCount".to_string(), json!(account_count));
            }
            entry
        })
        .collect();
    json!({
        "models": models,
        "selectedCount": codex_route::selected_pool_slugs_in(accounts, all).len(),
        "accountCount": account_count,
    })
}

/// One account's new explicit selection after a pool-wide toggle, or `None`
/// when the toggle would leave it without any model. Sorted so repeated toggles
/// write the same vault payload.
fn pool_toggle_selection(
    current: &HashSet<String>,
    slug: &str,
    enabled: bool,
) -> Option<Vec<String>> {
    let mut next = current.clone();
    if enabled {
        next.insert(slug.to_string());
    } else {
        next.remove(slug);
    }
    if next.is_empty() {
        return None;
    }
    let mut list: Vec<String> = next.into_iter().collect();
    list.sort();
    Some(list)
}

/// New `selectedModels` for every account after a pool-wide toggle. All or
/// nothing: one account left empty rejects the whole change, naming the
/// accounts the UI must show in the error.
fn pool_toggle_plan(
    accounts: &[vault::Account],
    all: &HashSet<String>,
    slug: &str,
    enabled: bool,
) -> Result<HashMap<String, Vec<String>>, String> {
    let mut plan: HashMap<String, Vec<String>> = HashMap::new();
    let mut blocked: Vec<String> = Vec::new();
    for account in accounts {
        let current = codex_route::effective_selected_models(account, all);
        match pool_toggle_selection(&current, slug, enabled) {
            Some(selected) => {
                plan.insert(account.id.clone(), selected);
            }
            None => blocked.push(account.display_name()),
        }
    }
    if !blocked.is_empty() {
        return Err(format!(
            "нельзя изменить {}: {} останется без моделей",
            slug,
            blocked.join(", ")
        ));
    }
    Ok(plan)
}

/// Rewrites the gateway auth files when the engine is running. A stopped
/// engine picks the new selection up on its next start.
async fn sync_auth_accounts(settings: &settings::Settings) {
    if gateway::health(settings.port, &settings.api_key).await {
        let _ = gateway::sync_accounts(settings);
    }
}

/// Regenerates the Codex catalog and reports the failure instead of failing the
/// command: the selection is already saved and must not be rolled back.
async fn catalog_refresh_error(settings: &settings::Settings) -> Option<String> {
    let client = quota::local_client().ok()?;
    codex_route::sync_catalog(&client, settings.port, &settings.api_key)
        .await
        .err()
}

/// Visible pool models with selection counts for the models picker.
#[tauri::command]
fn codex_pool_models() -> Value {
    pool_snapshot()
}

/// Explicit refresh for the picker: fetch the official Codex client catalog,
/// merge it into the Codex cache, then return the refreshed pool.
#[tauri::command]
async fn codex_models_refresh() -> Result<Value, String> {
    codex_models::refresh_models().await?;
    Ok(pool_snapshot())
}

/// Saves one account's model allowlist, then re-syncs the engine and the
/// catalog. The selection is authoritative even when the catalog fails.
#[tauri::command]
async fn save_account_models(
    state: State<'_, AppState>,
    id: String,
    selected: Vec<String>,
) -> Result<Value, String> {
    vault::set_account_models(&id, selected)?;
    let settings = state.settings();
    sync_auth_accounts(&settings).await;
    let catalog_error = catalog_refresh_error(&settings).await;
    Ok(json!({
        "accounts": vault::list_views(),
        "pool": pool_snapshot(),
        "catalogError": catalog_error,
    }))
}

/// Enables or disables one pool model on every account at once.
#[tauri::command]
async fn set_pool_model(
    state: State<'_, AppState>,
    slug: String,
    enabled: bool,
) -> Result<Value, String> {
    let all = codex_route::visible_pool_slugs();
    if !all.contains(&slug) {
        return Err(format!("модель {} отсутствует в пуле", slug));
    }
    let accounts = vault::accounts();
    if accounts.is_empty() {
        return Ok(json!({
            "pool": pool_snapshot(),
            "accounts": vault::list_views(),
            "catalogError": Value::Null,
        }));
    }
    let plan = pool_toggle_plan(&accounts, &all, &slug, enabled)?;
    vault::set_all_account_selected_models(&plan)?;
    let settings = state.settings();
    sync_auth_accounts(&settings).await;
    let catalog_error = catalog_refresh_error(&settings).await;
    Ok(json!({
        "pool": pool_snapshot(),
        "accounts": vault::list_views(),
        "catalogError": catalog_error,
    }))
}

/// Applies the stored selection to the engine and the Codex catalog. Unlike
/// `save_account_models`, a catalog failure is a hard error here: the command
/// exists to make Codex match the vault.
#[tauri::command]
async fn apply_codex_models(state: State<'_, AppState>) -> Result<Value, String> {
    let settings = state.settings();
    sync_auth_accounts(&settings).await;
    let custom = if let Ok(client) = quota::local_client() {
        codex_route::sync_catalog(&client, settings.port, &settings.api_key).await?
    } else {
        0
    };
    Ok(json!({
        "pool": pool_snapshot(),
        "accounts": vault::list_views(),
        "custom": custom,
    }))
}

#[tauri::command]
async fn bridge_status(state: State<'_, AppState>) -> Result<Value, String> {
    let mut value = state
        .bridge
        .status
        .lock()
        .map(|v| v.clone())
        .unwrap_or_else(|_| json!({"attached": false}));
    // The card also shows whether the auto-continue fallback has fired, which
    // the chips report through the page binding rather than through the probe.
    let (actions, kind, at) = bridge::auto_retry_log(&state.bridge);
    if let Some(object) = value.as_object_mut() {
        object.insert("autoRetryActions".to_string(), json!(actions));
        object.insert("lastAutoRetryKind".to_string(), json!(kind));
        object.insert("lastAutoRetryAt".to_string(), json!(at));
    }
    Ok(value)
}

/// Restarts the Codex app with the CDP flags so the chips can attach.
#[tauri::command]
async fn bridge_launch_codex(state: State<'_, AppState>) -> Result<Value, String> {
    bridge::launch_codex_with_debug_port(&state.settings()).await
}

// MARK: - Scheduler

#[tauri::command]
async fn scheduler_list() -> Result<Value, String> {
    Ok(scheduler::view())
}

#[tauri::command]
async fn scheduler_summary() -> Result<Value, String> {
    Ok(scheduler::summary())
}

#[tauri::command]
async fn scheduler_tasks() -> Result<Value, String> {
    Ok(scheduler::tasks_view())
}

#[tauri::command]
async fn scheduler_history(page: Option<u32>, limit: Option<u32>) -> Result<Value, String> {
    Ok(scheduler::history_page(
        page.unwrap_or(1),
        limit.unwrap_or(50),
    ))
}

#[tauri::command]
async fn scheduler_result(id: String) -> Result<Value, String> {
    scheduler::result(&id)
}

#[tauri::command]
async fn scheduler_save(task: scheduler::TaskInput) -> Result<Value, String> {
    scheduler::upsert(task)
}

#[tauri::command]
async fn scheduler_delete(id: String) -> Result<Value, String> {
    scheduler::delete(&id)
}

#[tauri::command]
async fn scheduler_run_now(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    id: String,
) -> Result<Value, String> {
    let settings = state.settings();
    scheduler::run_now(&settings, &id, &app).await
}

/// Model ids served by the running gateway, grouped by id prefix. The picker
/// stores the exact id, so an unavailable gateway is a hard error the UI shows.
#[tauri::command]
async fn scheduler_cancel() -> Result<Value, String> {
    Ok(scheduler::cancel())
}

// MARK: - Backup

#[tauri::command]
async fn backup_export(password: String) -> Result<Value, String> {
    backup::export(&password)
}

#[tauri::command]
async fn backup_import(
    state: State<'_, AppState>,
    content: String,
    password: String,
) -> Result<Value, String> {
    let result = backup::import(&content, &password)?;
    // The restored settings.json may use another port/key. The running app
    // must not keep the pre-restore snapshot in memory.
    let restored = settings::load();
    if let Ok(mut guard) = state.settings.lock() {
        *guard = restored;
    }
    Ok(result)
}

#[tauri::command]
async fn backup_last() -> Result<Value, String> {
    Ok(serde_json::json!({ "createdAt": backup::last_backup_at() }))
}

#[tauri::command]
async fn scheduler_queue() -> Result<Value, String> {
    Ok(scheduler::queue_snapshot())
}

#[tauri::command]
async fn scheduler_models(state: State<'_, AppState>) -> Result<Value, String> {
    let settings = state.settings();
    scheduler::models(settings.port, &settings.api_key).await
}

// MARK: - Instances

#[tauri::command]
async fn instances_list() -> Result<Vec<Value>, String> {
    Ok(instances::list())
}

#[tauri::command]
async fn instance_create(name: String) -> Result<Vec<Value>, String> {
    instances::create(&name)?;
    Ok(instances::list())
}

#[tauri::command]
async fn instance_delete(id: String) -> Result<Vec<Value>, String> {
    instances::delete(&id)
}

#[tauri::command]
async fn instance_bind(id: String, account_id: Option<String>) -> Result<Vec<Value>, String> {
    instances::bind(&id, account_id)
}

#[tauri::command]
async fn instance_launch(id: String) -> Result<String, String> {
    instances::launch(&id)
}

// MARK: - Autostart (HKCU Run key, no admin rights needed)

#[tauri::command]
async fn autostart_get() -> Result<bool, String> {
    #[cfg(windows)]
    {
        let mut command = std::process::Command::new("reg");
        command.args([
            "query",
            "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run",
            "/v",
            "MelonTools",
        ]);
        hidden_command(&mut command);
        Ok(command
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false))
    }
    #[cfg(not(windows))]
    Ok(false)
}

#[tauri::command]
async fn autostart_set(enabled: bool) -> Result<bool, String> {
    #[cfg(windows)]
    {
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        let mut command = std::process::Command::new("reg");
        if enabled {
            let value = format!("\"{}\"", exe.to_string_lossy());
            command.args([
                "add",
                "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run",
                "/v",
                "MelonTools",
                "/t",
                "REG_SZ",
                "/d",
                &value,
                "/f",
            ]);
        } else {
            command.args([
                "delete",
                "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run",
                "/v",
                "MelonTools",
                "/f",
            ]);
        }
        hidden_command(&mut command);
        let output = command.output().map_err(|e| e.to_string())?;
        Ok(output.status.success())
    }
    #[cfg(not(windows))]
    {
        let _ = enabled;
        Ok(false)
    }
}

// MARK: - Updater (GitHub releases)

/// Latest release lookup. `force=false` throttles to once per hour.
#[tauri::command]
async fn update_check(state: State<'_, AppState>, force: bool) -> Result<Value, String> {
    let settings = state.settings();
    let result =
        updater::check(force, env!("CARGO_PKG_VERSION"), settings.last_update_check).await?;
    if result.get("skipped").and_then(|v| v.as_bool()) != Some(true) {
        let now = chrono::Utc::now().timestamp();
        mutate_settings(&state, |s| s.last_update_check = Some(now))?;
        // The latest check replaces the apply target: a release that is no
        // longer newer/verifiable must not leave an older cache behind.
        let cached = updater::cached_from_check(&result);
        if let Ok(mut guard) = state.update.lock() {
            *guard = cached;
        }
    }
    Ok(result)
}

/// Downloads and verifies the new executable, then hands the swap to a
/// detached script and exits so the file is not locked.
///
/// The `url`/`digest` arguments are kept for UI compatibility but ignored: the
/// download target comes exclusively from the last validated `update_check`
/// cached in app state.
#[tauri::command]
async fn update_apply(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    url: String,
    digest: Option<String>,
) -> Result<Value, String> {
    let _ = (url, digest);
    let info = state
        .update
        .lock()
        .ok()
        .and_then(|guard| guard.clone())
        .ok_or_else(|| {
            "нет проверенных данных об обновлении — проверьте обновления ещё раз".to_string()
        })?;
    updater::validate_cached(&info)?;
    let current = std::env::current_exe().map_err(|e| e.to_string())?;
    let new_exe = updater::fetch_update(Some(&app), &info.url, Some(&info.digest)).await?;
    // Stop both engines before the exe is replaced: a running gateway or
    // llama-server would keep the old binary locked and outlive the app.
    let _ = gateway::stop(&state.gw);
    state.local_runtime.stop().await;
    updater::spawn_swapper(&new_exe, &current, std::process::id())?;
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(400)).await;
        handle.exit(0);
    });
    Ok(json!({ "ok": true }))
}

// MARK: - Providers

#[tauri::command]
async fn openrouter_refresh(state: State<'_, AppState>) -> Result<Value, String> {
    let settings = state.settings();
    providers::openrouter(&settings.openrouter_key).await
}

#[tauri::command]
async fn vercel_refresh(state: State<'_, AppState>) -> Result<Value, String> {
    let settings = state.settings();
    let mut value = providers::vercel(&settings.vercel_key).await?;
    value["updatedAt"] = json!(chrono::Utc::now().to_rfc3339());
    Ok(value)
}

/// Validates a key, fetches the filtered model list and returns it together
/// with its count. The UI saves the list through `settings_set`; the backend
/// emits it explicitly into the gateway config.
#[tauri::command]
async fn provider_models_load(
    state: State<'_, AppState>,
    provider: String,
) -> Result<Value, String> {
    let settings = state.settings();
    let models = match provider.as_str() {
        "opencode" => providers::opencode_models(&settings.opencode_key).await?,
        "commandcode" => providers::commandcode_models(&settings.commandcode_key).await?,
        "deepinfra" => providers::deepinfra_models(&settings.deepinfra_key).await?,
        "nvidia" => providers::nvidia_models(&settings.nvidia_key).await?,
        "vercel" => providers::vercel_models(&settings.vercel_key).await?,
        "zai" => providers::zai_models(&settings.zai_key).await?,
        "openrouter" => providers::openrouter_models(&settings.openrouter_key).await?,
        other => return Err(format!("неизвестный провайдер: {other}")),
    };
    Ok(json!({ "models": models, "count": models.len() }))
}

/// Model list for the custom provider sheet. The protocol decides the URL and
/// the auth header; nothing is persisted until the sheet is saved.
#[tauri::command]
async fn custom_provider_models(
    protocol: String,
    base_url: String,
    api_key: String,
) -> Result<Value, String> {
    let models = providers::custom_provider_models(&protocol, &base_url, &api_key).await?;
    Ok(json!({ "models": models, "count": models.len() }))
}

// MARK: - Claude provider (engine management API)

fn management(state: &State<'_, AppState>) -> Result<claude::Management, String> {
    let settings = state.settings();
    claude::Management::new(&settings)
}

/// Starts the engine-managed OAuth login: returns the authorization URL (the
/// UI opens it through `open_url`) and the state token used for polling.
#[tauri::command]
async fn claude_login_start(state: State<'_, AppState>) -> Result<Value, String> {
    management(&state)?.login_start().await
}

#[tauri::command]
async fn claude_login_status(
    state: State<'_, AppState>,
    state_token: String,
) -> Result<Value, String> {
    management(&state)?.login_status(&state_token).await
}

#[tauri::command]
async fn claude_login_cancel(
    state: State<'_, AppState>,
    state_token: String,
) -> Result<Value, String> {
    management(&state)?.login_cancel(&state_token).await
}

#[tauri::command]
async fn claude_credentials(state: State<'_, AppState>) -> Result<Value, String> {
    management(&state)?.credentials().await
}

/// Claude model ids served by the running gateway (`/v1/models`), with
/// Antigravity-owned ids removed.
#[tauri::command]
async fn claude_models(state: State<'_, AppState>) -> Result<Value, String> {
    let settings = state.settings();
    antigravity::claude_models_without_antigravity(settings.port, &settings.api_key).await
}

/// Account status + quota windows for the Claude card.
#[tauri::command]
async fn claude_usage(state: State<'_, AppState>) -> Result<Value, String> {
    let settings = state.settings();
    providers::claude(&settings).await
}

/// Disconnects every Claude account: removes ALL engine-written
/// `claude-*.json` auth files (the engine hot-reloads the auth dir) and
/// reports what is left. There is no per-account selection here.
#[tauri::command]
async fn claude_disconnect() -> Result<Value, String> {
    let mut removed = 0usize;
    for file in claude::auth_files() {
        if std::fs::remove_file(&file.path).is_ok() {
            removed += 1;
        }
    }
    Ok(json!({ "removed": removed, "remaining": claude::auth_files().len() }))
}

// MARK: - Antigravity provider (engine management API)

fn antigravity_management(state: &State<'_, AppState>) -> Result<antigravity::Management, String> {
    let settings = state.settings();
    antigravity::Management::new(&settings)
}

/// Starts the engine-managed Google OAuth login: returns the authorization URL
/// (the UI opens it through `open_url`) and the state token used for polling.
#[tauri::command]
async fn antigravity_login_start(state: State<'_, AppState>) -> Result<Value, String> {
    antigravity_management(&state)?.login_start().await
}

#[tauri::command]
async fn antigravity_login_status(
    state: State<'_, AppState>,
    state_token: String,
) -> Result<Value, String> {
    antigravity_management(&state)?
        .login_status(&state_token)
        .await
}

#[tauri::command]
async fn antigravity_login_cancel(
    state: State<'_, AppState>,
    state_token: String,
) -> Result<Value, String> {
    antigravity_management(&state)?
        .login_cancel(&state_token)
        .await
}

/// Antigravity credential entries written by the engine.
#[tauri::command]
async fn antigravity_credentials(state: State<'_, AppState>) -> Result<Value, String> {
    antigravity_management(&state)?.credentials().await
}

/// Antigravity model ids served by the running gateway (`/v1/models`).
#[tauri::command]
async fn antigravity_models(state: State<'_, AppState>) -> Result<Value, String> {
    let settings = state.settings();
    antigravity::models(settings.port, &settings.api_key).await
}

/// Account identity + model count for the Antigravity card. No quota values:
/// the engine exposes no Antigravity quota endpoint.
#[tauri::command]
async fn antigravity_metrics(state: State<'_, AppState>) -> Result<Value, String> {
    let settings = state.settings();
    providers::antigravity(&settings).await
}

/// Disconnects every Antigravity account: removes only the engine-written
/// `antigravity*.json` auth files and reports what is left.
// The argument list mirrors the IPC payload the account sheet sends, so the
// signature is the contract rather than a refactoring accident.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn antigravity_account_action(
    state: State<'_, AppState>,
    action: String,
    name: String,
    auth_index: Option<String>,
    model: Option<String>,
    models: Option<Vec<String>>,
    value: Option<i64>,
    proxy: Option<String>,
) -> Result<Value, String> {
    match action.as_str() {
        "remove" => {
            // Copy the engine file into the bin before it disappears: the bin
            // is the only place the account can come back from.
            if let Some(file) = antigravity::auth_files()
                .into_iter()
                .find(|file| file.name == name)
            {
                if let Ok(contents) = std::fs::read_to_string(&file.path) {
                    let _ = trash::add_antigravity(
                        &file.name,
                        &contents,
                        file.email.as_deref(),
                        file.project_id.as_deref(),
                    );
                }
            }
            Ok(json!({ "ok": antigravity::remove_auth_file(&name) }))
        }
        "pause" | "resume" => {
            let manager = antigravity_management(&state)?;
            let disabled = action == "pause";
            Ok(json!({
                "ok": manager.set_disabled(&name, auth_index.as_deref(), disabled).await
            }))
        }
        "priority" => {
            let manager = antigravity_management(&state)?;
            Ok(json!({
                "ok": manager.set_priority(&name, value.unwrap_or(0)).await
            }))
        }
        "proxy" => {
            let manager = antigravity_management(&state)?;
            Ok(json!({
                "ok": manager.set_proxy(&name, proxy.as_deref().unwrap_or("")).await
            }))
        }
        "refresh" => {
            let manager = antigravity_management(&state)?;
            Ok(manager.refresh(Some(&name)).await)
        }
        "warmup" => {
            let settings = state.settings();
            let ok = antigravity::warmup_account(&settings, &name, model.as_deref()).await;
            Ok(json!({ "ok": ok }))
        }
        "probe" => {
            let settings = state.settings();
            let targets = antigravity::probe_targets(models, model);
            Ok(json!({
                "ok": antigravity::probe_account(
                    &settings,
                    &name,
                    auth_index.as_deref().unwrap_or_default(),
                    &targets,
                )
                .await
            }))
        }
        other => Err(format!("unknown antigravity action: {other}")),
    }
}

#[tauri::command]
async fn antigravity_disconnect() -> Result<Value, String> {
    let (removed, remaining) = antigravity::disconnect_in(&paths::auths_dir());
    Ok(json!({ "removed": removed, "remaining": remaining }))
}

#[tauri::command]
async fn antigravity_warmup_all(
    state: State<'_, AppState>,
    model: Option<String>,
) -> Result<Value, String> {
    let settings = state.settings();
    let results = antigravity::warmup_all(&settings, model.as_deref()).await;
    Ok(json!({
        "results": results.into_iter().map(|(name, ok)| json!({ "name": name, "ok": ok })).collect::<Vec<_>>()
    }))
}

/// Launcher argv for an http(s) URL. The browser is opened through
/// `rundll32 url.dll,FileProtocolHandler`: unlike `cmd /C start`, no shell
/// re-parses the URL, so quotes, `&` or `^` cannot inject another command.
fn launcher_argv(url: &str) -> Result<[String; 2], String> {
    if !(url.starts_with("https://") || url.starts_with("http://")) {
        return Err("разрешены только http(s)-ссылки".to_string());
    }
    Ok(["url.dll,FileProtocolHandler".to_string(), url.to_string()])
}

/// Opens an http(s) URL in the default browser (device login page).
#[tauri::command]
async fn open_url(url: String) -> Result<(), String> {
    #[cfg(windows)]
    {
        let argv = launcher_argv(&url)?;
        let mut command = std::process::Command::new("rundll32.exe");
        command.args(argv);
        hidden_command(&mut command);
        command.spawn().map_err(|e| e.to_string())?;
        Ok(())
    }
    #[cfg(not(windows))]
    {
        launcher_argv(&url)?;
        Err("открытие ссылок поддерживается на Windows".to_string())
    }
}

// MARK: - Entry point

/// Restarts the engine when it dies while we believe it should run.
async fn watchdog_check(state: &AppState, app: &tauri::AppHandle) {
    let shutting_down = state.shutting_down.load(Ordering::SeqCst);
    let (supervised, user_stopped, misses, restarts) = match state.watchdog.lock() {
        Ok(guard) => (
            guard.supervised,
            guard.user_stopped,
            guard.misses,
            guard.restarts,
        ),
        Err(_) => return,
    };
    if shutting_down || !supervised || user_stopped {
        return;
    }
    if restarts >= WATCHDOG_MAX_RESTARTS {
        // A silent early return hid the disabled watchdog from the UI and the
        // support bundle. Record the reason once; `gateway_status` serialises
        // the whole struct, so the renderer sees it without a new command
        // (§2.2, W7).
        if let Ok(mut guard) = state.watchdog.lock() {
            if guard.disabled_reason.is_none() {
                guard.disabled_reason = Some(format!("off after {restarts} restarts"));
                eprintln!(
                    "[watchdog] disabled after {restarts} restarts; start the API manually to reset the budget"
                );
            }
        }
        return;
    }
    let settings = state.settings();
    if gateway::health(settings.port, &settings.api_key).await {
        if let Ok(mut guard) = state.watchdog.lock() {
            guard.misses = 0;
            guard.health_ok = true;
            // Ten uninterrupted healthy minutes earn the restart budget back;
            // without this a transient outage disabled the watchdog for the
            // rest of the session (§2.2, W7).
            if guard.restarts > 0 {
                guard.healthy_streak = guard.healthy_streak.saturating_add(1);
                if guard.healthy_streak >= WATCHDOG_RESET_AFTER_TICKS {
                    guard.restarts = 0;
                    guard.healthy_streak = 0;
                    guard.disabled_reason = None;
                }
            } else {
                guard.healthy_streak = 0;
            }
        }
        // A long-running engine keeps `gateway.log` open, so the file can only
        // be rotated by a restart. Rotate once per session, and only while the
        // pool is idle so an active stream is never cut.
        let needs_rotation = gateway::log_size() > 32 * 1024 * 1024
            && gateway::requests_last_minute() == 0
            && state
                .watchdog
                .lock()
                .map(|guard| !guard.log_rotated)
                .unwrap_or(false);
        if needs_rotation {
            let _ = gateway::stop(&state.gw);
            let outcome = gateway::start(&state.gw, || state.settings()).await;
            // The exit path stops the gateway; a start that overlapped it must
            // not leave a fresh engine behind (§2.2, W8).
            if state.shutting_down.load(Ordering::SeqCst) {
                let _ = gateway::stop(&state.gw);
                return;
            }
            if let Ok(mut guard) = state.watchdog.lock() {
                guard.log_rotated = outcome.is_ok();
            }
            return;
        }
        // Keep the catalog overlay on the engine's refresh cadence. It is
        // written outside the watchdog path so a slow fetch cannot delay the
        // next health probe; a new file also rewrites the config in case the
        // overlay appeared after the gateway started.
        if crate::catalog::needs_refresh() && !crate::catalog::is_refreshing() {
            let handle = app.clone();
            tauri::async_runtime::spawn(async move {
                if crate::catalog::refresh_in_background().await {
                    // Coalesced with the other config writers; the callback
                    // loads the settings when it fires, not now, so a save that
                    // lands during the debounce is not overwritten by this
                    // older snapshot.
                    crate::gateway::schedule_write_config(move || {
                        handle.state::<AppState>().settings()
                    });
                }
            });
        }
        return;
    }
    if let Ok(mut guard) = state.watchdog.lock() {
        guard.health_ok = false;
        guard.healthy_streak = 0;
    }
    let missed = misses + 1;
    if let Ok(mut guard) = state.watchdog.lock() {
        guard.misses = missed;
    }
    if missed < 2 {
        return;
    }
    // Every attempt counts toward the bound (a persistently failing start
    // must not retry forever), and the miss counter resets so a failed
    // attempt is followed by a fresh two-miss wait instead of a hot loop.
    //
    // The health probe awaited above takes up to 15 seconds; a stop that
    // landed meanwhile sets `user_stopped`, and starting here would override
    // the user's decision, so the flag is re-read right before the start.
    if state
        .watchdog
        .lock()
        .map(|guard| guard.user_stopped || guard.restarts >= WATCHDOG_MAX_RESTARTS)
        .unwrap_or(true)
        || state.shutting_down.load(Ordering::SeqCst)
    {
        return;
    }
    let outcome = gateway::start(&state.gw, || state.settings()).await;
    // The exit path may have stopped the gateway while this start was already
    // in flight; it would have found nothing to stop, and the engine spawned
    // here would outlive the quit. Stop it again - `gateway::stop` is
    // idempotent (§2.2, W9) - and skip the restart bookkeeping (§2.2, W8).
    if state.shutting_down.load(Ordering::SeqCst) {
        let _ = gateway::stop(&state.gw);
        return;
    }
    if let Ok(mut guard) = state.watchdog.lock() {
        guard.misses = 0;
        guard.restarts += 1;
        if outcome.is_ok() {
            guard.health_ok = true;
            guard.last_restart = Some(chrono::Utc::now().to_rfc3339());
        }
    }
}

/// Single-instance ownership lives in `tauri-plugin-single-instance`: on
/// Windows it uses a named mutex, so a crash releases it automatically and a
/// stale `app.lock` file can never block the next launch. The plugin also
/// calls the callback below in the first instance, which is what raises the
/// window out of the tray instead of silently exiting.
fn show_main_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum ApiToggle {
    Start,
    Stop,
}

/// Pause a running gateway; start it again when it is stopped or the user
/// explicitly stopped it earlier.
fn api_toggle_action(running: bool, user_stopped: bool) -> ApiToggle {
    if user_stopped || !running {
        ApiToggle::Start
    } else {
        ApiToggle::Stop
    }
}

/// Frontend payload for the tray items that the webview owns. Show, API toggle
/// and Quit are handled entirely in Rust.
fn tray_event_payload(menu_id: &str) -> Option<Value> {
    match menu_id {
        "scheduler" => Some(json!({"action": "navigate", "section": "scheduler"})),
        "run-next" => Some(json!({"action": "run-next"})),
        _ => None,
    }
}

fn handle_tray_menu(app: &tauri::AppHandle, menu_id: &str) {
    match menu_id {
        "show" => show_main_window(app),
        "scheduler" | "run-next" => {
            show_main_window(app);
            if let Some(payload) = tray_event_payload(menu_id) {
                let _ = app.emit("tray-action", payload);
            }
        }
        "api-toggle" => {
            let handle = app.clone();
            tauri::async_runtime::spawn(async move {
                let state = handle.state::<AppState>();
                let settings = state.settings();
                let running = gateway::health(settings.port, &settings.api_key).await;
                let user_stopped = state
                    .watchdog
                    .lock()
                    .map(|guard| guard.user_stopped)
                    .unwrap_or(false);
                match api_toggle_action(running, user_stopped) {
                    ApiToggle::Start => {
                        let _ = start_gateway(state.inner()).await;
                    }
                    ApiToggle::Stop => {
                        let _ = stop_gateway(state.inner()).await;
                    }
                }
                let running = gateway::health(settings.port, &settings.api_key).await;
                let _ = handle.emit(
                    "tray-action",
                    json!({"action": "refresh", "running": running}),
                );
            });
        }
        "quit" => {
            // Dropping a std::process::Child does not stop it. Stop the
            // engine before exiting so no unauthenticated gateway survives
            // the app in the background.
            let state = app.state::<AppState>();
            // Flag first: a watchdog or supervisor tick that already passed its
            // own check must see the exit before it can start an engine.
            state.begin_shutdown();
            let _ = gateway::stop(&state.gw);
            let _ = stop_runtime_bounded(state.inner());
            app.exit(0);
        }
        _ => {}
    }
}

fn tray_labels(lang: &str) -> [&'static str; 5] {
    if lang == "en" {
        [
            "Show",
            "Scheduler",
            "Run next task",
            "Pause / Resume API",
            "Quit",
        ]
    } else {
        [
            "Показать",
            "Планировщик",
            "Выполнить следующую задачу",
            "Пауза / Возобновить API",
            "Выход",
        ]
    }
}

fn build_tray_menu(
    app: &tauri::AppHandle,
    lang: &str,
) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    let [show, scheduler, run_next, api, quit] = tray_labels(lang);
    let show_item = tauri::menu::MenuItem::with_id(app, "show", show, true, None::<&str>)?;
    let scheduler_item =
        tauri::menu::MenuItem::with_id(app, "scheduler", scheduler, true, None::<&str>)?;
    let run_item = tauri::menu::MenuItem::with_id(app, "run-next", run_next, true, None::<&str>)?;
    let api_item = tauri::menu::MenuItem::with_id(app, "api-toggle", api, true, None::<&str>)?;
    let quit_item = tauri::menu::MenuItem::with_id(app, "quit", quit, true, None::<&str>)?;
    tauri::menu::Menu::with_items(
        app,
        &[
            &show_item,
            &scheduler_item,
            &run_item,
            &api_item,
            &quit_item,
        ],
    )
}

/// Rebuild the tray menu after a language switch. Menu labels are native
/// objects created once at startup; without this an English UI kept the
/// Russian tray.
fn refresh_tray_menu(app: &tauri::AppHandle, lang: &str) -> tauri::Result<()> {
    let Some(tray) = app.tray_by_id("main-tray") else {
        return Ok(());
    };
    tray.set_menu(Some(build_tray_menu(app, lang)?))
}

// MARK: - Status island

/// Resting size of the island. The card keeps the same height in both states
/// and only widens when it opens.
const ISLAND_WIDTH: f64 = 185.0;
const ISLAND_COMPACT_HEIGHT: f64 = 30.0;
const ISLAND_PANEL_WIDTH: f64 = 420.0;
const ISLAND_PANEL_HEIGHT: f64 = 242.0;

/// Centres one island window on the primary monitor, flush with the top of its
/// work area, and applies the requested logical size.
fn place_window(app: &tauri::AppHandle, label: &str, width: f64, height: f64) -> tauri::Result<()> {
    let Some(window) = app.get_webview_window(label) else {
        return Ok(());
    };
    window.set_size(tauri::LogicalSize::new(width, height))?;
    let monitor = app
        .primary_monitor()?
        .or_else(|| window.current_monitor().ok().flatten());
    let Some(monitor) = monitor else {
        return Ok(());
    };
    let scale = monitor.scale_factor();
    let area = monitor.work_area();
    let pixel_width = (width * scale).round() as i32;
    let max_x = area.position.x + area.size.width as i32 - pixel_width;
    let x = (area.position.x + (area.size.width as i32 - pixel_width) / 2)
        .clamp(area.position.x, max_x.max(area.position.x));
    window.set_position(tauri::PhysicalPosition::new(x, area.position.y))?;
    Ok(())
}

fn place_island(app: &tauri::AppHandle, width: f64, height: f64) -> tauri::Result<()> {
    place_window(app, "island", width, height)
}

fn build_island_window(app: &tauri::AppHandle) -> Option<tauri::WebviewWindow> {
    let window = tauri::WebviewWindowBuilder::new(
        app,
        "island",
        tauri::WebviewUrl::App("island.html".into()),
    )
    .title("Melon HUD")
    .inner_size(ISLAND_WIDTH, ISLAND_COMPACT_HEIGHT)
    .decorations(false)
    .transparent(true)
    .shadow(false)
    .always_on_top(true)
    .skip_taskbar(true)
    .focused(false)
    .resizable(false)
    .visible(false)
    .build();
    let window = match window {
        Ok(window) => window,
        Err(error) => {
            eprintln!("island window: {error}");
            return None;
        }
    };
    // A click on the island must not pull focus out of the app the user is
    // working in; WS_EX_NOACTIVATE still lets the webview receive the click.
    let _ = window.set_focusable(false);
    let _ = place_island(app, ISLAND_WIDTH, ISLAND_COMPACT_HEIGHT);
    Some(window)
}

/// The expanded card is a second, already-sized window. Showing it never
/// depends on WebView2 resizing its surface.
fn build_island_panel(app: &tauri::AppHandle) -> Option<tauri::WebviewWindow> {
    let window = tauri::WebviewWindowBuilder::new(
        app,
        "island-panel",
        tauri::WebviewUrl::App("island.html".into()),
    )
    .title("Melon HUD Panel")
    .inner_size(ISLAND_PANEL_WIDTH, ISLAND_PANEL_HEIGHT)
    .initialization_script("window.__melonMode = 'expanded';")
    .decorations(false)
    .transparent(true)
    .shadow(false)
    .always_on_top(true)
    .skip_taskbar(true)
    .focused(false)
    .resizable(false)
    .visible(false)
    .build();
    let window = match window {
        Ok(window) => window,
        Err(error) => {
            eprintln!("island panel window: {error}");
            return None;
        }
    };
    let _ = window.set_focusable(false);
    let _ = place_window(app, "island-panel", ISLAND_PANEL_WIDTH, ISLAND_PANEL_HEIGHT);
    Some(window)
}

fn emit_island_visibility(app: &tauri::AppHandle, visible: bool) {
    for label in ["island", "island-panel"] {
        if let Some(window) = app.get_webview_window(label) {
            let _ = window.emit("island-visibility", visible);
        }
    }
}

fn set_island_visible(app: &tauri::AppHandle, visible: bool) {
    if visible {
        if app.get_webview_window("island-panel").is_none() {
            let _ = build_island_panel(app);
        }
        let panel_open = app
            .get_webview_window("island-panel")
            .and_then(|panel| panel.is_visible().ok())
            .unwrap_or(false);
        if !panel_open {
            if let Some(compact) = app
                .get_webview_window("island")
                .or_else(|| build_island_window(app))
            {
                let _ = compact.show();
            }
            if let Some(panel) = app.get_webview_window("island-panel") {
                let _ = panel.hide();
            }
        }
    } else {
        for label in ["island", "island-panel"] {
            if let Some(window) = app.get_webview_window(label) {
                let _ = window.hide();
            }
        }
    }
    emit_island_visibility(app, visible);
}

/// Every upstream the gateway can use, matching the dashboard's count.
fn island_provider_count(settings: &settings::Settings, codex_accounts: usize) -> usize {
    let mut count = 0;
    if settings.openrouter_enabled && !settings.openrouter_key.is_empty() {
        count += 1;
    }
    if settings.opencode_enabled && !settings.opencode_key.is_empty() {
        count += 1;
    }
    if settings.commandcode_enabled && !settings.commandcode_key.is_empty() {
        count += 1;
    }
    if settings.deepinfra_enabled && !settings.deepinfra_key.is_empty() {
        count += 1;
    }
    if settings.nvidia_enabled && !settings.nvidia_key.is_empty() {
        count += 1;
    }
    if settings.vercel_enabled && !settings.vercel_key.is_empty() {
        count += 1;
    }
    if settings.zai_enabled && !settings.zai_key.is_empty() {
        count += 1;
    }
    if settings.claude_enabled {
        count += 1;
    }
    if codex_accounts > 0 {
        count += 1;
    }
    count
}

/// Everything the island renders, in one round trip.
///
/// The renderer polls this every few seconds. A short cache keeps the disk and
/// the health probe out of that loop; the payload contains only counts, never
/// tokens.
#[tauri::command]
async fn island_snapshot(state: State<'_, AppState>) -> Result<Value, String> {
    if let Ok(guard) = state.island.lock() {
        if let Some((at, value)) = guard.as_ref() {
            if at.elapsed() < Duration::from_secs(4) {
                return Ok(value.clone());
            }
        }
    }
    let value = build_island_snapshot(state.inner()).await;
    if let Ok(mut guard) = state.island.lock() {
        *guard = Some((Instant::now(), value.clone()));
    }
    Ok(value)
}

fn island_codex_summary(accounts: Vec<Value>) -> Value {
    let accounts: Vec<Value> = accounts
        .into_iter()
        .filter(|account| account.get("poolEnabled").and_then(Value::as_bool) != Some(false))
        .collect();
    let hourly: Vec<f64> = accounts
        .iter()
        .filter_map(|account| account.get("hourlyRemaining").and_then(Value::as_f64))
        .collect();
    let weekly: Vec<f64> = accounts
        .iter()
        .filter_map(|account| account.get("weeklyRemaining").and_then(Value::as_f64))
        .collect();
    json!({
        "accounts": accounts.len(),
        "hourly": if hourly.is_empty() { Value::Null } else { Value::from(hourly.iter().sum::<f64>()) },
        "weekly": if weekly.is_empty() { Value::Null } else { Value::from(weekly.iter().sum::<f64>()) },
        "max": (accounts.len() as f64) * 100.0,
    })
}

async fn build_island_snapshot(state: &AppState) -> Value {
    let settings = state.settings();
    let running = gateway::health(settings.port, &settings.api_key).await;
    let codex = island_codex_summary(vault::list_views());
    let count = codex["accounts"].as_u64().unwrap_or(0) as usize;
    let summary = scheduler::summary();
    json!({
        "lang": settings.lang,
        "islandAutoCollapseSeconds": settings.island_auto_collapse_seconds,
        "gateway": { "running": running, "port": settings.port },
        "codex": codex,
        "antigravity": { "accounts": antigravity::auth_files().len() },
        "scheduler": {
            "due": summary.get("dueCount").cloned().unwrap_or(json!(0)),
            "nextRunAt": summary.get("nextRunAt").cloned().unwrap_or(Value::Null),
            "running": summary.get("running").cloned().unwrap_or(Value::Null),
        },
        "providers": island_provider_count(&settings, count),
    })
}

#[tauri::command]
fn island_resize(app: tauri::AppHandle, width: f64, height: f64) -> Result<(), String> {
    let width = width.clamp(120.0, 720.0);
    let height = height.clamp(24.0, 480.0);
    place_island(&app, width, height).map_err(|error| error.to_string())
}

fn island_watch_token(app: &tauri::AppHandle) -> u64 {
    app.state::<AppState>()
        .island_watch
        .fetch_add(1, Ordering::SeqCst)
        + 1
}

fn collapse_island(app: &tauri::AppHandle) -> Result<(), String> {
    island_watch_token(app);
    if !app.state::<AppState>().settings().island_visible {
        return Ok(());
    }
    let compact = app
        .get_webview_window("island")
        .or_else(|| build_island_window(app))
        .ok_or_else(|| "island window unavailable".to_string())?;
    place_island(app, ISLAND_WIDTH, ISLAND_COMPACT_HEIGHT).map_err(|error| error.to_string())?;
    compact.show().map_err(|error| error.to_string())?;
    if let Some(panel) = app.get_webview_window("island-panel") {
        let _ = panel.hide();
    }
    Ok(())
}

/// Poll the real cursor rather than trusting WebView mouseleave. The panel is
/// a separate no-activate window, so a missed DOM leave event would otherwise
/// leave it open forever.
fn watch_island_pointer(app: tauri::AppHandle, token: u64) {
    tauri::async_runtime::spawn(async move {
        let mut outside_since: Option<Instant> = None;
        loop {
            tokio::time::sleep(Duration::from_millis(250)).await;
            let state = app.state::<AppState>();
            if state.island_watch.load(Ordering::SeqCst) != token {
                break;
            }
            let settings = state.settings();
            if !settings.island_visible {
                break;
            }
            let Some(panel) = app.get_webview_window("island-panel") else {
                break;
            };
            if !panel.is_visible().unwrap_or(false) {
                break;
            }
            let (Ok(position), Ok(size), Ok(cursor)) = (
                panel.outer_position(),
                panel.inner_size(),
                app.cursor_position(),
            ) else {
                break;
            };
            let inside = cursor.x >= position.x as f64
                && cursor.x < (position.x + size.width as i32) as f64
                && cursor.y >= position.y as f64
                && cursor.y < (position.y + size.height as i32) as f64;
            if inside {
                outside_since = None;
                continue;
            }
            let since = *outside_since.get_or_insert_with(Instant::now);
            let limit = settings.island_auto_collapse_seconds;
            if limit == 0 || since.elapsed() >= Duration::from_secs(limit as u64) {
                let _ = collapse_island(&app);
                break;
            }
        }
    });
}

#[tauri::command]
fn island_expand(app: tauri::AppHandle) -> Result<(), String> {
    if !app.state::<AppState>().settings().island_visible {
        return Ok(());
    }
    let compact = app
        .get_webview_window("island")
        .or_else(|| build_island_window(&app))
        .ok_or_else(|| "island window unavailable".to_string())?;
    let panel = app
        .get_webview_window("island-panel")
        .or_else(|| build_island_panel(&app))
        .ok_or_else(|| "island panel unavailable".to_string())?;
    place_window(
        &app,
        "island-panel",
        ISLAND_PANEL_WIDTH,
        ISLAND_PANEL_HEIGHT,
    )
    .map_err(|error| error.to_string())?;
    let _ = panel.set_focusable(false);
    panel.show().map_err(|error| error.to_string())?;
    let _ = compact.hide();
    let token = island_watch_token(&app);
    watch_island_pointer(app.clone(), token);
    Ok(())
}

#[tauri::command]
fn island_collapse(app: tauri::AppHandle) -> Result<(), String> {
    collapse_island(&app)
}

#[tauri::command]
fn island_reposition(app: tauri::AppHandle) -> Result<(), String> {
    for (label, width, height) in [
        ("island", ISLAND_WIDTH, ISLAND_COMPACT_HEIGHT),
        ("island-panel", ISLAND_PANEL_WIDTH, ISLAND_PANEL_HEIGHT),
    ] {
        if app.get_webview_window(label).is_some() {
            place_window(&app, label, width, height).map_err(|error| error.to_string())?;
        }
    }
    Ok(())
}

#[tauri::command]
fn island_open_main(app: tauri::AppHandle) {
    show_main_window(&app);
}

#[tauri::command]
async fn island_toggle_api(state: State<'_, AppState>) -> Result<Value, String> {
    if let Ok(mut guard) = state.island.lock() {
        *guard = None;
    }
    let settings = state.settings();
    let running = gateway::health(settings.port, &settings.api_key).await;
    let user_stopped = state
        .watchdog
        .lock()
        .map(|guard| guard.user_stopped)
        .unwrap_or(false);
    match api_toggle_action(running, user_stopped) {
        ApiToggle::Start => {
            let _ = start_gateway(state.inner()).await;
        }
        ApiToggle::Stop => {
            let _ = stop_gateway(state.inner()).await;
        }
    }
    let running = gateway::health(settings.port, &settings.api_key).await;
    if let Ok(mut guard) = state.island.lock() {
        *guard = None;
    }
    Ok(json!({ "running": running }))
}

#[tauri::command]
async fn island_run_next(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<Value, String> {
    let settings = state.settings();
    let store = scheduler::load();
    let Some(task) = scheduler::due_task(&store, scheduler::now_secs()) else {
        return Ok(json!({ "ran": false }));
    };
    let id = task.id.clone();
    let task_id = id.clone();
    if let Ok(mut guard) = state.island.lock() {
        *guard = None;
    }
    tauri::async_runtime::spawn(async move {
        let _ = scheduler::run_now(&settings, &task_id, &app).await;
    });
    Ok(json!({ "ran": true, "id": id }))
}

fn main() {
    // Installer uninstall hook: restore Codex's config while the exe still
    // exists, so a removed app does not leave Codex pointed at a dead port.
    if std::env::args().any(|arg| arg == "--restore-codex-route") {
        let _ = codex_route::remove();
        return;
    }
    // Snapshot 5.5.5 user data before `settings::load()` creates an api key
    // and rewrites settings.json. Must stay above every store initializer.
    local_ai::migration::run_if_needed();
    let initial_settings = settings::load();
    let initial_lang = initial_settings.lang.clone();
    let initial_theme = initial_settings.theme.clone();
    let island_visible = initial_settings.island_visible;
    let taskbar_widget_visible = initial_settings.taskbar_widget_visible;

    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            // A desktop shortcut or a tray double-click while the app is
            // hidden must show the existing window, not start a second app.
            // A link in the second launch is forwarded instead of dropped.
            show_main_window(app);
            if let Some(target) = deep_link::from_args(args) {
                let _ = app.emit("deep-link", target);
            }
        }))
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(AppState {
            gw: gateway::Gateway::new(),
            bridge: bridge::BridgeState::new(),
            settings: std::sync::Arc::new(Mutex::new(initial_settings)),
            watchdog: Mutex::new(Watchdog::default()),
            update: Mutex::new(None),
            island: Mutex::new(None),
            island_watch: AtomicU64::new(0),
            shutting_down: AtomicBool::new(false),
            runtime_stop_attempted: AtomicBool::new(false),
            local_runtime: std::sync::Arc::new(local_ai::LocalRuntimeManager::new()),
            download_manager: std::sync::Arc::new(local_ai::ModelDownloadManager::new()),
        })
        .setup(move |app| {
            if let Some(window) = app.get_webview_window("main") {
                apply_window_theme(&window, &initial_theme);
            }
            // Idempotent: the portable build has no installer to write the
            // protocol keys, so a link works as soon as the app has run once.
            deep_link::register_protocol();
            // System tray: window, scheduler navigation, run-next, API
            // pause/resume and quit. Labels follow the saved UI language and
            // are rebuilt by `settings_set` when it changes.
            let menu = build_tray_menu(app.handle(), &initial_lang)?;
            let icon = tauri::image::Image::from_bytes(include_bytes!("../icons/icon.png"))?;
            tauri::tray::TrayIconBuilder::with_id("main-tray")
                .icon(icon)
                .menu(&menu)
                // Left click opens the window; the context menu belongs to the
                // right click. With the default (menu on left click too) the
                // window focus could dismiss the popup as it opened.
                .show_menu_on_left_click(false)
                .tooltip("Melon Tools")
                .on_menu_event(|app, event| handle_tray_menu(app, event.id.as_ref()))
                .on_tray_icon_event(|tray, event| {
                    // Only a left click opens the window. Handling every click
                    // here stole focus from the right-click menu on Windows,
                    // so the menu flashed and closed immediately.
                    if let tauri::tray::TrayIconEvent::Click {
                        button: tauri::tray::MouseButton::Left,
                        button_state: tauri::tray::MouseButtonState::Up,
                        ..
                    } = event
                    {
                        show_main_window(tray.app_handle());
                    }
                })
                .build(app)?;

            if island_visible {
                build_island_window(app.handle());
                build_island_panel(app.handle());
                set_island_visible(app.handle(), true);
            }
            taskbar_widget::set_visible(app.handle(), taskbar_widget_visible);

            // Auto-start the gateway, point Codex at it, then keep the chips
            // bridge ticking every 5 seconds.
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                {
                    let state = handle.state::<AppState>();
                    // `gateway_auto_start` mirrors the macOS switch of the same
                    // name: without it the app opens the window and leaves the
                    // engine alone until the user starts it.
                    let auto_start = state.settings().gateway_auto_start;
                    if auto_start && gateway::start(&state.gw, || state.settings()).await.is_ok() {
                        let settings = state.settings();
                        if let Ok(client) = quota::local_client() {
                            let _ = codex_route::sync_catalog(
                                &client,
                                settings.port,
                                &settings.api_key,
                            )
                            .await;
                        }
                        if codex_route::catalog_path().exists() {
                            let _ = codex_route::apply(settings.port, &settings.api_key);
                        }
                        // Arm the watchdog: without this the auto-started
                        // engine would get no auto-restart after a crash.
                        if let Ok(mut guard) = state.watchdog.lock() {
                            guard.supervised = true;
                            guard.user_stopped = false;
                            guard.misses = 0;
                            guard.health_ok = true;
                        }
                    }
                }
                let mut tick: u64 = 0;
                loop {
                    {
                        let state = handle.state::<AppState>();
                        let settings = state.settings();
                        bridge::tick(&state.bridge, &settings).await;
                        tick += 1;
                        if tick.is_multiple_of(6) {
                            watchdog_check(&state, &handle).await;
                        }
                    }
                    tokio::time::sleep(std::time::Duration::from_secs(5)).await;
                }
            });

            // Local AI supervisor: a crashed engine must stop being advertised
            // even when the renderer is on another page (or the window is
            // hidden and WebView timers are throttled). `get_status` reaps the
            // child and repairs the registry; `reconcile_router_state` drops a
            // stale Ready after the router idle-unloads or fails a model. The
            // rewrite then updates `config.yaml` without any UI poll.
            let local_ai_handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                loop {
                    {
                        let state = local_ai_handle.state::<AppState>();
                        let _status = state.local_runtime.get_status();
                        state.local_runtime.reconcile_router_state().await;
                        local_ai::commands::sync_gateway_after_transition(&state);
                        // An acknowledged document that still served no local
                        // model cannot be fixed by rewriting it again: the
                        // engine applies the file at startup but not through
                        // its management reload on that host. Restarting once
                        // makes it read the same bytes through the path that
                        // works; the next tick republishes if it still fails.
                        if local_ai::commands::take_engine_restart_request() {
                            // A user who stopped the API owns that decision;
                            // the request is spent without overriding it. The
                            // exit path sets the same intent, so a tick that
                            // arrives during shutdown must not start an engine
                            // (§2.2, W8).
                            let stopped = state
                                .watchdog
                                .lock()
                                .map(|watchdog| watchdog.user_stopped)
                                .unwrap_or(false)
                                || state.shutting_down.load(Ordering::SeqCst);
                            if !stopped {
                                let _ = gateway::stop(&state.gw);
                                let _ = gateway::start(&state.gw, || state.settings()).await;
                                // The exit may have stopped the gateway before
                                // this start spawned it; stop the survivor.
                                if state.shutting_down.load(Ordering::SeqCst) {
                                    let _ = gateway::stop(&state.gw);
                                }
                            }
                        }
                    }
                    tokio::time::sleep(std::time::Duration::from_secs(5)).await;
                }
            });

            // Scheduler: one due task per 30 s tick, serial with "Run now".
            // It runs only while this process is alive — no background service.
            let scheduler_handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                loop {
                    let settings = {
                        let state = scheduler_handle.state::<AppState>();
                        state.settings()
                    };
                    scheduler::tick(&settings, &scheduler_handle).await;
                    tokio::time::sleep(std::time::Duration::from_secs(scheduler::TICK_SECS)).await;
                }
            });

            // Quota refresh and low/reset notifications belong to the Rust
            // process, not the WebView timer: WebView2 may throttle or suspend
            // timers when the window is hidden to the tray.
            let quota_handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let mut last = std::time::Instant::now() - std::time::Duration::from_secs(300);
                loop {
                    tokio::time::sleep(std::time::Duration::from_secs(30)).await;
                    let state = quota_handle.state::<AppState>();
                    let settings = state.settings();
                    // 0 is the explicit "Off" choice in Settings. The loop keeps
                    // ticking so turning it back on needs no restart.
                    if settings.quota_interval == 0 {
                        continue;
                    }
                    if !gateway::health(settings.port, &settings.api_key).await {
                        continue;
                    }
                    let interval = settings.quota_interval.max(60) as u64;
                    let urgent = gateway::requests_last_minute() > 0;
                    let due = last.elapsed()
                        >= std::time::Duration::from_secs(if urgent { 30 } else { interval });
                    if !due {
                        continue;
                    }
                    last = std::time::Instant::now();
                    let Ok(client) = quota::client() else {
                        continue;
                    };
                    let previous = quota_snapshot();
                    let _ = quota::refresh_all(&client, None).await;
                    let settings = state.settings();
                    // Clear recovered sticky pauses before the reset toast is
                    // computed; otherwise the fresh reading is masked by the
                    // persisted block until the next 1.5-second tick.
                    live_quota::tick(&settings).await;
                    if let Err(error) = gateway::sync_accounts(&settings) {
                        eprintln!("[gateway] auth sync failed: {error}");
                    }
                    notify_after_refresh(&quota_handle, &state, &previous);
                    // Key health rides the same cadence: the telemetry tail is
                    // re-read, the breaker advances and the toast (if the
                    // switch is on) fires even with the window in the tray.
                    let health = key_health::refresh();
                    check_key_health(&quota_handle, &state, &health);
                }
            });

            // Keep passive quota enforcement in the native process. WebView2
            // timers can be throttled while the app is hidden to the tray.
            let live_quota_handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                loop {
                    let state = live_quota_handle.state::<AppState>();
                    // Do not poll the management API while the engine is
                    // stopped. `child_running` covers engines we spawned;
                    // `watchdog.supervised` covers an adopted engine.
                    let supervised = state
                        .watchdog
                        .lock()
                        .map(|watchdog| watchdog.supervised && !watchdog.user_stopped)
                        .unwrap_or(false);
                    let healthy = state
                        .watchdog
                        .lock()
                        .map(|watchdog| watchdog.health_ok)
                        .unwrap_or(false);
                    if !state.gw.child_running() && !(supervised && healthy) {
                        tokio::time::sleep(std::time::Duration::from_secs(15)).await;
                        continue;
                    }
                    let settings = state.settings();
                    let fast = live_quota::tick(&settings).await;
                    // 1.5 s only while a blocked window is about to reset;
                    // otherwise this guard would hit the management API and
                    // the gateway log 40 times a minute for days.
                    let delay = if fast { 1_500 } else { 15_000 };
                    tokio::time::sleep(std::time::Duration::from_millis(delay)).await;
                }
            });
            Ok(())
        })
        // Closing the window must not stop the scheduler: hide it to the tray
        // and keep the process (and the 30 s tick) alive. Quit is explicit in
        // the tray menu.
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .invoke_handler(tauri::generate_handler![
            app_info,
            support_bundle,
            settings_get,
            settings_set,
            gateway_status,
            plugins::plugins_store,
            plugins::plugins_installed,
            plugins::plugins_install,
            plugins::plugins_remove,
            plugins::plugins_set_enabled,
            plugins::plugins_config,
            plugins::plugins_save_config,
            plugins::plugins_prefs,
            plugins::plugins_set_host,
            plugins::plugins_restart,
            gateway_start,
            gateway_stop,
            gateway_sync,
            gateway_rotate_key,
            gateway_check,
            gateway_recent_calls,
            gateway_recent_usage,
            agents_state,
            agent_apply,
            agent_revert,
            reveal_path,
            custom_agent_save,
            custom_agent_remove,
            routing_groups,
            routing_group_save,
            routing_group_delete,
            routing_group_toggle,
            usage_load,
            usage_clear,
            key_health_get,
            gateway_models,
            vault_list,
            quota_refresh,
            reset_activate,
            quota_history,
            switch_account,
            import_current_auth,
            import_json_accounts,
            account_refresh_tokens,
            account_wake,
            accounts_wake_selected,
            accounts_wake_sleeping,
            save_reserves,
            delete_account,
            trash_list,
            trash_restore,
            trash_delete,
            trash_empty,
            trash_export,
            browser_login_start,
            browser_login_status,
            browser_login_cancel,
            device_login_start,
            device_login_poll,
            routing_state,
            set_routing_strategy,
            set_scoring_mode,
            set_gateway_strategy,
            set_routing_tuning,
            deep_link_target,
            move_priority,
            reset_priority,
            set_account_role,
            codex_route_status,
            catalog_sync,
            codex_route_apply,
            codex_route_remove,
            codex_app_status,
            codex_app_set_path,
            codex_app_forget_path,
            codex_app_open,
            codex_pool_models,
            codex_models_refresh,
            save_account_models,
            set_pool_model,
            apply_codex_models,
            bridge_status,
            bridge_launch_codex,
            scheduler_list,
            scheduler_summary,
            scheduler_tasks,
            scheduler_history,
            scheduler_result,
            scheduler_save,
            scheduler_delete,
            scheduler_run_now,
            scheduler_cancel,
            scheduler_queue,
            scheduler_models,
            backup_export,
            backup_import,
            backup_last,
            instances_list,
            instance_create,
            instance_delete,
            instance_bind,
            instance_launch,
            autostart_get,
            autostart_set,
            update_check,
            update_apply,
            openrouter_refresh,
            vercel_refresh,
            provider_models_load,
            custom_provider_models,
            claude_login_start,
            claude_login_status,
            claude_login_cancel,
            claude_credentials,
            claude_models,
            claude_usage,
            claude_disconnect,
            antigravity_login_start,
            antigravity_login_status,
            antigravity_login_cancel,
            antigravity_credentials,
            antigravity_models,
            antigravity_metrics,
            antigravity_disconnect,
            antigravity_warmup_all,
            antigravity_account_action,
            open_url,
            island_snapshot,
            island_resize,
            island_expand,
            island_collapse,
            island_reposition,
            island_open_main,
            island_toggle_api,
            island_run_next,
            local_ai::local_ai_hardware_info,
            local_ai::local_ai_models_list,
            local_ai::local_ai_registry_health,
            local_ai::local_ai_registry_recover,
            local_ai::local_ai_model_get,
            local_ai::local_ai_model_save_settings,
            local_ai::local_ai_model_delete,
            local_ai::local_ai_runtime_status,
            local_ai::local_ai_runtime_metrics,
            local_ai::local_ai_api_catalogue,
            local_ai::local_ai_runtime_logs,
            local_ai::local_ai_runtime_logs_clear,
            local_ai::local_ai_migration_report,
            local_ai::local_ai_start_model,
            local_ai::local_ai_stop_runtime,
            local_ai::local_ai_runtime_install,
            local_ai::local_ai_runtime_catalog,
            local_ai::local_ai_runtime_install_status,
            local_ai::local_ai_runtime_install_cancel,
            local_ai::local_ai_set_binary_path,
            local_ai::local_ai_set_scheduling,
            local_ai::local_ai_hf_search,
            local_ai::local_ai_hf_model_details,
            local_ai::local_ai_hf_avatars,
            local_ai::local_ai_download_start,
            local_ai::local_ai_download_cancel,
            local_ai::local_ai_downloads_list,
            local_ai::local_ai_downloads_clear,
            local_ai::local_ai_import_file,
            local_ai::local_ai_estimate_memory,
            local_ai::local_ai_hf_token_set,
            local_ai::local_ai_hf_token_status,
            local_ai::local_ai_hf_token_clear,
        ])
        .build(tauri::generate_context!())
        .expect("Melon Tools failed to start")
        .run(|app, event| {
            // One cleanup path for tray quit, updater exit and the last window
            // closing. The job object still covers a crash; this covers the
            // orderly case where the engine would otherwise linger.
            if let tauri::RunEvent::Exit = event {
                let state = app.state::<AppState>();
                // Set before the first stop: the watchdog and the Local AI
                // supervisor re-read it before starting an engine, so a tick
                // already past its check cannot revive the gateway (§2.2, W8).
                state.begin_shutdown();
                // A coalesced write still sleeping in the runtime dies with it;
                // persist the current intent so the next launch and the audit
                // trail see the last configured state (no-op when unchanged).
                if let Err(error) = gateway::write_config_current(|| state.settings()) {
                    eprintln!("[gateway] final config write failed: {error}");
                }
                // Always explicit: the job object would kill the engine at
                // process exit anyway, so a "keep it running" switch could not
                // be honored on Windows and is not offered.
                let _ = gateway::stop(&state.gw);
                // Bounded: a stuck model must not hold the exit (§2.2, W6).
                let _ = stop_runtime_bounded(state.inner());
            }
        });
}

#[cfg(test)]
mod tests {
    use super::{
        api_toggle_action, launcher_argv, pool_snapshot_of, pool_toggle_plan,
        pool_toggle_selection, settings_view, settings_view_with_warning, tray_event_payload,
        tuning_result, ApiToggle,
    };
    use serde_json::json;
    use std::collections::HashSet;

    #[test]
    fn island_counts_enabled_nvidia_with_key() {
        let mut settings = super::settings::Settings {
            claude_enabled: false,
            ..Default::default()
        };
        let initial = super::island_provider_count(&settings, 0);
        settings.nvidia_key = "test-key".to_string();
        settings.nvidia_enabled = false;
        assert_eq!(super::island_provider_count(&settings, 0), initial);
        settings.nvidia_enabled = true;
        assert_eq!(super::island_provider_count(&settings, 0), initial + 1);
        settings.nvidia_key.clear();
        assert_eq!(super::island_provider_count(&settings, 0), initial);
    }

    #[test]
    fn island_quota_summary_excludes_manual_off_and_preserves_unknown() {
        let summary = super::island_codex_summary(vec![
            serde_json::json!({"poolEnabled":false,"hourlyRemaining":100,"weeklyRemaining":100}),
            serde_json::json!({"poolEnabled":true,"hourlyRemaining":90,"weeklyRemaining":0}),
            serde_json::json!({"hourlyRemaining":80}),
        ]);
        assert_eq!(summary["accounts"], 2);
        assert_eq!(summary["hourly"], 170.0);
        assert_eq!(summary["weekly"], 0.0);
        assert_eq!(summary["max"], 200.0);
        let empty = super::island_codex_summary(vec![]);
        assert!(empty["hourly"].is_null());
        assert!(empty["weekly"].is_null());
    }

    #[test]
    fn priority_moves_skip_manually_excluded_accounts() {
        let mut order = vec!["a".to_string(), "disabled".to_string(), "b".to_string()];
        let enabled = HashSet::from(["a".to_string(), "b".to_string()]);
        super::move_enabled_priority(&mut order, "b", true, &enabled);
        assert_eq!(order, vec!["b", "disabled", "a"]);
        super::move_enabled_priority(&mut order, "disabled", true, &enabled);
        assert_eq!(order, vec!["b", "disabled", "a"]);
        super::move_enabled_priority(&mut order, "b", false, &enabled);
        assert_eq!(order, vec!["a", "disabled", "b"]);
    }

    #[test]
    fn tray_events_map_to_frontend_actions() {
        let scheduler = tray_event_payload("scheduler").unwrap();
        assert_eq!(scheduler["action"], "navigate");
        assert_eq!(scheduler["section"], "scheduler");
        let run = tray_event_payload("run-next").unwrap();
        assert_eq!(run["action"], "run-next");
        assert!(tray_event_payload("show").is_none());
        assert!(tray_event_payload("api-toggle").is_none());
        assert!(tray_event_payload("unknown").is_none());
    }

    #[test]
    fn api_toggle_pauses_only_a_running_gateway() {
        assert_eq!(api_toggle_action(true, false), ApiToggle::Stop);
        assert_eq!(api_toggle_action(false, false), ApiToggle::Start);
        assert_eq!(api_toggle_action(true, true), ApiToggle::Start);
        assert_eq!(api_toggle_action(false, true), ApiToggle::Start);
    }

    #[test]
    fn launcher_accepts_only_http_schemes() {
        assert_eq!(
            launcher_argv("https://example.com/login?x=1&y=2").unwrap(),
            [
                "url.dll,FileProtocolHandler".to_string(),
                "https://example.com/login?x=1&y=2".to_string()
            ]
        );
        assert!(launcher_argv("http://127.0.0.1:18317/").is_ok());
        for bad in [
            "file:///C:/Windows/System32/cmd.exe",
            "javascript:alert(1)",
            "shell:startup",
            "ms-settings:",
            "cmd /C calc",
        ] {
            assert!(launcher_argv(bad).is_err(), "accepted {bad}");
        }
    }

    #[test]
    fn settings_view_redacts_the_management_secret() {
        let settings = crate::settings::Settings {
            port: 19000,
            management_secret: "melon-mgmt-0123456789abcdef".to_string(),
            ..Default::default()
        };
        let value = settings_view(&settings).unwrap();
        assert_eq!(value["managementSecret"], "");
        assert_eq!(value["port"], 19000);
        assert!(!value.to_string().contains("melon-mgmt-"));
    }

    #[test]
    fn saved_tuning_reports_a_failed_sync_as_a_warning() {
        let warning = tuning_result(
            Err("auth sync failed".to_string()),
            Some("stale config".into()),
        )
        .expect("saved settings are a success");
        assert_eq!(warning["saved"], true);
        assert_eq!(
            warning["configWarning"],
            "stale config; auth sync: auth sync failed"
        );
        let no_config = tuning_result(Err("vault unreadable".to_string()), None).unwrap();
        assert_eq!(no_config["saved"], true);
        assert_eq!(no_config["configWarning"], "auth sync: vault unreadable");
        let applied = tuning_result(Ok(json!({"ok": true})), None).unwrap();
        assert_eq!(applied["ok"], true);
        assert!(applied.get("configWarning").is_none());
    }

    #[test]
    fn saved_settings_survive_a_config_publication_error() {
        let settings = crate::settings::Settings::default();
        let value =
            settings_view_with_warning(&settings, Some("config is stale".to_string())).unwrap();
        assert_eq!(value["configWarning"], "config is stale");
        assert_eq!(value["lang"], settings.lang);
        let clean = settings_view_with_warning(&settings, None).unwrap();
        assert!(clean.get("configWarning").is_none());
    }

    fn pool_set(slugs: &[&str]) -> HashSet<String> {
        slugs.iter().map(|slug| slug.to_string()).collect()
    }

    fn account(id: &str, email: &str, selected: Option<&[&str]>) -> crate::vault::Account {
        crate::vault::Account {
            id: id.to_string(),
            email: Some(email.to_string()),
            selected_models: selected.map(|slugs| slugs.iter().map(|s| s.to_string()).collect()),
            ..Default::default()
        }
    }

    #[test]
    fn pool_toggle_never_empties_an_account() {
        let both = pool_set(&["gpt-5", "gpt-5-mini"]);
        assert_eq!(
            pool_toggle_selection(&both, "gpt-5", false).unwrap(),
            vec!["gpt-5-mini".to_string()]
        );
        assert_eq!(
            pool_toggle_selection(&both, "gpt-5", true).unwrap(),
            vec!["gpt-5".to_string(), "gpt-5-mini".to_string()]
        );
        let single = pool_set(&["gpt-5"]);
        assert!(pool_toggle_selection(&single, "gpt-5", false).is_none());
        assert_eq!(
            pool_toggle_selection(&single, "gpt-5", true).unwrap(),
            vec!["gpt-5".to_string()]
        );
    }

    #[test]
    fn pool_toggle_plan_is_all_or_nothing() {
        let all = pool_set(&["gpt-5", "gpt-5-mini"]);
        let accounts = vec![
            account("one", "one@example.com", Some(&["gpt-5", "gpt-5-mini"])),
            account("two", "two@example.com", Some(&["gpt-5-mini"])),
        ];
        let plan = pool_toggle_plan(&accounts, &all, "gpt-5", false).unwrap();
        assert_eq!(plan["one"], vec!["gpt-5-mini".to_string()]);
        assert_eq!(plan["two"], vec!["gpt-5-mini".to_string()]);

        let legacy = vec![account("legacy", "legacy@example.com", None)];
        let plan = pool_toggle_plan(&legacy, &all, "gpt-5", false).unwrap();
        assert_eq!(plan["legacy"], vec!["gpt-5-mini".to_string()]);

        let blocked = vec![
            account("one", "one@example.com", Some(&["gpt-5"])),
            account("two", "two@example.com", Some(&["gpt-5-mini"])),
        ];
        let error = pool_toggle_plan(&blocked, &all, "gpt-5", false).unwrap_err();
        assert_eq!(
            error,
            "нельзя изменить gpt-5: one@example.com останется без моделей"
        );
    }

    #[test]
    fn pool_snapshot_counts_selected_accounts() {
        let all = pool_set(&["gpt-5", "gpt-5-mini"]);
        let models = vec![crate::codex_route::PoolModel {
            slug: "gpt-5".to_string(),
            display: "GPT-5".to_string(),
            context_length: Some(128_000),
            priority: 10,
        }];
        let accounts = vec![
            account("one", "one@example.com", Some(&["gpt-5"])),
            account("two", "two@example.com", Some(&[])),
        ];
        let snapshot = pool_snapshot_of(&models, &accounts, &all);
        assert_eq!(snapshot["accountCount"], 2);
        assert_eq!(snapshot["selectedCount"], 1);
        let entry = &snapshot["models"][0];
        assert_eq!(entry["slug"], "gpt-5");
        assert_eq!(entry["display"], "GPT-5");
        assert_eq!(entry["contextLength"], 128_000);
        assert_eq!(entry["priority"], 10);
        assert_eq!(entry["selectedCount"], 1);
        assert_eq!(entry["accountCount"], 2);
    }
}

/// Guards the Tauri command surface: a `#[tauri::command]` that is declared but
/// missing from `generate_handler!` compiles fine and fails only at runtime with
/// "command not found" — exactly how `local_ai_downloads_clear` slipped through.
#[cfg(test)]
mod command_registration_tests {
    use std::path::{Path, PathBuf};

    fn rust_files(root: &Path, out: &mut Vec<PathBuf>) {
        let Ok(entries) = std::fs::read_dir(root) else {
            return;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            // Skip AppleDouble sidecars (`._name.rs`) that non-HFS volumes create.
            if path
                .file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.starts_with('.'))
            {
                continue;
            }
            if path.is_dir() {
                rust_files(&path, out);
            } else if path.extension().and_then(|ext| ext.to_str()) == Some("rs") {
                out.push(path);
            }
        }
    }

    /// Names declared with `#[tauri::command]` anywhere under `src/`.
    fn declared_commands(source: &str) -> Vec<String> {
        let mut names = Vec::new();
        let mut lines = source.lines().peekable();
        while let Some(line) = lines.next() {
            if !line.trim().starts_with("#[tauri::command]") {
                continue;
            }
            // The attribute may be followed by blank lines or other attributes.
            for candidate in lines.by_ref() {
                let trimmed = candidate.trim();
                if trimmed.is_empty() || trimmed.starts_with("#[") {
                    continue;
                }
                if let Some(rest) = trimmed.split("fn ").nth(1) {
                    let name: String = rest
                        .chars()
                        .take_while(|c| c.is_ascii_alphanumeric() || *c == '_')
                        .collect();
                    if !name.is_empty() {
                        names.push(name);
                    }
                }
                break;
            }
        }
        names
    }

    fn handler_block(main_source: &str) -> &str {
        let start = main_source
            .find("generate_handler![")
            .expect("main.rs must register handlers");
        let tail = &main_source[start..];
        let end = tail.find(']').expect("unterminated generate_handler!");
        &tail[..end]
    }

    #[test]
    fn every_tauri_command_is_registered() {
        let manifest = Path::new(env!("CARGO_MANIFEST_DIR"));
        let mut files = Vec::new();
        rust_files(&manifest.join("src"), &mut files);
        assert!(!files.is_empty(), "no Rust sources found");

        let mut declared = Vec::new();
        for file in &files {
            // A file that is not UTF-8 is not Rust source; skip instead of failing.
            let Ok(source) = std::fs::read_to_string(file) else {
                continue;
            };
            for name in declared_commands(&source) {
                declared.push((name, file.clone()));
            }
        }
        let main_source = std::fs::read_to_string(manifest.join("src/main.rs")).unwrap();
        let handlers = handler_block(&main_source);

        let mut unregistered = Vec::new();
        for (name, file) in &declared {
            let registered = handlers.contains(&format!("{name},"))
                || handlers.contains(&format!("::{name}\n"))
                || handlers.contains(&format!("::{name},"));
            if !registered {
                unregistered.push(format!("{name} ({})", file.display()));
            }
        }

        assert!(
            declared.len() > 50,
            "command scan found only {} commands — the parser is broken",
            declared.len()
        );
        assert!(
            unregistered.is_empty(),
            "declared but not registered in generate_handler!: {unregistered:#?}"
        );
    }
}
