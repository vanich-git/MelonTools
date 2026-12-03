//! Key health: an escalation layer on top of the engine's own cooldowns.
//!
//! The engine reroutes away from a failing credential and keeps its short
//! per-key cooldown internally. This module watches the `[usage]` telemetry,
//! counts failures per `(provider, auth)` over a sliding window and keeps a
//! longer, persisted rest for credentials that keep tripping. It never
//! reroutes and never rewrites the config: the engine owns selection, this
//! layer only observes, escalates and reports.
//!
//! State lives in `key-health.json` next to the settings, so a rest survives
//! an app restart instead of resetting like in-memory breaker tables.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::fs;

use crate::{paths, usage};

/// Failures older than this leave the window: fifteen minutes, the same span
/// the routing review windows use.
const WINDOW_SECS: i64 = 900;
/// Ordinary failures (429, 5xx, transport): a busy pool sees several per
/// minute during an upstream hiccup, so the bar is high.
const API_KEY_THRESHOLD: usize = 12;
/// Subscription accounts (codex, antigravity) burn real quota on every retry.
const OAUTH_THRESHOLD: usize = 8;
/// 400/401/403/404 mean the credential or the model is simply wrong: three
/// strikes are plenty, and every retry is a wasted request.
const HARD_THRESHOLD: usize = 3;
const HARD_STATUSES: [u16; 4] = [400, 401, 403, 404];
/// Escalating rests, in seconds: the first trip is short (the engine's own
/// cooldown already covers a transient blip), the fourth parks the credential
/// for half an hour.
const LADDER: [i64; 4] = [60, 120, 600, 1800];
/// One trip toast per credential per ten minutes.
const TOAST_DEBOUNCE_SECS: i64 = 600;
/// Successes in a row that step the escalation level back down.
const RECOVERY_STREAK: u32 = 3;

#[derive(Serialize, Deserialize, Clone, Default)]
struct KeyHealth {
    /// Unix seconds of the failures still inside the window, oldest first.
    #[serde(default)]
    failures: Vec<i64>,
    /// Next ladder index: how many times this credential tripped without a
    /// recovery streak between the trips.
    #[serde(default)]
    level: usize,
    /// Unix second the current rest ends at; 0 means healthy.
    #[serde(default)]
    cooldown_until: i64,
    #[serde(default)]
    ok_streak: u32,
    #[serde(default)]
    last_status: u16,
    #[serde(default)]
    last_model: String,
    #[serde(default)]
    last_trip_at: i64,
    /// Toast debounce: last trip that actually reached the user.
    #[serde(default)]
    notified_at: i64,
    #[serde(default)]
    notified_level: usize,
}

#[derive(Serialize, Deserialize, Clone, Default)]
struct ModelHealth {
    #[serde(default)]
    failures: Vec<i64>,
    #[serde(default)]
    last_status: u16,
    #[serde(default)]
    last_auth: String,
}

#[derive(Serialize, Deserialize, Clone, Default)]
pub struct Store {
    /// `provider|auth` → health. Auth strings come from telemetry verbatim
    /// (the engine sanitizes whitespace only); the UI maps them to friendly
    /// labels by the tail of the configured keys.
    #[serde(default)]
    entries: BTreeMap<String, KeyHealth>,
    /// `provider|model` → failure counts, for showing which models the
    /// engine currently avoids. Display only: the engine owns the lockout.
    #[serde(default)]
    models: BTreeMap<String, ModelHealth>,
}

/// A credential that just entered a rest. `escalated` says the rest is one
/// ladder step higher than the credential's previous trip.
#[derive(Clone)]
pub struct Trip {
    pub provider: String,
    pub auth: String,
    pub rest_secs: i64,
    pub failures: usize,
    pub escalated: bool,
}

/// The outcome of one telemetry pass: the updated store and the trips that
/// happened during it.
pub struct Refresh {
    pub store: Store,
    pub trips: Vec<Trip>,
}

fn store_path() -> std::path::PathBuf {
    paths::appdata_dir().join("key-health.json")
}

fn load_store() -> Store {
    fs::read_to_string(store_path())
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default()
}

