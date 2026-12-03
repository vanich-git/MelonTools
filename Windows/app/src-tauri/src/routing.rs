//! Routing planner: accounts in, effective order out — a port of
//! CodexRoutingPlanner (groups → preferred → strategy key). The classic
//! strategies are single-factor; `survivalFirst` adds the burn-rate view and
//! `scored` combines the factors with named weight sets (mode packs).

use crate::burn_rate::{self, BurnFactors};
use crate::vault::{Account, APPLE_REF_UNIX_OFFSET};
use std::collections::HashMap;

pub const STRATEGIES: [&str; 9] = [
    "auto",
    "quotaHighFirst",
    "quotaLowFirst",
    "planHighFirst",
    "planLowFirst",
    "expirySoonFirst",
    "survivalFirst",
    "scored",
    "custom",
];

/// Named weight sets for the `scored` strategy — mode packs in OmniRoute
/// terms. Factors without a MelonTools signal (latency, answer quality, task
/// fit) are deliberately absent instead of guessed.
pub const SCORING_MODES: [&str; 5] = [
    "shipFast",
    "costSaver",
    "qualityFirst",
    "reliabilityFirst",
    "chaos",
];

/// The scoring factors sit in a fixed order, each normalized to 0…1:
/// headroom (min hourly/weekly), weekly headroom, reset proximity of the
/// 5-hour window, burn safety (slow consumption), cheaper plan first,
/// higher plan first, preferred-account affinity. `packed_score` zips them
/// with the weight tables below, so both sides must stay in this order.
const FACTOR_COUNT: usize = 7;

/// Weight of every factor per mode. `chaos` ignores the table and orders by
/// a deterministic per-account jitter, so a user who wants to spread load
/// without micro-managing gets a stable random rotation.
fn pack_weights(mode: &str) -> [f64; FACTOR_COUNT] {
    match mode {
        // Keep the current leader and only step aside when it actually runs
        // low: the minimal-surprise pack.
        "shipFast" => [0.6, 0.3, 0.2, 0.3, 0.0, 0.0, 0.8],
        // Spend the windows that are closest to their reset and the plans
        // that renew cheapest, and avoid hot burners.
        "costSaver" => [0.9, 0.5, 0.6, 0.7, 0.8, 0.0, 0.2],
        // Premium subscriptions first: the pack for users who route the
        // expensive accounts before the ones on cheaper renewals.
        "qualityFirst" => [0.4, 0.3, 0.2, 0.3, 0.0, 0.9, 0.3],
        // Longest-lasting combos first: big headroom, slow burn, no
        // preference churn.
        "reliabilityFirst" => [0.7, 0.6, 0.2, 0.8, 0.0, 0.0, 0.4],
        _ => [0.0; FACTOR_COUNT],
    }
}

fn quota_score(account: &Account) -> f64 {
    let hourly = account
        .quota
        .as_ref()
        .and_then(|q| q.hourly_remaining_percent)
        .unwrap_or(100.0);
    let weekly = account
        .quota
        .as_ref()
        .and_then(|q| q.weekly_remaining_percent)
        .unwrap_or(100.0);
    hourly.min(weekly)
}

fn plan_rank(account: &Account) -> i32 {
    let plan = account.plan_type.clone().unwrap_or_default().to_lowercase();
    match plan.as_str() {
        "free" => 0,
        "go" => 1,
        "plus" => 2,
        "prolite" => 3,
        "pro" => 4,
        "team" | "business" | "self_serve_business_usage_based" => 5,
        "enterprise" | "enterprise_cbp_automation" => 6,
        _ if plan.is_empty() => 0,
        _ => 2,
    }
}

fn expiry_unix(account: &Account) -> f64 {
    account
        .subscription_active_until
        .as_deref()
        .and_then(|raw| chrono::DateTime::parse_from_rfc3339(raw).ok())
        .map(|dt| dt.timestamp() as f64)
        .unwrap_or(f64::MAX)
}

/// Closeness of the next 5-hour reset: the closer it is, the more of the
/// window can still be spent before it evaporates. `0.0` when unknown.
fn reset_proximity(account: &Account, now: f64) -> f64 {
    let Some(reset_at) = account.quota.as_ref().and_then(|q| q.hourly_reset_at) else {
        return 0.0;
    };
    let hours_until = (reset_at - now) / 3600.0;
    if hours_until <= 0.0 {
        return 0.0;
    }
    (1.0 - (hours_until / 5.0).min(1.0)).max(0.0)
}

/// Deterministic 0…1 jitter from the account id: the chaos pack needs a
/// stable rotation that survives re-renders, not a new lottery per pass.
fn chaos_jitter(id: &str) -> f64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in id.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x1000_0000_01b3);
    }
    (hash >> 11) as f64 / (1u64 << 53) as f64
}

