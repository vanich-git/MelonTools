//! Burn-rate: how fast an account drains its quota windows, derived from the
//! quota-history samples. The routing strategies rank accounts by what is
//! left; this module adds how fast the remainder moves and how long it will
//! last (`survivalFirst`, the burn factor of the `scored` strategy).

/// EMA factor over per-hour consumption rates, oldest sample first.
const EMA_ALPHA: f64 = 0.3;
/// Spans shorter than this are noise: two passive gateway readings seconds
/// apart would produce a wildly extrapolated rate.
const MIN_SPAN_SECONDS: f64 = 60.0;
/// A burn below this many points per hour counts as "not moving": the
/// window outlives any planning horizon, so exhaustion time is unbounded.
pub const IDLE_BURN: f64 = 0.25;

/// Consumption velocity per window, in remaining-percent points per hour.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct BurnRate {
    pub hourly_per_hour: f64,
    pub weekly_per_hour: f64,
}

/// Per-account factors the `scored` strategy and `survivalFirst` consume:
/// the burn rates plus the headroom they refer to, so a caller does not have
/// to recompute both from different sources.
#[derive(Clone, Debug, Default)]
pub struct BurnFactors {
    pub hourly_headroom: f64,
    pub weekly_headroom: f64,
    pub rate: BurnRate,
}

/// One history reading: `(unix_seconds, hourly_left, weekly_left)`.
pub type Reading = (f64, Option<f64>, Option<f64>);

/// Consumption rate over `(unix_seconds, remaining)` samples, oldest first.
/// A jump up is a window reset, not negative consumption, and is skipped;
/// every other delta contributes `points lost per hour of the span` to an
/// EMA, so one noisy pair cannot dominate a long quiet stretch.
fn drain_per_hour(samples: &[(f64, f64)]) -> f64 {
    let mut ema: Option<f64> = None;
    for pair in samples.windows(2) {
        let (start, start_left) = pair[0];
        let (end, end_left) = pair[1];
        let span = end - start;
        if span < MIN_SPAN_SECONDS {
            continue;
        }
        let consumed = start_left - end_left;
        if consumed <= 0.0 {
            continue;
        }
        let rate = consumed / span * 3600.0;
        ema = Some(match ema {
            Some(value) => value * (1.0 - EMA_ALPHA) + rate * EMA_ALPHA,
            None => rate,
        });
    }
    ema.unwrap_or(0.0)
}

/// Burn rates from one account's history readings, oldest first. Missing
/// readings (`None`) simply do not contribute; the chain continues across
/// them, because an upward jump would be skipped as a reset anyway.
pub fn from_history(readings: &[Reading]) -> BurnRate {
    let hourly: Vec<(f64, f64)> = readings
        .iter()
        .filter_map(|reading| reading.1.map(|left| (reading.0, left)))
        .collect();
    let weekly: Vec<(f64, f64)> = readings
        .iter()
        .filter_map(|reading| reading.2.map(|left| (reading.0, left)))
        .collect();
    BurnRate {
        hourly_per_hour: drain_per_hour(&hourly),
        weekly_per_hour: drain_per_hour(&weekly),
    }
}

/// Hours until the window runs dry at the given burn rate. `None` means the
/// account is effectively idle or already empty.
pub fn hours_to_exhaustion(headroom: f64, burn_per_hour: f64) -> Option<f64> {
    if burn_per_hour < IDLE_BURN || headroom <= 0.0 {
        return None;
    }
    Some(headroom / burn_per_hour)
}

/// The stronger of the two window burns, in points per hour.
pub fn dominant_rate(rate: &BurnRate) -> f64 {
    rate.hourly_per_hour.max(rate.weekly_per_hour)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quiet_history_yields_no_burn() {
        assert_eq!(drain_per_hour(&[(0.0, 90.0), (3600.0, 90.0)]), 0.0);
        assert_eq!(from_history(&[]), BurnRate::default());
    }

    #[test]
    fn steady_consumption_is_extrapolated_per_hour() {
        // One point per minute: 60 points per hour.
        let samples: Vec<(f64, f64)> = (0..=30)
            .map(|i| (i as f64 * 60.0, 90.0 - i as f64))
            .collect();
        let rate = drain_per_hour(&samples);
        assert!((rate - 60.0).abs() < 1.0, "rate = {rate}");
    }

    #[test]
    fn a_window_reset_is_not_consumption() {
        let samples = [(0.0, 90.0), (3600.0, 30.0), (7200.0, 95.0), (10800.0, 94.0)];
        let rate = drain_per_hour(&samples);
        // The reset jump contributes nothing; the EMA blends the pre-reset
        // 60/h with the post-reset 1/h (α = 0.3): 60·0.7 + 1·0.3 = 42.3.
        let expected = 60.0 * (1.0 - super::EMA_ALPHA) + 1.0 * super::EMA_ALPHA;
        assert!((rate - expected).abs() < 0.01, "rate = {rate}");
    }

    #[test]
    fn missing_readings_split_out_of_their_window() {
        let readings: Vec<Reading> = vec![
            (0.0, Some(80.0), None::<f64>),
            (600.0, Some(70.0), None::<f64>),
            (1200.0, Some(50.0), Some(90.0)),
            (1800.0, Some(30.0), Some(80.0)),
        ];
        let rate = from_history(&readings);
        assert!(rate.hourly_per_hour > 0.0);
        // Weekly chain: 10 points over 10 minutes = 60 points per hour.
        assert!(
            (rate.weekly_per_hour - 60.0).abs() < 1.0,
            "weekly = {}",
            rate.weekly_per_hour
        );
    }

    #[test]
    fn exhaustion_time_reflects_the_burn() {
        assert_eq!(
            hours_to_exhaustion(80.0, 0.1),
            None,
            "idle burn never runs dry"
        );
        assert_eq!(hours_to_exhaustion(0.0, 50.0), None, "nothing left to burn");
        let hours = hours_to_exhaustion(80.0, 20.0).unwrap();
        assert!((hours - 4.0).abs() < 1e-9);
        assert_eq!(
            dominant_rate(&BurnRate {
                hourly_per_hour: 3.0,
                weekly_per_hour: 7.0
            }),
            7.0
        );
    }
}