fn save_store(store: &Store) -> Result<(), String> {
    let path = store_path();
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let data = serde_json::to_string_pretty(store).map_err(|e| e.to_string())?;
    let tmp = paths::tmp_path(&path);
    fs::write(&tmp, data).map_err(|e| e.to_string())?;
    fs::rename(&tmp, path).map_err(|e| e.to_string())
}

/// Persist an externally cloned store: the toast path updates the debounce
/// markers after `refresh()` already saved its own copy.
pub fn persist(store: &Store) -> Result<(), String> {
    save_store(store)
}

/// Failures needed to trip, by status class and provider kind.
fn threshold(provider: &str, status: u16) -> usize {
    if HARD_STATUSES.contains(&status) {
        return HARD_THRESHOLD;
    }
    match provider {
        "codex" | "antigravity" => OAUTH_THRESHOLD,
        _ => API_KEY_THRESHOLD,
    }
}

/// RFC3339 (`2026-11-22T17:27:46Z`) to unix seconds. Events in another
/// format are skipped: health tracking never blocks on telemetry format.
fn unix_seconds(at: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(at)
        .ok()
        .map(|time| time.timestamp())
}

fn prune_failures(failures: &mut Vec<i64>, now: i64) {
    failures.retain(|at| now - *at <= WINDOW_SECS);
}

/// Feed one telemetry page through the state machine. Events arrive oldest
/// first (the daily files are sorted by name); old lines are ignored.
pub fn record(store: &mut Store, events: &[usage::UsageEvent], now: i64) -> Vec<Trip> {
    let mut trips = Vec::new();
    for event in events {
        let Some(at) = unix_seconds(&event.at).filter(|at| *at > 0 && now - *at <= WINDOW_SECS)
        else {
            continue;
        };
        if event.auth.is_empty() || event.auth == "none" {
            continue;
        }
        let key = format!("{}|{}", event.provider, event.auth);
        let entry = store.entries.entry(key).or_default();
        entry.last_status = event.status;
        entry.last_model = event.model.clone();
        if (200..300).contains(&event.status) {
            // A live credential answers: every full streak of successes
            // after the rest expired steps one ladder level down.
            entry.ok_streak += 1;
            if entry.ok_streak >= RECOVERY_STREAK && now >= entry.cooldown_until {
                entry.level = entry.level.saturating_sub(1);
                entry.ok_streak = 0;
            }
            continue;
        }
        entry.ok_streak = 0;
        entry.failures.push(at);
        prune_failures(&mut entry.failures, now);
        if entry.failures.len() >= threshold(&event.provider, event.status)
            && now >= entry.cooldown_until
        {
            let idx = entry.level.min(LADDER.len() - 1);
            let rest = LADDER[idx];
            entry.cooldown_until = now + rest;
            entry.last_trip_at = now;
            trips.push(Trip {
                provider: event.provider.clone(),
                auth: event.auth.clone(),
                rest_secs: rest,
                failures: entry.failures.len(),
                escalated: entry.level > 0,
            });
            entry.level = (entry.level + 1).min(LADDER.len());
        }
        if !event.model.is_empty() {
            let model_key = format!("{}|{}", event.provider, event.model);
            let model = store.models.entry(model_key).or_default();
            model.last_status = event.status;
            model.last_auth = event.auth.clone();
            model.failures.push(at);
            prune_failures(&mut model.failures, now);
        }
    }
    // Forget credentials with nothing to report for a day: a deleted key must
    // not haunt the report forever.
    store.entries.retain(|_, entry| {
        entry.level > 0
            || now < entry.cooldown_until
            || !entry.failures.is_empty()
            || now - entry.last_trip_at <= 24 * 3600
    });
    store.models.retain(|_, model| !model.failures.is_empty());
    trips
}

/// Read the telemetry tail, advance the state machine and persist it. Runs in
/// the quota loop and on demand from the UI command.
pub fn refresh() -> Refresh {
    let snapshot = usage::load(Some(2000));
    let now = chrono::Utc::now().timestamp();
    let mut store = load_store();
    let trips = record(&mut store, &snapshot.events, now);
    let _ = save_store(&store);
    Refresh { store, trips }
}

