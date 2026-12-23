use soroban_sdk::{contractclient, contracttype, Address, Env, Symbol, Vec};

/// Maximum age accepted for Reflector price data during rebalance.
pub const REFLECTOR_PRICE_MAX_AGE_SECONDS: u64 = 3600;

#[contractclient(name = "ReflectorClient")]
pub trait ReflectorContract {
    fn base(env: Env) -> Asset;
    fn assets(env: Env) -> Vec<Asset>;
    fn decimals(env: Env) -> u32;
    fn lastprice(env: Env, asset: Asset) -> Option<PriceData>;
    fn twap(env: Env, asset: Asset, records: u32) -> Option<i128>;
}

#[contracttype]
#[derive(Debug, Clone, Eq, PartialEq, Ord, PartialOrd)]
pub enum Asset {
    Stellar(Address),
    Other(Symbol),
}

#[contracttype]
#[derive(Debug, Clone, Eq, PartialEq, Ord, PartialOrd)]
pub struct PriceData {
    pub price: i128,
    pub timestamp: u64,
}

impl PriceData {
    
    pub fn to_decimal_price(&self, decimals: u32) -> i128 {
        // Use integer arithmetic instead of float
        let divisor = 10_i128.pow(decimals);
        self.price / divisor
    }

    /// Check if price data is stale (older than specified seconds)
    pub fn is_stale(&self, current_timestamp: u64, max_age_seconds: u64) -> bool {
        current_timestamp.saturating_sub(self.timestamp) > max_age_seconds
    }
}

impl Asset {
    pub fn xlm(env: &Env) -> Self {
        Asset::Other(Symbol::new(env, "XLM"))
    }

    pub fn usdc(env: &Env) -> Self {
        Asset::Other(Symbol::new(env, "USDC"))
    }

    pub fn btc(env: &Env) -> Self {
        Asset::Other(Symbol::new(env, "BTC"))
    }
}

/// Emit a `("reflector", "decoded")` event for an oracle quote accepted for a
/// committed outcome.
///
/// Topics: `("reflector", "decoded")`.
///
/// Payload: `(portfolio_id: u64, asset: Address, source: Address, ledger: u32,
/// accepted_price: i128, price_timestamp: u64)`.
///
/// `source` is the configured Reflector contract address, `ledger` is the
/// ledger sequence at acceptance, `accepted_price` is the price after oracle
/// validation, and `price_timestamp` is the quote timestamp from Reflector.
///
/// Ordering and atomicity: emitted once per accepted asset quote, in ascending
/// asset-address order, only after the outcome is committed to storage. Failed
/// or rejected invocations emit no decoded event.
pub fn emit_price_decoded(
    env: &Env,
    portfolio_id: u64,
    asset: Address,
    source: Address,
    ledger: u32,
    accepted_price: i128,
    price_timestamp: u64,
) {
    env.events().publish(
        (Symbol::new(env, "reflector"), Symbol::new(env, "decoded")),
        (
            portfolio_id,
            asset,
            source,
            ledger,
            accepted_price,
            price_timestamp,
        ),
    );
}
