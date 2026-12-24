use crate::types::*;
use soroban_sdk::{symbol_short, xdr::ToXdr, Address, Env, Map, Symbol, Vec};

/// Validates that target allocations strictly satisfy the target-weight invariant:
/// 1. The allocations map is non-empty.
/// 2. Each individual asset allocation satisfies the bounds:
///    `MIN_TARGET_WEIGHT_BPS` (1 bps / 0.01%) <= weight <= `MAX_TARGET_WEIGHT_BPS` (10,000 bps / 100.00%).
///    Allocations of 0 bps are rejected with `Error::InvalidAllocation`.
/// 3. The sum of all asset weights strictly equals `TARGET_WEIGHT_SUM_BPS` (10,000 bps / 100.00%).
pub fn validate_allocations(allocations: &Map<Address, u32>) -> bool {
    if allocations.is_empty() {
        return false;
    }

    let mut total = 0u32;
    for (_, percentage) in allocations.iter() {
        if percentage < MIN_TARGET_WEIGHT_BPS || percentage > MAX_TARGET_WEIGHT_BPS {
            return false;
        }
        total = match total.checked_add(percentage) {
            Some(next_total) => next_total,
            None => return false,
        };
    }
    total == TARGET_WEIGHT_SUM_BPS
}

/// Legacy seven-decimal helper retained for the fuzz harness.
/// Contract valuation paths should use `checked_balance_to_value`.
pub fn balance_to_value(balance: i128, price: i128) -> i128 {
    (balance * price) / 10i128.pow(REFLECTOR_PRICE_DECIMALS)
}

/// Legacy seven-decimal helper retained for the fuzz harness.
/// Contract rebalance paths should use `checked_value_to_balance`.
pub fn value_to_balance(value: i128, price: i128, _asset_decimals: u32) -> i128 {
    if price == 0 {
        return 0;
    }
    (value * 10i128.pow(REFLECTOR_PRICE_DECIMALS)) / price
}

pub fn checked_balance_to_value(
    balance: i128,
    price: i128,
    asset_decimals: u32,
) -> Result<i128, Error> {
    if price <= 0 {
        return Err(Error::InvalidPrice);
    }

    let scale = conversion_scale(asset_decimals)?;
    balance
        .checked_mul(price)
        .ok_or(Error::ArithmeticOverflow)?
        .checked_div(scale)
        .ok_or(Error::ArithmeticOverflow)
}

pub fn checked_value_to_balance(
    value: i128,
    price: i128,
    asset_decimals: u32,
) -> Result<i128, Error> {
    if price <= 0 {
        return Err(Error::InvalidPrice);
    }

    let scale = conversion_scale(asset_decimals)?;
    value
        .checked_mul(scale)
        .ok_or(Error::ArithmeticOverflow)?
        .checked_div(price)
        .ok_or(Error::ArithmeticOverflow)
}

fn conversion_scale(asset_decimals: u32) -> Result<i128, Error> {
    if asset_decimals > MAX_ASSET_DECIMALS {
        return Err(Error::InvalidAssetDecimals);
    }

    10i128
        .checked_pow(USD_AMOUNT_DECIMALS + asset_decimals)
        .ok_or(Error::ArithmeticOverflow)
}

pub fn calculate_portfolio_value(
    env: &Env,
    balances: &Map<Address, i128>,
    asset_decimals: &Map<Address, u32>,
    reflector_client: &crate::reflector::ReflectorClient,
) -> Result<i128, Error> {
    let mut total_value = 0i128;
    let _current_time = env.ledger().timestamp();

    for (asset, balance) in balances.iter() {
        let decimals = asset_decimals
            .get(asset.clone())
            .unwrap_or(DEFAULT_ASSET_DECIMALS);
        if let Some(price_data) =
            crate::oracle::get_validated_price(env, &asset, reflector_client)
        {
            let value = checked_balance_to_value(balance, price_data.price, decimals)?;
            total_value = total_value
                .checked_add(value)
                .ok_or(Error::ArithmeticOverflow)?;
        } else if balance != 0 {
            // Skipping a held asset would understate the total, down to 0.
            return Err(Error::MissingPrice);
        }
    }

    Ok(total_value)
}