/// Keep only the trips that should reach the user: a toast fires on the first
/// trip and on escalations, at most one per credential per ten minutes.
pub fn take_toasts(store: &mut Store, trips: Vec<Trip>, now: i64) -> Vec<Trip> {
    let mut toasts = Vec::new();
    for trip in trips {
        let key = format!("{}|{}", trip.provider, trip.auth);
        let Some(entry) = store.entries.get_mut(&key) else {
            continue;
        };
        let due = now - entry.notified_at >= TOAST_DEBOUNCE_SECS || trip.escalated;
        if due {
            entry.notified_at = now;
            toasts.push(trip);
        }
    }
    toasts
}

/// The UI payload: per credential state and the watched models.
pub fn report(store: &Store) -> Value {
    report_at(store, chrono::Utc::now().timestamp())
}

/// Same as [`report`] for an explicit clock (tests).
pub fn report_at(store: &Store, now: i64) -> Value {
    let mut providers = serde_json::Map::new();
    for (key, entry) in &store.entries {
        let (provider, auth) = key.split_once('|').unwrap_or((key.as_str(), ""));
        let cooling = now < entry.cooldown_until;
        let value = json!({
            "state": if cooling { "cooling" } else { "healthy" },
            "secondsLeft": if cooling { entry.cooldown_until - now } else { 0 },
            "failures": entry.failures.len(),
            "lastStatus": entry.last_status,
            "lastModel": entry.last_model,
            "level": entry.level,
        });
        providers
            .entry(provider.to_string())
            .or_insert_with(|| json!({}))
            .as_object_mut()
            .expect("providers hold objects")
            .insert(auth.to_string(), value);
    }
    let mut models = serde_json::Map::new();
    for (key, model) in &store.models {
        let (provider, name) = key.split_once('|').unwrap_or((key.as_str(), ""));
        models
            .entry(provider.to_string())
            .or_insert_with(|| json!({}))
            .as_object_mut()
            .expect("models hold objects")
            .insert(
                name.to_string(),
                json!({
                    "failures": model.failures.len(),
                    "lastStatus": model.last_status,
                }),
            );
    }
    json!({
        "providers": Value::Object(providers),
        "models": Value::Object(models),
    })
}

#[cfg(test)]
mod tests {
    use crate::usage::UsageEvent;

    fn event(provider: &str, auth: &str, model: &str, status: u16, at: i64) -> UsageEvent {
        UsageEvent {
            id: format!("{provider}|{auth}|{at}|{status}"),
            at: chrono::DateTime::from_timestamp(at, 0)
                .unwrap()
                .to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
            model: model.to_string(),
            provider: provider.to_string(),
            auth: auth.to_string(),
            input: 1,
            output: 1,
            mode: "stream".to_string(),
            status,
        }
    }

    fn failures(
        provider: &str,
        auth: &str,
        status: u16,
        count: usize,
        start: i64,
    ) -> Vec<UsageEvent> {
        (0..count)
            .map(|i| event(provider, auth, "vendor/model", status, start + i as i64))
            .collect()
    }

    #[test]
    fn unix_seconds_parses_the_engine_format() {
        assert_eq!(
            super::unix_seconds("2026-11-22T17:27:46Z"),
            Some(
                chrono::DateTime::parse_from_rfc3339("2026-11-22T17:27:46Z")
                    .unwrap()
                    .timestamp()
            )
        );
        assert_eq!(super::unix_seconds("not a date"), None);
    }

    #[test]
    fn ordinary_failures_trip_the_first_ladder_step() {
        let now = 10_000_000;
        let mut store = super::Store::default();
        let events = failures("zai", "key-one", 503, 12, now - 60);
        let trips = super::record(&mut store, &events, now);
        assert_eq!(trips.len(), 1);
        assert_eq!(trips[0].rest_secs, 60);
        assert!(!trips[0].escalated);
        let entry = &store.entries["zai|key-one"];
        assert_eq!(entry.level, 1);
        // The trip anchors at processing time, not at the last failure line.
        assert_eq!(entry.cooldown_until, now + 60);
    }