/// Hours left before the tighter of the two windows runs dry. `None` (idle
/// burn or nothing left) sorts as unbounded survival.
fn survival_hours(account: &Account, factors: Option<&BurnFactors>) -> f64 {
    let (hourly, weekly) = match factors {
        Some(factors) => (factors.hourly_headroom, factors.weekly_headroom),
        None => (quota_score(account), quota_score(account)),
    };
    let rate = factors
        .map(|f| burn_rate::dominant_rate(&f.rate))
        .unwrap_or(0.0);
    let hourly = burn_rate::hours_to_exhaustion(hourly, rate);
    let weekly = burn_rate::hours_to_exhaustion(weekly, rate);
    match (hourly, weekly) {
        (Some(a), Some(b)) => a.min(b),
        (Some(a), None) => a,
        (None, Some(b)) => b,
        (None, None) => f64::INFINITY,
    }
}

/// The weighted factors of the `scored` strategy. Weights are normalized by
/// their sum, so adding a factor to a pack never rescales the others.
fn packed_score(account: &Account, mode: &str, factors: Option<&BurnFactors>, now: f64) -> f64 {
    if mode == "chaos" {
        return chaos_jitter(&account.id);
    }
    let weights = pack_weights(mode);
    let burn_safety = factors
        .map(|f| 1.0 - (burn_rate::dominant_rate(&f.rate) / 10.0).min(1.0))
        .unwrap_or(1.0);
    let headroom = quota_score(account) / 100.0;
    let weekly = account
        .quota
        .as_ref()
        .and_then(|q| q.weekly_remaining_percent)
        .unwrap_or(100.0)
        / 100.0;
    let values = [
        headroom,
        weekly,
        reset_proximity(account, now),
        burn_safety,
        1.0 - f64::from(plan_rank(account)) / 6.0,
        f64::from(plan_rank(account)) / 6.0,
        if account.preferred_first.unwrap_or(false) {
            1.0
        } else {
            0.0
        },
    ];
    let total: f64 = weights.iter().sum();
    if total <= 0.0 {
        return headroom;
    }
    let score: f64 = values
        .iter()
        .zip(weights.iter())
        .map(|(value, weight)| value * weight)
        .sum();
    score / total
}

/// Burn factors for the given accounts from the quota history. Accounts
/// without samples fall back to their current quota readings and an idle
/// burn, which is exactly the honest reading of "no history yet".
pub fn burn_factors(accounts: &[Account]) -> HashMap<String, BurnFactors> {
    let history = crate::history::load();
    let now = chrono::Utc::now().timestamp() as f64;
    let mut map = HashMap::new();
    for account in accounts {
        let samples = history.samples.get(&account.id);
        let readings: Vec<burn_rate::Reading> = samples
            .map(|list| {
                list.iter()
                    .map(|sample| (sample.timestamp, sample.hourly_left, sample.weekly_left))
                    .collect()
            })
            .unwrap_or_default();
        let rate = burn_rate::from_history(&readings);
        let empty = readings.is_empty();
        let hourly = if empty {
            account
                .quota
                .as_ref()
                .and_then(|q| q.hourly_remaining_percent)
                .unwrap_or(100.0)
        } else {
            readings.last().and_then(|r| r.1).unwrap_or(100.0)
        };
        let weekly = if empty {
            account
                .quota
                .as_ref()
                .and_then(|q| q.weekly_remaining_percent)
                .unwrap_or(100.0)
        } else {
            readings.last().and_then(|r| r.2).unwrap_or(100.0)
        };
        // A stale last reading is worse than no reading: cap the age so a
        // long-gone spike does not pose as the current headroom.
        let fresh = readings
            .last()
            .map(|r| now - r.0 <= 24.0 * 3600.0)
            .unwrap_or(false);
        map.insert(
            account.id.clone(),
            BurnFactors {
                hourly_headroom: if fresh || empty { hourly } else { 100.0 },
                weekly_headroom: if fresh || empty { weekly } else { 100.0 },
                rate,
            },
        );
    }
    map
}

/// Orders accounts the way the gateway should try them, and returns the ids
/// that the planner paused (window exhausted or below the reserve).
/// Degenerate variant without burn data: `survivalFirst` and `scored` then
/// fall back to headroom-only ordering.
pub fn resolve(
    accounts: &[Account],
    strategy: &str,
    manual_order: &[String],
) -> (Vec<String>, Vec<String>) {
    resolve_scored(
        accounts,
        strategy,
        manual_order,
        "shipFast",
        &HashMap::new(),
    )
}