pub fn calculate_rebalance_trades(
    env: &Env,
    portfolio: &Portfolio,
    current_prices: &Map<Address, i128>,
) -> Map<Address, i128> {
    let mut trades = Map::new(env);
    let total_value = portfolio.total_value;

    for (asset, target_percentage) in portfolio.target_allocations.iter() {
        let current_balance = portfolio.current_balances.get(asset.clone()).unwrap_or(0);
        let target_value =
            (total_value * target_percentage as i128) / ALLOCATION_DENOMINATOR as i128;
        let asset_decimals = asset_decimals_for(portfolio, asset.clone());

        if let Some(price) = current_prices.get(asset.clone()) {
            let target_balance = value_to_balance(target_value, price, asset_decimals);
            let trade_amount = target_balance - current_balance;

            if trade_amount.abs() > MIN_TRADE_AMOUNT_STROOPS {
                trades.set(asset, trade_amount);
            }
        }
    }

    trades
}

pub fn build_rebalance_preview(
    env: &Env,
    portfolio: &Portfolio,
    reflector_client: &crate::reflector::ReflectorClient,
) -> Result<RebalancePreview, Error> {
    build_rebalance_preview_with_quotes(env, portfolio, reflector_client)
        .map(|(preview, _)| preview)
}

/// Builds the rebalance preview and returns the validated quotes accepted for
/// each target-allocation asset.
pub fn build_rebalance_preview_with_quotes(
    env: &Env,
    portfolio: &Portfolio,
    reflector_client: &crate::reflector::ReflectorClient,
) -> Result<(RebalancePreview, Map<Address, crate::reflector::PriceData>), Error> {
    let current_time = env.ledger().timestamp();
    let mut candidate_trades = Map::new(env);
    let mut skipped_assets = Vec::new(env);
    let mut skip_reasons = Map::new(env);
    let mut threshold_decisions = Map::new(env);
    let mut rebalance_needed = false;
    let mut accepted_quotes: Map<Address, crate::reflector::PriceData> = Map::new(env);

    let total_value = match calculate_portfolio_value(
        env,
        &portfolio.current_balances,
        &portfolio.asset_decimals,
        reflector_client,
    ) {
        Ok(value) if value > 0 => value,
        Ok(_) => {
            return Ok((
                RebalancePreview {
                    candidate_trades,
                    skipped_assets,
                    skip_reasons,
                    threshold_decisions,
                    rebalance_needed: false,
                    total_value: 0,
                },
                accepted_quotes,
            ));
        }
        Err(error) => return Err(error),
    };

    let mut current_prices = Map::new(env);
    for (asset, _) in portfolio.target_allocations.iter() {
        if let Some(price_data) =
            crate::oracle::get_validated_price(env, &asset, reflector_client)
        {
            if price_data.is_stale(current_time, crate::reflector::REFLECTOR_PRICE_MAX_AGE_SECONDS) {
                skipped_assets.push_back(asset.clone());
                skip_reasons.set(asset.clone(), AssetSkipReason::StalePrice);
                continue;
            }
            current_prices.set(asset.clone(), price_data.price);
            accepted_quotes.set(asset.clone(), price_data);
        } else {
            skipped_assets.push_back(asset.clone());
            skip_reasons.set(asset.clone(), AssetSkipReason::MissingPrice);
        }
    }

    for (asset, target_percent) in portfolio.target_allocations.iter() {
        if skip_reasons.contains_key(asset.clone()) {
            continue;
        }

        let price = current_prices.get(asset.clone()).unwrap();
        let current_balance = portfolio.current_balances.get(asset.clone()).unwrap_or(0);
        let current_asset_value = checked_balance_to_value(
            current_balance,
            price,
            asset_decimals_for(portfolio, asset.clone()),
        )?;
        let current_percent_u32 =
            (current_asset_value
                .checked_mul(ALLOCATION_DENOMINATOR as i128)
                .ok_or(Error::ArithmeticOverflow)?
                / total_value) as u32;
        let drift = if current_percent_u32 >= target_percent {
            current_percent_u32 - target_percent
        } else {
            target_percent - current_percent_u32
        };
        let exceeds_threshold =
            drift > portfolio.rebalance_threshold * (ALLOCATION_DENOMINATOR / 100);
        if exceeds_threshold {
            rebalance_needed = true;
        }

        threshold_decisions.set(
            asset.clone(),
            ThresholdDecision {
                current_percent: current_percent_u32,
                target_percent,
                drift,
                exceeds_threshold,
            },
        );

        let target_value = total_value
            .checked_mul(target_percent as i128)
            .ok_or(Error::ArithmeticOverflow)?
            / ALLOCATION_DENOMINATOR as i128;
        let ad = asset_decimals_for(portfolio, asset.clone());
        let target_balance = checked_value_to_balance(target_value, price, ad)?;
        let trade_amount = target_balance
            .checked_sub(current_balance)
            .ok_or(Error::ArithmeticOverflow)?;

        if trade_amount.abs() <= MIN_TRADE_AMOUNT_STROOPS {
            skipped_assets.push_back(asset.clone());
            skip_reasons.set(asset.clone(), AssetSkipReason::BelowMinTrade);
        } else if !exceeds_threshold {
            skipped_assets.push_back(asset.clone());
            skip_reasons.set(asset.clone(), AssetSkipReason::WithinThreshold);
        } else {
            candidate_trades.set(asset.clone(), trade_amount);
        }
    }

    Ok((
        RebalancePreview {
            candidate_trades,
            skipped_assets,
            skip_reasons,
            threshold_decisions,
            rebalance_needed,
            total_value,
        },
        accepted_quotes,
    ))
}

