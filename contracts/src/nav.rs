use crate::types::{DataKey, Error, NavSnapshot, Portfolio, DEFAULT_ASSET_DECIMALS};
use soroban_sdk::{symbol_short, Address, Env, Map, Symbol, Vec};
use crate::reflector::ReflectorClient;
use crate::portfolio::checked_balance_to_value;

pub const MAX_NAV_SNAPSHOTS: u32 = 100;

/// Computes the on-chain NAV in integer USD units with `USD_AMOUNT_DECIMALS`
/// (7) decimals.
///
/// Each non-zero balance contributes
/// `balance * price / 10^(USD_AMOUNT_DECIMALS + asset_decimals)` using checked
/// `i128` arithmetic and truncation toward zero. Zero-balance assets contribute
/// zero and do not require a price. A non-zero balance with no validated oracle
/// price returns `Error::MissingPrice`.
pub fn calculate_nav_value(
    env: &Env,
    balances: &Map<Address, i128>,
    asset_decimals: &Map<Address, u32>,
    reflector_client: &ReflectorClient,
) -> Result<i128, Error> {
    let mut total_value = 0i128;

    for (asset, balance) in balances.iter() {
        if balance == 0 {
            continue;
        }

        let decimals = asset_decimals
            .get(asset.clone())
            .unwrap_or(DEFAULT_ASSET_DECIMALS);
        let price_data = crate::oracle::get_validated_price(env, &asset, reflector_client)
            .ok_or(Error::MissingPrice)?;
        let value = checked_balance_to_value(balance, price_data.price, decimals)?;
        total_value = total_value
            .checked_add(value)
            .ok_or(Error::ArithmeticOverflow)?;
    }

    Ok(total_value)
}

pub fn snapshot_nav(env: &Env, portfolio_id: u64) -> Result<NavSnapshot, Error> {
    // Portfolios are persisted under the V2 (strategy-aware) key; fall back to
    // the legacy key for portfolios created by older contract versions.
    let portfolio: Portfolio = if let Some(p) = env
        .storage()
        .persistent()
        .get(&DataKey::PortfolioV2(portfolio_id))
    {
        p
    } else {
        env.storage()
            .persistent()
            .get(&DataKey::Portfolio(portfolio_id))
            .ok_or(Error::PortfolioNotFound)?
    };

    let reflector_address = env
        .storage()
        .instance()
        .get(&DataKey::ReflectorAddress)
        .ok_or(Error::StaleData)?;
    let reflector_client = ReflectorClient::new(env, &reflector_address);

    let total_value = calculate_nav_value(
        env,
        &portfolio.current_balances,
        &portfolio.asset_decimals,
        &reflector_client,
    )?;

    let snapshot = NavSnapshot {
        usd_nav: total_value,
        sequence: env.ledger().sequence(),
        timestamp: env.ledger().timestamp(),
    };

    save_nav_snapshot(env, portfolio_id, &snapshot)?;

    Ok(snapshot)
}

pub fn save_nav_snapshot(env: &Env, portfolio_id: u64, snapshot: &NavSnapshot) -> Result<(), Error> {
    let key = DataKey::NavHistory(portfolio_id);
    let mut history: Vec<NavSnapshot> = env
        .storage()
        .persistent()
        .get(&key)
        .unwrap_or_else(|| Vec::new(env));

    history.push_back(snapshot.clone());

    if history.len() > MAX_NAV_SNAPSHOTS {
        history = history.slice(1..history.len());
    }

    env.storage().persistent().set(&key, &history);

    env.events().publish(
        (
            symbol_short!("portfolio"),
            Symbol::new(env, "nav_snapshot"),
        ),
        (portfolio_id, snapshot.usd_nav, snapshot.sequence, snapshot.timestamp),
    );

    Ok(())
}

pub fn get_nav_history(env: &Env, portfolio_id: u64, limit: u32) -> Result<Vec<NavSnapshot>, Error> {
    // Portfolios are persisted under the V2 (strategy-aware) key; also accept
    // the legacy key for portfolios created by older contract versions.
    let has_v2 = env.storage().persistent().has(&DataKey::PortfolioV2(portfolio_id));
    let has_legacy = env.storage().persistent().has(&DataKey::Portfolio(portfolio_id));
    if !has_v2 && !has_legacy {
        return Err(Error::PortfolioNotFound);
    }

    let key = DataKey::NavHistory(portfolio_id);
    let history: Vec<NavSnapshot> = env
        .storage()
        .persistent()
        .get(&key)
        .unwrap_or_else(|| Vec::new(env));

    let len = history.len();
    if len <= limit {
        Ok(history)
    } else {
        Ok(history.slice((len - limit)..len))
    }
}