/// Full variant: `scoring_mode` selects the weight set of the `scored`
/// strategy, `burn` carries per-account burn factors (see [`burn_factors`]).
/// Callers that already touch the quota history should prefer this one, so
/// the previews match the real routing order.
pub fn resolve_scored(
    accounts: &[Account],
    strategy: &str,
    manual_order: &[String],
    scoring_mode: &str,
    burn: &HashMap<String, BurnFactors>,
) -> (Vec<String>, Vec<String>) {
    let now = chrono::Utc::now().timestamp() as f64;
    let mut manual_index: std::collections::HashMap<&str, usize> = std::collections::HashMap::new();
    for (index, id) in manual_order.iter().enumerate() {
        manual_index.entry(id.as_str()).or_insert(index);
    }

    let mut sorted: Vec<&Account> = accounts.iter().filter(|a| a.pool_enabled()).collect();
    sorted.sort_by(|lhs, rhs| {
        let group = |account: &Account| -> i32 {
            match (account.is_backup.unwrap_or(false), account.is_blocked()) {
                (false, false) => 0,
                (true, false) => 1,
                (false, true) => 2,
                (true, true) => 3,
            }
        };
        let left_group = group(lhs);
        let right_group = group(rhs);
        if left_group != right_group {
            return left_group.cmp(&right_group);
        }

        if strategy != "custom" {
            let left_preferred = if lhs.preferred_first.unwrap_or(false) {
                0
            } else {
                1
            };
            let right_preferred = if rhs.preferred_first.unwrap_or(false) {
                0
            } else {
                1
            };
            if left_preferred != right_preferred {
                return left_preferred.cmp(&right_preferred);
            }
        }

        match strategy {
            "custom" => {
                let left = manual_index
                    .get(lhs.id.as_str())
                    .copied()
                    .unwrap_or(usize::MAX);
                let right = manual_index
                    .get(rhs.id.as_str())
                    .copied()
                    .unwrap_or(usize::MAX);
                left.cmp(&right)
            }
            "quotaLowFirst" => quota_score(lhs)
                .partial_cmp(&quota_score(rhs))
                .unwrap_or(std::cmp::Ordering::Equal),
            "planHighFirst" => plan_rank(rhs).cmp(&plan_rank(lhs)),
            "planLowFirst" => plan_rank(lhs).cmp(&plan_rank(rhs)),
            "expirySoonFirst" => expiry_unix(lhs)
                .partial_cmp(&expiry_unix(rhs))
                .unwrap_or(std::cmp::Ordering::Equal),
            "survivalFirst" => survival_hours(rhs, burn.get(rhs.id.as_str()))
                .partial_cmp(&survival_hours(lhs, burn.get(lhs.id.as_str())))
                .unwrap_or(std::cmp::Ordering::Equal),
            "scored" => packed_score(rhs, scoring_mode, burn.get(rhs.id.as_str()), now)
                .partial_cmp(&packed_score(
                    lhs,
                    scoring_mode,
                    burn.get(lhs.id.as_str()),
                    now,
                ))
                .unwrap_or(std::cmp::Ordering::Equal),
            // auto, quotaHighFirst
            _ => quota_score(rhs)
                .partial_cmp(&quota_score(lhs))
                .unwrap_or(std::cmp::Ordering::Equal),
        }
    });

    let ordered_ids: Vec<String> = sorted.iter().map(|a| a.id.clone()).collect();
    let blocked_ids: Vec<String> = sorted
        .iter()
        .filter(|a| a.is_blocked())
        .map(|a| a.id.clone())
        .collect();
    (ordered_ids, blocked_ids)
}

/// Quota freshness helper. Passive gateway readings expire sooner than the
/// provider usage fallback because they only move while requests are flowing.
pub fn quota_is_fresh(account: &Account) -> bool {
    let Some(updated) = account.quota_updated_at else {
        return false;
    };
    let max_age = if account.quota_source.as_deref() == Some("gateway") {
        120.0
    } else {
        1800.0
    };
    let age = crate::vault::now_ref() - updated;
    (-5.0..=max_age).contains(&age)
}