pub fn asset_decimals_for(portfolio: &Portfolio, asset: Address) -> u32 {
    portfolio
        .asset_decimals
        .get(asset)
        .unwrap_or(DEFAULT_ASSET_DECIMALS)
}

pub fn check_portfolio_invariants(portfolio: &Portfolio) -> Result<(), Error> {
    if !portfolio.is_active {
        return Ok(());
    }
    if !validate_allocations(&portfolio.target_allocations) {
        return Err(Error::InvariantViolation);
    }
    Ok(())
}

pub fn portfolio_has_positive_balance(portfolio: &Portfolio) -> bool {
    for (_, balance) in portfolio.current_balances.iter() {
        if balance > 0 {
            return true;
        }
    }
    false
}

pub fn estimate_portfolio_storage_footprint(
    env: &Env,
    _portfolio_id: u64,
    portfolio: &Portfolio,
) -> u32 {
    let xdr = portfolio.clone().to_xdr(env);
    xdr.len() as u32
}

#[cfg(test)]
static OVERRIDE_STORAGE_LIMIT: core::sync::atomic::AtomicU32 =
    core::sync::atomic::AtomicU32::new(0);
#[cfg(test)]
static OVERRIDE_STORAGE_LIMIT_ACTIVE: core::sync::atomic::AtomicBool =
    core::sync::atomic::AtomicBool::new(false);

#[cfg(test)]
pub fn set_portfolio_storage_limit_for_tests(limit: Option<u32>) {
    use core::sync::atomic::Ordering;
    match limit {
        Some(v) => {
            OVERRIDE_STORAGE_LIMIT.store(v, Ordering::SeqCst);
            OVERRIDE_STORAGE_LIMIT_ACTIVE.store(true, Ordering::SeqCst);
        }
        None => {
            OVERRIDE_STORAGE_LIMIT_ACTIVE.store(false, Ordering::SeqCst);
        }
    }
}

pub fn validate_portfolio_storage_footprint(
    env: &Env,
    portfolio_id: u64,
    portfolio: &Portfolio,
) -> Result<u32, Error> {
    let estimate = estimate_portfolio_storage_footprint(env, portfolio_id, portfolio);
    #[cfg(test)]
    {
        use core::sync::atomic::Ordering;
        if OVERRIDE_STORAGE_LIMIT_ACTIVE.load(Ordering::SeqCst) {
            let limit = OVERRIDE_STORAGE_LIMIT.load(Ordering::SeqCst);
            if estimate > limit {
                return Err(Error::PortfolioStorageFootprintTooLarge);
            }
            return Ok(estimate);
        }
    }
    if estimate > MAX_PORTFOLIO_STORAGE_BYTES {
        return Err(Error::PortfolioStorageFootprintTooLarge);
    }
    Ok(estimate)
}

pub fn emit_portfolio_created(
    env: &Env,
    portfolio_id: u64,
    user: Address,
    rebalance_threshold: u32,
) {
    env.events().publish(
        (symbol_short!("portfolio"), symbol_short!("created")),
        (portfolio_id, user, rebalance_threshold),
    );
}

pub fn emit_portfolio_deposit(env: &Env, portfolio_id: u64, asset: Address, amount: i128) {
    env.events().publish(
        (symbol_short!("portfolio"), symbol_short!("deposit")),
        (portfolio_id, asset, amount),
    );
}