    #[test]
    fn hard_statuses_trip_after_three() {
        let now = 10_000_000;
        let mut store = super::Store::default();
        let events = failures("deepinfra", "key-two", 401, 3, now - 30);
        let trips = super::record(&mut store, &events, now);
        assert_eq!(trips.len(), 1, "401 is a broken credential, not a hiccup");
    }

    #[test]
    fn a_second_trip_escalates_and_stacking_waits_for_the_rest_to_expire() {
        let now = 10_000_000;
        let mut store = super::Store::default();
        super::record(&mut store, &failures("zai", "k", 500, 12, now - 120), now);
        // Still cooling: more failures count, but no new trip.
        let again = super::record(&mut store, &failures("zai", "k", 500, 5, now - 10), now);
        assert!(again.is_empty());
        // Rest expired, failures still inside the window: escalate to 2 min.
        let later = now + 60;
        let trips = super::record(&mut store, &failures("zai", "k", 500, 1, later - 1), later);
        assert_eq!(trips.len(), 1);
        assert!(trips[0].escalated);
        assert_eq!(trips[0].rest_secs, 120);
    }

    #[test]
    fn success_streaks_step_the_level_back_down() {
        let now = 10_000_000;
        let mut store = super::Store::default();
        super::record(&mut store, &failures("zai", "k", 500, 12, now - 600), now);
        assert_eq!(store.entries["zai|k"].level, 1);
        // Successes only arrive after the rest expired: the engine keeps the
        // credential parked until then.
        let later = now + 60;
        let ok: Vec<UsageEvent> = (0..3)
            .map(|i| event("zai", "k", "vendor/model", 200, later + 1 + i))
            .collect();
        super::record(&mut store, &ok, later + 4);
        assert_eq!(store.entries["zai|k"].level, 0);
    }

    #[test]
    fn events_without_auth_and_stale_events_are_ignored() {
        let now = 10_000_000;
        let mut store = super::Store::default();
        let events = vec![
            event("zai", "none", "m", 500, now - 10),
            event("zai", "", "m", 500, now - 10),
            event("zai", "k", "m", 500, now - 10 * 60 * 60),
        ];
        super::record(&mut store, &events, now);
        assert!(store.entries.is_empty());
    }

    #[test]
    fn take_toasts_fires_once_then_on_escalation() {
        let now = 10_000_000;
        let mut store = super::Store::default();
        let trips = super::record(&mut store, &failures("zai", "k", 500, 12, now - 60), now);
        assert_eq!(super::take_toasts(&mut store, trips, now).len(), 1);
        // A second trip within the debounce stays silent.
        let later = now + 60;
        let trips = super::record(&mut store, &failures("zai", "k", 500, 1, later - 1), later);
        let trips: Vec<super::Trip> = trips
            .into_iter()
            .map(|mut trip| {
                trip.escalated = true;
                trip
            })
            .collect();
        assert_eq!(super::take_toasts(&mut store, trips, later).len(), 1);
    }

    #[test]
    fn report_splits_keys_and_marks_cooling() {
        let now = 10_000_000;
        let mut store = super::Store::default();
        super::record(&mut store, &failures("zai", "k", 500, 12, now - 5), now);
        let report = super::report_at(&store, now);
        let entry = &report["providers"]["zai"]["k"];
        assert_eq!(entry["state"], "cooling");
        assert_eq!(entry["failures"], 12);
        assert!(entry["secondsLeft"].as_i64().unwrap() > 0);
        assert_eq!(report["models"]["zai"]["vendor/model"]["failures"], 12);
    }

    #[test]
    fn store_roundtrips_through_json() {
        let now = 10_000_000;
        let mut store = super::Store::default();
        super::record(&mut store, &failures("zai", "k", 500, 12, now - 5), now);
        let text = serde_json::to_string(&store).unwrap();
        let back: super::Store = serde_json::from_str(&text).unwrap();
        assert_eq!(
            back.entries["zai|k"].cooldown_until,
            store.entries["zai|k"].cooldown_until
        );
    }
}