pub fn _unused_reference() -> f64 {
    APPLE_REF_UNIX_OFFSET
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::vault::Account;

    fn rank(plan: &str) -> i32 {
        let account = Account {
            plan_type: Some(plan.to_string()),
            ..Default::default()
        };
        plan_rank(&account)
    }

    #[test]
    fn manual_exclusion_wins_over_every_strategy_and_role() {
        let disabled = Account {
            id: "disabled".into(),
            pool_enabled: Some(false),
            preferred_first: Some(true),
            ..Default::default()
        };
        let enabled = Account {
            id: "enabled".into(),
            ..Default::default()
        };
        for strategy in STRATEGIES {
            let (ordered, blocked) = resolve(
                &[disabled.clone(), enabled.clone()],
                strategy,
                &["disabled".into()],
            );
            assert_eq!(ordered, vec!["enabled"], "{strategy}");
            assert!(blocked.is_empty(), "manual exclusion is not a quota pause");
        }
        assert_eq!(resolve(&[disabled], "auto", &[]), (vec![], vec![]));
    }

    #[test]
    fn plan_rank_matches_macos_table() {
        assert_eq!(rank("free"), 0);
        assert_eq!(rank("go"), 1);
        assert_eq!(rank("plus"), 2);
        assert_eq!(rank("prolite"), 3);
        assert_eq!(rank("pro"), 4);
        assert_eq!(rank("team"), 5);
        assert_eq!(rank("business"), 5);
        assert_eq!(rank("enterprise"), 6);
        assert_eq!(rank(""), 0);
        assert_eq!(rank("unknown"), 2);
    }

    fn account(id: &str, hourly: f64, weekly: f64) -> Account {
        Account {
            id: id.into(),
            quota: Some(crate::vault::Quota {
                hourly_remaining_percent: Some(hourly),
                weekly_remaining_percent: Some(weekly),
                hourly_reset_at: None,
                ..Default::default()
            }),
            ..Default::default()
        }
    }

    fn burn(id: &str, hourly_headroom: f64, hourly_rate: f64) -> (String, BurnFactors) {
        (
            id.into(),
            BurnFactors {
                hourly_headroom,
                weekly_headroom: hourly_headroom,
                rate: crate::burn_rate::BurnRate {
                    hourly_per_hour: hourly_rate,
                    weekly_per_hour: hourly_rate,
                },
            },
        )
    }

    #[test]
    fn survival_first_puts_the_longest_living_account_first() {
        // Same headroom, different burn: the slow burner outlasts the other.
        let burn_map: HashMap<String, BurnFactors> =
            [burn("calm", 40.0, 2.0), burn("hot", 40.0, 20.0)]
                .into_iter()
                .collect();
        let (ordered, _) = resolve_scored(
            &[account("hot", 40.0, 40.0), account("calm", 40.0, 40.0)],
            "survivalFirst",
            &[],
            "shipFast",
            &burn_map,
        );
        assert_eq!(ordered, vec!["calm", "hot"]);
        // Without burn data the strategy degrades to headroom order.
        let (ordered, _) = resolve(
            &[account("hot", 40.0, 40.0), account("calm", 40.0, 40.0)],
            "survivalFirst",
            &[],
        );
        assert_eq!(
            ordered,
            vec!["hot", "calm"],
            "equal headroom keeps the input order"
        );
    }

    #[test]
    fn cost_saver_and_quality_first_disagree_about_plans() {
        let pro = Account {
            id: "pro".into(),
            plan_type: Some("pro".into()),
            ..account("pro", 60.0, 60.0)
        };
        let cheap = Account {
            id: "cheap".into(),
            plan_type: Some("free".into()),
            ..account("cheap", 60.0, 60.0)
        };
        let (ordered, _) = resolve_scored(
            &[pro.clone(), cheap.clone()],
            "scored",
            &[],
            "costSaver",
            &HashMap::new(),
        );
        assert_eq!(ordered, vec!["cheap", "pro"]);
        let (ordered, _) = resolve_scored(
            &[pro, cheap],
            "scored",
            &[],
            "qualityFirst",
            &HashMap::new(),
        );
        assert_eq!(ordered, vec!["pro", "cheap"]);
    }

    #[test]
    fn headroom_breaks_the_tie_between_equal_plans() {
        let low = account("low", 20.0, 20.0);
        let high = account("high", 90.0, 90.0);
        let (ordered, _) =
            resolve_scored(&[low, high], "scored", &[], "costSaver", &HashMap::new());
        assert_eq!(ordered, vec!["high", "low"]);
    }

    #[test]
    fn chaos_orders_deterministically_by_id() {
        let alpha = account("alpha", 30.0, 30.0);
        let beta = account("beta", 90.0, 90.0);
        let first = resolve_scored(
            &[alpha.clone(), beta.clone()],
            "scored",
            &[],
            "chaos",
            &HashMap::new(),
        )
        .0;
        let second = resolve_scored(&[alpha, beta], "scored", &[], "chaos", &HashMap::new()).0;
        assert_eq!(first, second, "the jitter must not re-roll between passes");
        assert_eq!(chaos_jitter("alpha"), chaos_jitter("alpha"));
        assert_ne!(chaos_jitter("alpha"), chaos_jitter("beta"));
    }

    #[test]
    fn scoring_modes_are_complete_for_the_ui() {
        for mode in SCORING_MODES {
            let weights = pack_weights(mode);
            let total: f64 = weights.iter().sum();
            if mode == "chaos" {
                assert_eq!(total, 0.0, "chaos orders by jitter only");
            } else {
                assert!(total > 0.0, "{mode} must weight something");
            }
        }
    }
}