pub fn emit_portfolio_withdraw(env: &Env, portfolio_id: u64, asset: Address, amount: i128) {
    env.events().publish(
        (symbol_short!("portfolio"), symbol_short!("withdraw")),
        (portfolio_id, asset, amount),
    );
}

pub fn emit_portfolio_rebalanced(env: &Env, portfolio_id: u64, timestamp: u64) {
    env.events().publish(
        (symbol_short!("portfolio"), Symbol::new(env, "rebalanced")),
        (portfolio_id, timestamp),
    );
}

/// Emits a `("portfolio", "alloc_upd")` event when target allocations are updated.
///
/// Payload: `(portfolio_id: u64, old_allocations: Map<Address, u32>, new_allocations: Map<Address, u32>)`.
/// Emitted once after the updated allocations are committed to persistent storage.
pub fn emit_allocation_updated(
    env: &Env,
    portfolio_id: u64,
    old_allocations: Map<Address, u32>,
    new_allocations: Map<Address, u32>,
) {
    env.events().publish(
        (symbol_short!("portfolio"), Symbol::new(env, "alloc_upd")),
        (portfolio_id, old_allocations, new_allocations),
    );
}

/// Emits the canonical detailed event once a rebalance's state has been committed.
/// `trades` contains the signed committed delta for each asset, keyed by asset address.
pub fn emit_rebalance_committed(
    env: &Env,
    portfolio_id: u64,
    timestamp: u64,
    trades: &Map<Address, i128>,
    resulting_balances: &Map<Address, i128>,
    total_fee_paid: i128,
) {
    env.events().publish(
        (
            symbol_short!("portfolio"),
            Symbol::new(env, "rebalance_committed"),
        ),
        (
            portfolio_id,
            timestamp,
            trades.clone(),
            resulting_balances.clone(),
            total_fee_paid,
        ),
    );
}

pub fn emit_cooldown_override(env: &Env, portfolio_id: u64, admin: Address, timestamp: u64) {
    env.events().publish(
        (
            symbol_short!("portfolio"),
            Symbol::new(env, "cooldown_override"),
        ),
        (portfolio_id, admin, timestamp),
    );
}

pub fn emit_dca_executed(env: &Env, portfolio_id: u64, amount: i128, purchases: Map<Address, i128>, timestamp: u64) {
    env.events().publish(
        (
            symbol_short!("portfolio"),
            Symbol::new(env, "dca_executed"),
        ),
        (portfolio_id, amount, purchases, timestamp),
    );
}

pub fn validate_slippage_policy_version(version: u32) -> bool {
    version == CURRENT_SLIPPAGE_POLICY_VERSION
}

#[cfg(test)]
mod rebalance_event_tests {
    use super::*;
    use soroban_sdk::{testutils::{Address as _, Events}, TryFromVal, Val};

    #[test]
    fn committed_event_contains_portfolio_and_signed_trade_amount_once() {
        let env = Env::default();
        let contract_id = env.register_contract(None, crate::PortfolioRebalancer);
        let asset = Address::generate(&env);
        let mut trades = Map::new(&env);
        trades.set(asset.clone(), -25i128);
        let mut resulting_balances = Map::new(&env);
        resulting_balances.set(asset.clone(), 75i128);

        let contract_events = env.as_contract(&contract_id, || {
            emit_rebalance_committed(&env, 17, 1234, &trades, &resulting_balances, 2);
            env.events().all()
        });
        let events = contract_events.events();
        assert_eq!(events.len(), 1);
        let event = events.get(0).unwrap();
        let body = match &event.body {
            soroban_sdk::xdr::ContractEventBody::V0(v0) => v0,
            _ => unreachable!("only V0 contract events are emitted"),
        };
        let mut topics: Vec<Symbol> = Vec::new(&env);
        for scval in body.topics.iter() {
            let val = Val::try_from_val(&env, scval).unwrap();
            topics.push_back(Symbol::try_from_val(&env, &val).unwrap());
        }
        let expected_topics = soroban_sdk::vec![
            &env,
            Symbol::new(&env, "portfolio"),
            Symbol::new(&env, "rebalance_committed"),
        ];
        assert_eq!(topics, expected_topics);

        let data_val = Val::try_from_val(&env, &body.data).unwrap();
        let data: (u64, u64, Map<Address, i128>, Map<Address, i128>, i128) =
            TryFromVal::try_from_val(&env, &data_val).unwrap();
        assert_eq!(data, (17u64, 1234u64, trades, resulting_balances, 2i128));
    }
}
