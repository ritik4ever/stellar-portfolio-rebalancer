pub mod dca;

use crate::types::*;

/// Validate strategy parameters before any storage write.
///
/// - `Threshold` accepts the default/unused configuration fields.
/// - `Periodic` requires a non-zero `interval_seconds`.
/// - `Volatility` requires `volatility_threshold_bps` in `1..=10_000`.
/// - `Custom` requires a non-zero `min_interval_seconds`.
///
/// Validation is pure and must run before portfolio state, counters, balances,
/// or external calls are touched so a rejected strategy leaves storage valid
/// and preserves funds.
pub fn validate_strategy(strategy: &StrategyType, config: &StrategyConfig) -> Result<(), Error> {
    match strategy {
        StrategyType::Threshold => Ok(()),
        StrategyType::Periodic => {
            if config.interval_seconds == 0 {
                return Err(Error::InvalidCooldown);
            }
            Ok(())
        }
        StrategyType::Volatility => {
            if config.volatility_threshold_bps == 0
                || config.volatility_threshold_bps > ALLOCATION_DENOMINATOR
            {
                return Err(Error::InvalidThreshold);
            }
            Ok(())
        }
        StrategyType::Custom => {
            if config.min_interval_seconds == 0 {
                return Err(Error::InvalidCooldown);
            }
            Ok(())
        }
    }
}
