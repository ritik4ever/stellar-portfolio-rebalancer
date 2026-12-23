#![no_std]
#[cfg(test)]
extern crate std;

use soroban_sdk::{
    contract, contractimpl, symbol_short, token, Address, BytesN, Env, Map, String, Symbol, Vec,
};
use soroban_sdk::token::Client as TokenClient;

mod circuit_breaker;
mod events;
mod nav;
mod oracle;
mod portfolio;
mod portfolio_ops;
mod reflector;
mod slippage;
mod stop_loss;
mod strategies;
mod templates;
mod upgrade;
#[cfg(test)]
mod test;
#[cfg(all(test, feature = "testutils"))]
mod property_tests;
mod types;

pub use oracle::*;
use strategies::dca;
pub use reflector::*;
pub use types::*;
pub use events::emit_dca_executed;
pub use strategies::*;

#[contract]
pub struct PortfolioRebalancer;

fn guard_ledger_timestamp(env: &Env) -> u64 {
    let current = current_ledger_timestamp(env);

    env.storage()
        .instance()
        .set(&DataKey::LastTimestamp, &current);
    current
}

fn current_ledger_timestamp(env: &Env) -> u64 {
    let current = env.ledger().timestamp();
    let last: Option<u64> = env.storage().instance().get(&DataKey::LastTimestamp);

    if let Some(last_ts) = last {
        if current < last_ts {
            panic!("Timestamp drift: time moved backward");
        }
        if current > last_ts.saturating_add(MAX_TIMESTAMP_DRIFT_SECONDS) {
            panic!("Timestamp drift: too far in the future");
        }
    }

    current
}

#[contractimpl]
impl PortfolioRebalancer {
    
    pub fn initialize(env: Env, admin: Address, reflector_address: Address) -> Result<(), Error> {
        if env.storage().instance().has(&DataKey::Initialized) {
            return Err(Error::AlreadyInitialized);
        }

        // The address that becomes the contract admin must authorize the
        // initialization. Otherwise any caller could choose the admin and the
        // oracle source that protect all subsequent privileged operations.
        admin.require_auth();

        
        let reflector_client = ReflectorClient::new(&env, &reflector_address);
        match reflector_client.try_base() {
            Ok(Ok(_asset)) => {}
            _ => return Err(Error::InvalidOracleAddress),
        }

        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage()
            .instance()
            .set(&DataKey::ReflectorAddress, &reflector_address);
        env.storage()
            .instance()
            .set(&DataKey::EmergencyStop, &false);
        env.storage().instance().set(&DataKey::Initialized, &true);
        
        env.storage()
            .instance()
            .set(&DataKey::SchemaVersion, &CURRENT_STORAGE_SCHEMA_VERSION);
        Ok(())
    }

    
    pub fn storage_schema_version(env: Env) -> u32 {
        upgrade::current_schema_version(&env)
    }

    pub fn get_admin(env: Env) -> Address {
        env.storage().instance().get(&DataKey::Admin).unwrap()
    }

    
    pub fn propose_admin(env: Env, new_admin: Address) -> Result<(), Error> {
        let admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        admin.require_auth();

        if new_admin == admin {
            return Err(Error::InvalidAdminProposal);
        }

        env.storage()
            .instance()
            .set(&DataKey::PendingAdmin, &new_admin);
        events::emit_admin_proposed(&env, &admin, &new_admin);
        Ok(())
    }

    
    pub fn accept_admin(env: Env) -> Result<(), Error> {
        let pending_admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::PendingAdmin)
            .ok_or(Error::NoPendingAdmin)?;
        pending_admin.require_auth();

        let previous_admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        env.storage().instance().set(&DataKey::Admin, &pending_admin);
        env.storage().instance().remove(&DataKey::PendingAdmin);

        events::emit_admin_transferred(&env, &previous_admin, &pending_admin);
        Ok(())
    }

    
    pub fn get_pending_admin(env: Env) -> Option<Address> {
        env.storage().instance().get(&DataKey::PendingAdmin)
    }

    pub fn create_portfolio(
        env: Env,
        user: Address,
        target_allocations: Map<Address, u32>,
        asset_decimals: Map<Address, u32>,
        rebalance_threshold: u32,
        slippage_tolerance: u32,
        slippage_policy_version: u32,
    ) -> Result<u64, Error> {
        Self::create_portfolio_with_strategy(
            env,
            user,
            target_allocations,
            asset_decimals,
            rebalance_threshold,
            slippage_tolerance,
            slippage_policy_version,
            StrategyType::Threshold,
            StrategyConfig::default(),
        )
    }

    
    pub fn create_portfolio_with_strategy(
        env: Env,
        user: Address,
        target_allocations: Map<Address, u32>,
        asset_decimals: Map<Address, u32>,
        rebalance_threshold: u32,
        slippage_tolerance: u32,
        slippage_policy_version: u32,
        strategy: StrategyType,
        strategy_config: StrategyConfig,
    ) -> Result<u64, Error> {
        user.require_auth();
        Self::create_portfolio_internal(
            &env,
            user,
            target_allocations,
            asset_decimals,
            rebalance_threshold,
            slippage_tolerance,
            slippage_policy_version,
            strategy,
            strategy_config,
        )
    }

   
    pub fn create_template(
        env: Env,
        name: String,
        allocations: Map<Address, u32>,
    ) -> Result<(), Error> {
        templates::create_template(&env, name, allocations)
    }

    /// Admin-only: change the allocations of an existing named template.
    pub fn update_template(
        env: Env,
        name: String,
        allocations: Map<Address, u32>,
    ) -> Result<(), Error> {
        templates::update_template(&env, name, allocations)
    }

    /// Public view: fetch a template's stored target allocations, if any.
    pub fn get_template(env: Env, name: String) -> Option<Map<Address, u32>> {
        templates::get_template(&env, name)
    }

    /// Public view: list the names of all known templates.
    pub fn list_templates(env: Env) -> Vec<String> {
        templates::list_templates(&env)
    }

    /// Create a portfolio using the allocations stored under a named
    /// template, instead of passing `target_allocations` explicitly.
    pub fn create_portfolio_from_template(
        env: Env,
        user: Address,
        template_name: String,
        asset_decimals: Map<Address, u32>,
        rebalance_threshold: u32,
        slippage_tolerance: u32,
        slippage_policy_version: u32,
    ) -> Result<u64, Error> {
        user.require_auth();

        let target_allocations = templates::get_template(&env, template_name)
            .ok_or(Error::TemplateNotFound)?;

        Self::create_portfolio_internal(
            &env,
            user,
            target_allocations,
            asset_decimals,
            rebalance_threshold,
            slippage_tolerance,
            slippage_policy_version,
            StrategyType::Threshold,
            StrategyConfig::default(),
        )
    }

    fn create_portfolio_internal(
        env: &Env,
        user: Address,
        target_allocations: Map<Address, u32>,
        asset_decimals: Map<Address, u32>,
        rebalance_threshold: u32,
        slippage_tolerance: u32,
        slippage_policy_version: u32,
        strategy: StrategyType,
        strategy_config: StrategyConfig,
    ) -> Result<u64, Error> {
        strategies::validate_strategy(&strategy, &strategy_config)?;

        if !portfolio::validate_allocations(&target_allocations) {
            return Err(Error::InvalidAllocation);
        }
        if !validate_asset_decimals(&target_allocations, &asset_decimals) {
            return Err(Error::InvalidAssetDecimals);
        }
        let user_count: u32 = env
            .storage()
            .persistent()
            .get(&DataKey::UserPortfolioCount(user.clone()))
            .unwrap_or(0);
        let max_portfolios = Self::max_portfolios_per_user(env.clone());
        if user_count >= max_portfolios {
            return Err(Error::TooManyPortfolios);
        }
        let max_assets = Self::max_portfolio_assets(env.clone());
        if target_allocations.len() > max_assets {
            return Err(Error::TooManyAssets);
        }
        if !(MIN_REBALANCE_THRESHOLD..=MAX_REBALANCE_THRESHOLD).contains(&rebalance_threshold) {
            return Err(Error::InvalidThreshold);
        }

        if !(MIN_SLIPPAGE_TOLERANCE_BPS..=MAX_SLIPPAGE_TOLERANCE_BPS).contains(&slippage_tolerance) {
            return Err(Error::InvalidSlippageTolerance);
        }

        if !portfolio::validate_slippage_policy_version(slippage_policy_version) {
            return Err(Error::UnsupportedSlippagePolicyVersion);
        }

        let portfolio_id: u64 = env
            .storage()
            .persistent()
            .get(&DataKey::NextPortfolioId)
            .unwrap_or(1);
        let portfolio = Portfolio {
            user: user.clone(),
            target_allocations,
            current_balances: Map::new(env),
            asset_decimals,
            rebalance_threshold,
            slippage_tolerance,
            slippage_policy_version,
            last_rebalance: guard_ledger_timestamp(env),
            total_value: 0,
            is_active: true,
            pause_reason: PauseReason::None,
            circuit_breaker_config: CircuitBreakerConfig {
                spike_threshold_bps: DEFAULT_CIRCUIT_BREAKER_SPIKE_THRESHOLD_BPS,
                window_seconds: DEFAULT_CIRCUIT_BREAKER_WINDOW_SECONDS,
            },
            global_max_slippage_bps: DEFAULT_GLOBAL_MAX_SLIPPAGE_BPS,
            strategy,
            strategy_config,
        };

        let _estimated_footprint =
            portfolio::validate_portfolio_storage_footprint(env, portfolio_id, &portfolio)?;


        env.storage()
            .persistent()
            .set(&DataKey::NextPortfolioId, &(portfolio_id + 1));
        portfolio::check_portfolio_invariants(&portfolio)?;

       
        env.storage()
            .persistent()
            .set(&DataKey::PortfolioV2(portfolio_id), &portfolio);
        env.storage()
            .persistent()
            .set(&DataKey::UserPortfolioCount(user.clone()), &(user_count + 1));
        portfolio::emit_portfolio_created(&env, portfolio_id, user, rebalance_threshold);
        Ok(portfolio_id)
    }

    pub fn get_portfolio(env: Env, portfolio_id: u64) -> Portfolio {
        Self::load_portfolio(&env, portfolio_id).unwrap()
    }

    /// Move `pct_to_new` percent of every asset into a new portfolio owned by
    /// the same user. The percentage must be between 1 and 99 (inclusive).
    pub fn split_portfolio(env: Env, source_id: u64, pct_to_new: u32) -> Result<u64, Error> {
        portfolio_ops::split_portfolio(&env, source_id, pct_to_new)
    }

    /// Merge `source_id` into `target_id`, preserving asset balances and
    /// weighting target allocations by the portfolios' stored values.
    pub fn merge_portfolios(env: Env, source_id: u64, target_id: u64) -> Result<(), Error> {
        portfolio_ops::merge_portfolios(&env, source_id, target_id)
    }

    pub fn check_invariants(env: Env, portfolio_id: u64) -> Result<(), Error> {
        let portfolio = Self::load_portfolio(&env, portfolio_id)?;
        portfolio::check_portfolio_invariants(&portfolio)
    }

    pub fn deposit(
        env: Env,
        portfolio_id: u64,
        asset: Address,
        amount: i128,
        _memo: String,
    ) -> Result<(), Error> {
        if amount <= 0 {
            return Err(Error::InvalidWithdrawAmount);
        }

        if let Some(true) = env.storage().instance().get(&DataKey::EmergencyStop) {
            return Err(Error::EmergencyStop);
        }

        let mut portfolio = Self::load_portfolio(&env, portfolio_id)?;
        portfolio::check_portfolio_invariants(&portfolio)?;

        if !portfolio.is_active {
            return Err(Error::PortfolioPaused);
        }

        let steward: Address = env
            .storage()
            .persistent()
            .get(&DataKey::Steward(portfolio_id))
            .unwrap_or(portfolio.user.clone());
        steward.require_auth();

        let token_client = TokenClient::new(&env, &asset);
        token_client.transfer(&steward, &env.current_contract_address(), &amount);

        let current_balance = portfolio.current_balances.get(asset.clone()).unwrap_or(0);
        portfolio
            .current_balances
            .set(asset.clone(), current_balance + amount);

        env.storage()
            .persistent()
            .set(&DataKey::PortfolioV2(portfolio_id), &portfolio);
        portfolio::emit_portfolio_deposit(&env, portfolio_id, asset, amount);
        Ok(())
    }

    pub fn withdraw(
        env: Env,
        portfolio_id: u64,
        asset: Address,
        amount: i128,
    ) -> Result<(), Error> {
        if amount <= 0 {
            return Err(Error::InvalidWithdrawAmount);
        }

        let mut portfolio = Self::load_portfolio(&env, portfolio_id)?;
        portfolio.user.require_auth();
        portfolio::check_portfolio_invariants(&portfolio)?;

        let current_balance = portfolio.current_balances.get(asset.clone()).unwrap_or(0);
        if current_balance < amount {
            return Err(Error::InsufficientBalance);
        }

        let token_client = TokenClient::new(&env, &asset);
        token_client.transfer(&env.current_contract_address(), &portfolio.user, &amount);

        let new_balance = current_balance - amount;
        if new_balance == 0 {
            portfolio.current_balances.remove(asset.clone());
        } else {
            portfolio.current_balances.set(asset.clone(), new_balance);
        }

        if !portfolio::portfolio_has_positive_balance(&portfolio) {
            portfolio.is_active = false;
        }

        env.storage()
            .persistent()
            .set(&DataKey::PortfolioV2(portfolio_id), &portfolio);
        portfolio::emit_portfolio_withdraw(&env, portfolio_id, asset, amount);
        Ok(())
    }

    pub fn check_rebalance_needed(env: Env, portfolio_id: u64) -> bool {
        let portfolio: Portfolio = match Self::load_portfolio(&env, portfolio_id) {
            Ok(p) => p,
            Err(_) => return false,
        };

        let reflector_address: Address = env
            .storage()
            .instance()
            .get(&DataKey::ReflectorAddress)
            .unwrap();
        let reflector_client = ReflectorClient::new(&env, &reflector_address);

        let total_value = match portfolio::calculate_portfolio_value(
            &env,
            &portfolio.current_balances,
            &portfolio.asset_decimals,
            &reflector_client,
        ) {
            Ok(val) => val,
            Err(_) => return false,
        };

        if total_value == 0 {
            return false;
        }

        let preview = portfolio::build_rebalance_preview(&env, &portfolio, &reflector_client);
        if let Ok(p) = preview {
            if p.total_value == 0 {
                return false;
            }
            for (asset, _) in portfolio.target_allocations.iter() {
                if let Some(reason) = p.skip_reasons.get(asset) {
                    match reason {
                        AssetSkipReason::MissingPrice | AssetSkipReason::StalePrice => {
                            return false;
                        }
                        _ => {}
                    }
                }
            }
            p.rebalance_needed
        } else {
            false
        }

    }

    pub fn execute_rebalance(
        env: Env,
        portfolio_id: u64,
        actual_balances: Map<Address, i128>,
    ) -> Result<(), Error> {
        Self::execute_rebalance_internal(&env, portfolio_id, actual_balances, false, None)
    }

    pub fn batch_rebalance(
        env: Env,
        portfolio_ids: Vec<u64>,
    ) -> Result<Vec<BatchRebalanceResult>, Error> {
        if portfolio_ids.len() > MAX_BATCH_REBALANCE_PORTFOLIOS {
            return Err(Error::BatchTooLarge);
        }

        let mut results = Vec::new(&env);
        for portfolio_id in portfolio_ids.iter() {
            let result = match Self::execute_rebalance_internal(
                &env,
                portfolio_id,
                Map::new(&env),
                false,
                None,
            ) {
                Ok(()) => BatchRebalanceResultStatus::Success,
                Err(error) => BatchRebalanceResultStatus::Failed(error),
            };

            results.push_back(BatchRebalanceResult {
                portfolio_id,
                result,
            });
        }

        Ok(results)
    }

    /// Force-rebalance a portfolio, bypassing the cooldown. Callable by the
    /// contract Admin or by any registered Operator (see `add_operator`) --
    /// `caller` must be one of the two, and must authorize the call itself.
    pub fn admin_force_rebalance(
        env: Env,
        caller: Address,
        portfolio_id: u64,
        actual_balances: Map<Address, i128>,
    ) -> Result<(), Error> {
        caller.require_auth();

        let admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        if caller != admin && !Self::is_operator(env.clone(), caller.clone()) {
            return Err(Error::Unauthorized);
        }

        Self::execute_rebalance_internal(&env, portfolio_id, actual_balances, true, Some(caller))
    }

    /// Admin-only: register `operator` as a scoped operator, allowed to call
    /// `admin_force_rebalance` but nothing else that's admin-only (e.g.
    /// `upgrade`, `set_fee_config` remain Admin-only).
    pub fn add_operator(env: Env, operator: Address) {
        require_admin(&env);
        let admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        env.storage()
            .persistent()
            .set(&DataKey::Operator(operator.clone()), &true);
        events::emit_operator_added(&env, &admin, &operator);
    }

    /// Admin-only: revoke a previously registered operator.
    pub fn remove_operator(env: Env, operator: Address) {
        require_admin(&env);
        let admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        env.storage()
            .persistent()
            .remove(&DataKey::Operator(operator.clone()));
        events::emit_operator_removed(&env, &admin, &operator);
    }

    /// Whether `address` is currently a registered operator.
    pub fn is_operator(env: Env, address: Address) -> bool {
        env.storage()
            .persistent()
            .get(&DataKey::Operator(address))
            .unwrap_or(false)
    }

    pub fn set_emergency_stop(env: Env, stop: bool) {
        require_admin(&env);
        env.storage().instance().set(&DataKey::EmergencyStop, &stop);
        let reason = if stop {
            PauseReason::AdminEmergency
        } else {
            PauseReason::None
        };
        env.storage()
            .instance()
            .set(&DataKey::ContractPauseReason, &reason);
    }

    pub fn configure_dca(env: Env, portfolio_id: u64, enabled: bool, amount: i128, interval: u64) -> Result<(), Error> {
        dca::configure_dca(&env, portfolio_id, enabled, amount, interval)
    }

    pub fn execute_dca(env: Env, portfolio_id: u64) -> Result<(), Error> {
        dca::execute_dca(&env, portfolio_id)
    }

    pub fn set_stop_loss(
        env: Env,
        portfolio_id: u64,
        asset: Address,
        price: i128,
    ) -> Result<(), Error> {
        stop_loss::set_stop_loss(&env, portfolio_id, asset, price)
    }

    pub fn remove_stop_loss(
        env: Env,
        portfolio_id: u64,
        asset: Address,
    ) -> Result<(), Error> {
        stop_loss::remove_stop_loss(&env, portfolio_id, asset)
    }

    pub fn get_stop_loss(
        env: Env,
        portfolio_id: u64,
        asset: Address,
    ) -> Option<i128> {
        stop_loss::get_stop_loss(&env, portfolio_id, asset)
    }

    pub fn transfer_stewardship(
        env: Env,
        portfolio_id: u64,
        new_steward: Address,
    ) -> Result<(), Error> {
        let portfolio: Portfolio = Self::load_portfolio(&env, portfolio_id)?;

        let current_steward: Address = env
            .storage()
            .persistent()
            .get(&DataKey::Steward(portfolio_id))
            .unwrap_or(portfolio.user.clone());
        current_steward.require_auth();
        env.storage()
            .persistent()
            .set(&DataKey::Steward(portfolio_id), &new_steward);
        env.events().publish(
            (
                symbol_short!("portfolio"),
                Symbol::new(&env, "steward_transferred"),
            ),
            (portfolio_id, current_steward, new_steward),
        );
        Ok(())
    }

    pub fn get_steward(env: Env, portfolio_id: u64) -> Address {
        let portfolio: Portfolio = Self::load_portfolio(&env, portfolio_id).unwrap();
        env.storage()
            .persistent()
            .get(&DataKey::Steward(portfolio_id))
            .unwrap_or(portfolio.user)
    }

    pub fn set_coingecko_address(env: Env, address: Address) {
        require_admin(&env);
        env.storage()
            .instance()
            .set(&DataKey::CoinGeckoAddress, &address);
    }

    pub fn set_oracle_config(env: Env, config: OracleConfig) {
        require_admin(&env);
        env.storage()
            .instance()
            .set(&DataKey::OracleConfig, &config);
    }

    pub fn get_oracle_config(env: Env) -> OracleConfig {
        env.storage()
            .instance()
            .get(&DataKey::OracleConfig)
            .unwrap_or(OracleConfig::default())
    }

    pub fn version(_env: Env) -> u32 {
        CONTRACT_VERSION
    }

    pub fn schema_version(_env: Env) -> u32 {
        CONTRACT_EVENT_SCHEMA_VERSION
    }


    pub fn capabilities(_env: Env) -> u32 {
        let mut flags: u32 = 0;
        flags |= CapabilityFlag::PerPortfolioSteward as u32;
        flags |= CapabilityFlag::DifferentiatedPricing as u32;
        flags |= CapabilityFlag::EmergencyStop as u32;
        flags
    }

    pub fn capability_summary(env: Env) -> ContractCapabilitySummary {
        ContractCapabilitySummary {
            version: Self::version(env.clone()),
            schema_version: Self::schema_version(env.clone()),
            capability_flags: Self::capabilities(env.clone()),
            min_rebalance_threshold: MIN_REBALANCE_THRESHOLD,
            max_rebalance_threshold: MAX_REBALANCE_THRESHOLD,
            min_slippage_tolerance_bps: MIN_SLIPPAGE_TOLERANCE_BPS,
            max_slippage_tolerance_bps: MAX_SLIPPAGE_TOLERANCE_BPS,
            max_portfolio_assets: Self::max_portfolio_assets(env),
        }
    }


    pub fn set_circuit_breaker_config(env: Env, config: CircuitBreakerConfig) {
        require_admin(&env);
        
        if config.spike_threshold_bps == 0 || config.spike_threshold_bps > 10000 {
            panic!("spike_threshold_bps must be between 1 and 10000");
        }
        if config.window_seconds < MIN_CIRCUIT_BREAKER_WINDOW_SECONDS || config.window_seconds > MAX_CIRCUIT_BREAKER_WINDOW_SECONDS {
            panic!("window_seconds must be between {} and {}", MIN_CIRCUIT_BREAKER_WINDOW_SECONDS, MAX_CIRCUIT_BREAKER_WINDOW_SECONDS);
        }
        
        env.storage()
            .instance()
            .set(&DataKey::CircuitBreakerConfig, &config);
    }

    pub fn get_circuit_breaker_config(env: Env) -> CircuitBreakerConfig {
        env.storage()
            .instance()
            .get(&DataKey::CircuitBreakerConfig)
            .unwrap_or(CircuitBreakerConfig {
                spike_threshold_bps: DEFAULT_CIRCUIT_BREAKER_SPIKE_THRESHOLD_BPS,
                window_seconds: DEFAULT_CIRCUIT_BREAKER_WINDOW_SECONDS,
            })
    }

    /// Updates target allocations for an existing portfolio and emits `("portfolio", "alloc_upd")`.
    ///
    /// # Target-weight invariant & event alignment (SPR-2026-194):
    /// - Validates that asset weights satisfy `MIN_TARGET_WEIGHT_BPS..=MAX_TARGET_WEIGHT_BPS` (`1..=10,000` bps)
    ///   and sum strictly to `TARGET_WEIGHT_SUM_BPS` (`10,000` bps / 100.00%).
    /// - Rejection (under-allocation, over-allocation, zero weight, or unauthorized caller) fails atomically
    ///   before storage mutation, emitting NO `alloc_upd` event and preserving stored weights and funds.
    /// - On success, writes the updated portfolio to storage and emits `("portfolio", "alloc_upd")` once
    ///   with `(portfolio_id, old_allocations, new_allocations)`.
    pub fn update_allocations(
        env: Env,
        portfolio_id: u64,
        new_allocations: Map<Address, u32>,
    ) -> Result<(), Error> {
        let mut portfolio = Self::load_portfolio(&env, portfolio_id)?;
        portfolio.user.require_auth();

        if !portfolio::validate_allocations(&new_allocations) {
            return Err(Error::InvalidAllocation);
        }

        for (asset, _) in new_allocations.iter() {
            if !portfolio.asset_decimals.contains_key(asset.clone()) {
                return Err(Error::AssetNotSupported);
            }
        }

        let old_allocations = portfolio.target_allocations.clone();
        portfolio.target_allocations = new_allocations.clone();

        portfolio::check_portfolio_invariants(&portfolio)?;

        env.storage()
            .persistent()
            .set(&DataKey::PortfolioV2(portfolio_id), &portfolio);

        portfolio::emit_allocation_updated(&env, portfolio_id, old_allocations, new_allocations);

        Ok(())
    }

    pub fn set_fee_config(env: Env, config: FeeConfig) {
        let admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        admin.require_auth();
        if config.fee_bps > MAX_FEE_BPS {
            panic!("fee_bps must be between 0 and 50");
        }
        
        let current_time = env.ledger().timestamp();
        let execute_after = current_time.saturating_add(TIMELOCK_DELAY_SECONDS);
        
        let queued = QueuedFeeConfig {
            config: config.clone(),
            execute_after,
        };
        
        env.storage().instance().set(&DataKey::QueuedFeeConfig, &queued);
        
        env.events().publish(
            (Symbol::new(&env, "fee_config_queued"),),
            (config, execute_after),
        );
    }

    pub fn execute_fee_config(env: Env) -> Result<(), Error> {
        let admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        admin.require_auth();
        
        let queued: QueuedFeeConfig = env.storage()
            .instance()
            .get(&DataKey::QueuedFeeConfig)
            .ok_or(Error::PreviewUnavailable)?;
        
        let current_time = env.ledger().timestamp();
        if current_time < queued.execute_after {
            return Err(Error::TimelockNotElapsed);
        }
        
        env.storage().instance().set(&DataKey::FeeConfig, &queued.config);
        env.storage().instance().remove(&DataKey::QueuedFeeConfig);
        
        env.events().publish(
            (Symbol::new(&env, "FeeConfigUpdated"),),
            queued.config,
        );
        
        Ok(())
    }

    pub fn get_fee_config(env: Env) -> FeeConfig {
        env.storage()
            .instance()
            .get(&DataKey::FeeConfig)
            .unwrap_or(FeeConfig {
                platform_name: String::from_str(&env, ""),
                fee_bps: 0,
                fee_recipient: env.current_contract_address(),
                enabled: false,
            })
    }

    pub fn queue_upgrade(env: Env, new_wasm_hash: BytesN<32>) {
        let admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        admin.require_auth();
        
        let current_time = env.ledger().timestamp();
        let execute_after = current_time.saturating_add(TIMELOCK_DELAY_SECONDS);
        
        let queued = QueuedUpgrade {
            new_wasm_hash: new_wasm_hash.clone(),
            execute_after,
        };
        
        env.storage().instance().set(&DataKey::QueuedUpgrade, &queued);
        
        env.events().publish(
            (Symbol::new(&env, "upgrade_queued"),),
            (new_wasm_hash, execute_after),
        );
    }

    pub fn execute_upgrade(env: Env) -> Result<(), Error> {
        let admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        admin.require_auth();
        
        let queued: QueuedUpgrade = env.storage()
            .instance()
            .get(&DataKey::QueuedUpgrade)
            .ok_or(Error::PreviewUnavailable)?;
        
        let current_time = env.ledger().timestamp();
        if current_time < queued.execute_after {
            return Err(Error::TimelockNotElapsed);
        }
        
        let current_hash: Option<BytesN<32>> = env.storage().instance().get(&DataKey::WasmHash);
        env.storage()
            .instance()
            .set(&DataKey::UpgradeAuthority, &admin);
        env.deployer()
            .update_current_contract_wasm(queued.new_wasm_hash.clone());
        env.storage()
            .instance()
            .set(&DataKey::WasmHash, &queued.new_wasm_hash);
        env.storage().instance().remove(&DataKey::QueuedUpgrade);

        // Bring storage up to the current schema before any new
        // functionality introduced by this upgrade is exposed.
        upgrade::migrate_storage(&env);

        env.events().publish(
            ("portfolio", "upgraded"),
            UpgradeEvent {
                from_hash: current_hash.unwrap_or(BytesN::from_array(&env, &[0u8; 32])),
                to_hash: queued.new_wasm_hash,
                timestamp: env.ledger().timestamp(),
            },
        );
        
        Ok(())
    }

    pub fn min_rebalance_threshold(_env: Env) -> u32 {
        MIN_REBALANCE_THRESHOLD
    }

    pub fn max_rebalance_threshold(_env: Env) -> u32 {
        MAX_REBALANCE_THRESHOLD
    }

    pub fn min_slippage_tolerance_bps(_env: Env) -> u32 {
        MIN_SLIPPAGE_TOLERANCE_BPS
    }

    pub fn max_slippage_tolerance_bps(_env: Env) -> u32 {
        MAX_SLIPPAGE_TOLERANCE_BPS
    }

    pub fn max_portfolio_assets(env: Env) -> u32 {
        env.storage()
            .instance()
            .get(&DataKey::MaxPortfolioAssets)
            .unwrap_or(MAX_PORTFOLIO_ASSETS)
    }

    pub fn set_max_portfolio_assets(env: Env, max_assets: u32) -> Result<(), Error> {
        require_admin(&env);
        env.storage()
            .instance()
            .set(&DataKey::MaxPortfolioAssets, &max_assets);
        Ok(())
    }

    pub fn max_portfolios_per_user(env: Env) -> u32 {
        env.storage()
            .instance()
            .get(&DataKey::MaxPortfoliosPerUser)
            .unwrap_or(MAX_PORTFOLIOS_PER_USER)
    }

    pub fn set_max_portfolios_per_user(env: Env, max_portfolios: u32) -> Result<(), Error> {
        require_admin(&env);
        env.storage()
            .instance()
            .set(&DataKey::MaxPortfoliosPerUser, &max_portfolios);
        Ok(())
    }

    pub fn get_user_portfolio_count(env: Env, user: Address) -> u32 {
        env.storage()
            .persistent()
            .get(&DataKey::UserPortfolioCount(user))
            .unwrap_or(0)
    }

    pub fn get_rebalance_history(env: Env, portfolio_id: u64) -> Vec<RebalanceRecord> {
        let history_key = DataKey::RebalanceHistory(portfolio_id);
        let history: RebalanceHistoryBuffer = env
            .storage()
            .persistent()
            .get(&history_key)
            .unwrap_or_else(|| RebalanceHistoryBuffer::new(&env, DEFAULT_REBALANCE_HISTORY_CAPACITY));
        history.records
    }

    pub fn preview_rebalance(env: Env, portfolio_id: u64) -> RebalancePreview {
        let portfolio: Portfolio = Self::load_portfolio(&env, portfolio_id).unwrap();
        let reflector_address: Address = env
            .storage()
            .instance()
            .get(&DataKey::ReflectorAddress)
            .unwrap();
        let reflector_client = ReflectorClient::new(&env, &reflector_address);
        portfolio::build_rebalance_preview(&env, &portfolio, &reflector_client).unwrap_or(
            RebalancePreview {
                candidate_trades: Map::new(&env),
                skipped_assets: soroban_sdk::vec![&env],
                skip_reasons: Map::new(&env),
                threshold_decisions: Map::new(&env),
                rebalance_needed: false,
                total_value: 0,
            },
        )
    }

    pub fn get_drift_preview(env: Env, portfolio_id: u64) -> Vec<AssetDrift> {
        let portfolio: Portfolio = match Self::load_portfolio(&env, portfolio_id) {
            Ok(p) => p,
            Err(_) => return Vec::new(&env),
        };

        if portfolio.target_allocations.is_empty() {
            return Vec::new(&env);
        }

        let reflector_address: Address = env
            .storage()
            .instance()
            .get(&DataKey::ReflectorAddress)
            .unwrap();
        let reflector_client = ReflectorClient::new(&env, &reflector_address);

        let preview = match portfolio::build_rebalance_preview(&env, &portfolio, &reflector_client)
        {
            Ok(p) => p,
            Err(_) => return Vec::new(&env),
        };

        for (asset, _) in portfolio.target_allocations.iter() {
            if let Some(reason) = preview.skip_reasons.get(asset) {
                match reason {
                    AssetSkipReason::MissingPrice | AssetSkipReason::StalePrice => {
                        return Vec::new(&env);
                    }
                    _ => {}
                }
            }
        }

        if preview.total_value == 0 {
            return Vec::new(&env);
        }

        let mut result: Vec<AssetDrift> = Vec::new(&env);

        for (asset, target_pct) in portfolio.target_allocations.iter() {
            if let Some(decision) = preview.threshold_decisions.get(asset.clone()) {
                result.push_back(AssetDrift {
                    asset,
                    current_pct: decision.current_percent,
                    target_pct,
                    drift_pct: decision.drift,
                    needs_rebalance: decision.exceeds_threshold,
                });
            }
        }

        result
    }

    pub fn pause_portfolio(env: Env, portfolio_id: u64, reason: PauseReason) {
        let mut portfolio: Portfolio = Self::load_portfolio(&env, portfolio_id).unwrap();
        
        let steward: Address = env
            .storage()
            .persistent()
            .get(&DataKey::Steward(portfolio_id))
            .unwrap_or(portfolio.user.clone());
        steward.require_auth();
        
        portfolio.is_active = false;
        portfolio.pause_reason = reason;
        env.storage()
            .persistent()
            .set(&DataKey::PortfolioV2(portfolio_id), &portfolio);
        
        env.events().publish(
            ("portfolio", "paused"),
            (portfolio_id, steward, reason),
        );
    }

    pub fn resume_portfolio(env: Env, portfolio_id: u64) {
        let mut portfolio: Portfolio = Self::load_portfolio(&env, portfolio_id).unwrap();
        
        let steward: Address = env
            .storage()
            .persistent()
            .get(&DataKey::Steward(portfolio_id))
            .unwrap_or(portfolio.user.clone());
        steward.require_auth();
        
        portfolio.is_active = true;
        portfolio.pause_reason = PauseReason::None;
        env.storage()
            .persistent()
            .set(&DataKey::PortfolioV2(portfolio_id), &portfolio);
        
        env.events().publish(
            ("portfolio", "resumed"),
            (portfolio_id, steward),
        );
    }

    pub fn get_contract_pause_reason(env: Env) -> PauseReason {
        env.storage()
            .instance()
            .get(&DataKey::ContractPauseReason)
            .unwrap_or(PauseReason::None)
    }

    pub fn get_config_view(env: Env, portfolio_id: u64) -> ConfigView {
        let admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
        let reflector_address: Address = env
            .storage()
            .instance()
            .get(&DataKey::ReflectorAddress)
            .unwrap();
        let emergency_stop: bool = env
            .storage()
            .instance()
            .get(&DataKey::EmergencyStop)
            .unwrap_or(false);
        let portfolio: PortfolioOption = if let Some(p) =        env.storage()
            .persistent()
            .get(&DataKey::PortfolioV2(portfolio_id))
        {
            PortfolioOption::Some(p)
        } else if let Some(legacy) = env
            .storage()
            .persistent()
            .get::<DataKey, LegacyPortfolio>(&DataKey::Portfolio(portfolio_id))
        {
            let p: Portfolio = legacy.into();
            // Migrate on read
            env.storage()
                .persistent()
                .set(&DataKey::PortfolioV2(portfolio_id), &p);
            env.storage()
                .persistent()
                .remove(&DataKey::Portfolio(portfolio_id));
            PortfolioOption::Some(p)
        } else {
            PortfolioOption::None
        };
        ConfigView {
            admin,
            reflector_address,
            emergency_stop,
            portfolio,
        }
    }

    pub fn set_pf_circuit_breaker(
        env: Env,
        portfolio_id: u64,
        spike_threshold_bps: u32,
        window_seconds: u64,
    ) -> Result<(), Error> {
        let mut portfolio = Self::load_portfolio(&env, portfolio_id)?;
        
        portfolio.user.require_auth();

        if spike_threshold_bps == 0 || spike_threshold_bps > 10000 {
            return Err(Error::InvalidAssetThreshold);
        }
        
        if window_seconds < MIN_CIRCUIT_BREAKER_WINDOW_SECONDS || window_seconds > MAX_CIRCUIT_BREAKER_WINDOW_SECONDS {
            return Err(Error::InvalidAssetThreshold);
        }
        
        portfolio.circuit_breaker_config = CircuitBreakerConfig {
            spike_threshold_bps,
            window_seconds,
        };
        
        env.storage()
            .persistent()
            .set(&DataKey::PortfolioV2(portfolio_id), &portfolio);
        
        env.events().publish(
            (Symbol::new(&env, "circuit_breaker_config_updated"),),
            (portfolio_id, spike_threshold_bps, window_seconds),
        );
        
        Ok(())
    }

    /// Set a portfolio's aggregate ("global") max slippage cap, applied to the
    /// sum of per-leg slippage across all assets during a rebalance.
    ///
    /// The value is bounded by [`MAX_GLOBAL_MAX_SLIPPAGE_BPS`] (1000 bps / 10%):
    /// larger values are rejected with [`Error::InvalidSlippageTolerance`] so a
    /// malformed or malicious request can never disable the contract-level
    /// aggregate slippage defense (#1856).
    pub fn set_global_max_slippage(
        env: Env,
        portfolio_id: u64,
        global_max_slippage_bps: u32,
    ) -> Result<(), Error> {
        let mut portfolio = Self::load_portfolio(&env, portfolio_id)?;
        
        portfolio.user.require_auth();

        if global_max_slippage_bps > MAX_GLOBAL_MAX_SLIPPAGE_BPS {
            return Err(Error::InvalidSlippageTolerance);
        }

        portfolio.global_max_slippage_bps = global_max_slippage_bps;
        
        env.storage()
            .persistent()
            .set(&DataKey::PortfolioV2(portfolio_id), &portfolio);
        
        env.events().publish(
            (Symbol::new(&env, "global_max_slippage_updated"),),
            (portfolio_id, global_max_slippage_bps),
        );
        
        Ok(())
    }

    /// Set the contract-level max execution slippage limit (in basis points)
    /// for an asset class. Admin-only. Values above [`MAX_ASSET_SLIPPAGE_BPS`]
    /// (500 bps / 5%) are rejected with [`Error::InvalidSlippageLimit`].
    pub fn set_asset_slippage(env: Env, asset: Address, bps: u32) -> Result<(), Error> {
        require_admin(&env);
        slippage::set_asset_slippage(&env, &asset, bps)
    }

    /// Return the contract-level max execution slippage limit (in basis
    /// points) for an asset class. Falls back to [`DEFAULT_ASSET_SLIPPAGE_BPS`]
    /// (100 bps / 1%) when no explicit limit has been configured.
    pub fn get_asset_slippage(env: Env, asset: Address) -> u32 {
        slippage::get_asset_slippage(&env, &asset)
    }

    pub fn get_portfolio_value_usd(
        env: Env,
        portfolio_id: u64,
    ) -> Result<PortfolioValuation, Error> {
        let portfolio = Self::load_portfolio(&env, portfolio_id)?;

        let reflector_address: Address = env
            .storage()
            .instance()
            .get(&DataKey::ReflectorAddress)
            .unwrap();
        let reflector_client = ReflectorClient::new(&env, &reflector_address);

        let total_value = portfolio::calculate_portfolio_value(
            &env,
            &portfolio.current_balances,
            &portfolio.asset_decimals,
            &reflector_client,
        )?;

        let mut assets: Vec<AssetValuation> = Vec::new(&env);

        for (asset, target_pct) in portfolio.target_allocations.iter() {
            let quantity = portfolio.current_balances.get(asset.clone()).unwrap_or(0);
            let (oracle_price, usd_value) = if let Some(price_data) =
                reflector_client.lastprice(&crate::reflector::Asset::Stellar(asset.clone()))
            {
                let decimals = portfolio
                    .asset_decimals
                    .get(asset.clone())
                    .unwrap_or(DEFAULT_ASSET_DECIMALS);
                let val = portfolio::checked_balance_to_value(
                    quantity,
                    price_data.price,
                    decimals,
                )?;
                (price_data.price, val)
            } else {
                (0, 0)
            };

            let current_pct = if total_value > 0 {
                (usd_value
                    .checked_mul(ALLOCATION_DENOMINATOR as i128)
                    .ok_or(Error::ArithmeticOverflow)?
                    / total_value) as u32
            } else {
                0
            };

            let drift = current_pct as i32 - target_pct as i32;

            assets.push_back(AssetValuation {
                asset,
                quantity,
                oracle_price,
                usd_value,
                target_pct,
                current_pct,
                drift,
            });
        }

        Ok(PortfolioValuation {
            total_usd_value: total_value,
            assets,
        })
    }

    fn load_portfolio_for_rebalance(env: &Env, portfolio_id: u64) -> Result<Portfolio, Error> {
        if let Some(portfolio) = env
            .storage()
            .persistent()
            .get(&DataKey::PortfolioV2(portfolio_id))
        {
            return Ok(portfolio);
        }
        if let Some(legacy) = env
            .storage()
            .persistent()
            .get::<DataKey, LegacyPortfolio>(&DataKey::Portfolio(portfolio_id))
        {
            return Ok(legacy.into());
        }
        Err(Error::PortfolioNotFound)
    }

    fn load_portfolio(env: &Env, portfolio_id: u64) -> Result<Portfolio, Error> {
        // Try V2 (strategy-aware) first.
        let v2_key = DataKey::PortfolioV2(portfolio_id);
        if let Some(p) = env.storage().persistent().get(&v2_key) {
            env.storage().persistent().extend_ttl(
                &v2_key,
                PORTFOLIO_TTL_RENEWAL_THRESHOLD_LEDGERS,
                PORTFOLIO_TTL_EXTEND_TO_LEDGERS,
            );
            return Ok(p);
        }
        // Fall back: attempt migration from legacy (pre-strategy) storage.
        if let Some(legacy) =
            env.storage().persistent().get::<DataKey, LegacyPortfolio>(&DataKey::Portfolio(portfolio_id))
        {
            env.storage().persistent().extend_ttl(
                &DataKey::Portfolio(portfolio_id),
                PORTFOLIO_TTL_RENEWAL_THRESHOLD_LEDGERS,
                PORTFOLIO_TTL_EXTEND_TO_LEDGERS,
            );
            let portfolio: Portfolio = legacy.into();
            env.storage()
                .persistent()
                .set(&DataKey::PortfolioV2(portfolio_id), &portfolio);
            env.storage()
                .persistent()
                .remove(&DataKey::Portfolio(portfolio_id));
            return Ok(portfolio);
        }
        Err(Error::PortfolioNotFound)
    }

    fn execute_rebalance_internal(
        env: &Env,
        portfolio_id: u64,
        actual_balances: Map<Address, i128>,
        bypass_cooldown: bool,
        override_admin: Option<Address>,
    ) -> Result<(), Error> {
        if let Some(true) = env.storage().instance().get(&DataKey::EmergencyStop) {
            return Err(Error::EmergencyStop);
        }

        let mut portfolio = Self::load_portfolio_for_rebalance(env, portfolio_id)?;

        if !portfolio::validate_allocations(&portfolio.target_allocations) {
            return Err(Error::InvalidAllocationSum);
        }


        portfolio::check_portfolio_invariants(&portfolio)?;

        if !portfolio.is_active {
            return Err(Error::PortfolioPaused);
        }

        let steward: Address = env
            .storage()
            .persistent()
            .get(&DataKey::Steward(portfolio_id))
            .unwrap_or(portfolio.user.clone());
        steward.require_auth();

        let current_time = current_ledger_timestamp(env);
        if !bypass_cooldown
            && current_time
                < portfolio
                    .last_rebalance
                    .saturating_add(REBALANCE_COOLDOWN_SECONDS)
        {
            return Err(Error::CooldownActive);
        }

        let reflector_address: Address = env
            .storage()
            .instance()
            .get(&DataKey::ReflectorAddress)
            .unwrap();
        let reflector_client = ReflectorClient::new(env, &reflector_address);

        let triggered = stop_loss::check_stop_losses(env, portfolio_id, &portfolio, &reflector_client);
        let has_triggered = triggered.len() > 0;
        let portfolio_for_preview = if has_triggered {
            let adjusted = stop_loss::apply_stop_loss_adjustments(env, &triggered, &portfolio.target_allocations);
            let mut p = portfolio.clone();
            p.target_allocations = adjusted;
            p
        } else {
            portfolio.clone()
        };

        let (preview, accepted_quotes) =
            portfolio::build_rebalance_preview_with_quotes(env, &portfolio_for_preview, &reflector_client)?;

        let mut current_prices = Map::new(env);
        for (asset, _) in portfolio.target_allocations.iter() {
            if let Some(price_data) =
                reflector_client.lastprice(&crate::reflector::Asset::Stellar(asset.clone()))
            {
                current_prices.set(asset, price_data.price);
            }
        }

        crate::circuit_breaker::check_volatility(
            env,
            &portfolio.circuit_breaker_config,
            &reflector_client,
            &current_prices,
        )?;

        for (asset, _) in portfolio.target_allocations.iter() {
            if let Some(reason) = preview.skip_reasons.get(asset) {
                match reason {
                    AssetSkipReason::MissingPrice => return Err(Error::MissingPrice),
                    AssetSkipReason::StalePrice => return Err(Error::StaleOraclePrice),
                    _ => {}
                }
            }
        }

        for (asset, _) in portfolio.target_allocations.iter() {
            if let Some(decision) = preview.threshold_decisions.get(asset.clone()) {
                if decision.drift > ALLOCATION_DENOMINATOR / 2 {
                    return Err(Error::ExcessiveDrift);
                }
            }
        }

        let total_value = preview.total_value;
        let trades = preview.candidate_trades;

        let fee_config = Self::get_fee_config(env.clone());
        let effective_fee_bps = if fee_config.enabled {
            fee_config.fee_bps
        } else {
            0
        };

        let mut has_actual_balances = false;
        for (_, _) in actual_balances.iter() {
            has_actual_balances = true;
            break;
        }
        if has_actual_balances {
            let total_value = match portfolio::calculate_portfolio_value(
                env,
                &portfolio.current_balances,
                &portfolio.asset_decimals,
                &reflector_client,
            ) {
                Ok(v) => v,
                Err(_) => return Err(Error::StaleData),

            };

            if total_value > 0 {
                let mut total_slippage_bps = 0i128;
                for (asset, target_pct) in portfolio.target_allocations.iter() {
                    let price_data = reflector_client
                        .lastprice(&crate::reflector::Asset::Stellar(asset.clone()))
                        .unwrap();
                    let price = price_data.price;
                    let expected_value = total_value
                        .checked_mul(target_pct as i128)
                        .ok_or(Error::ArithmeticOverflow)?
                        / ALLOCATION_DENOMINATOR as i128;
                    let decimals = portfolio
                        .asset_decimals
                        .get(asset.clone())
                        .unwrap_or(DEFAULT_ASSET_DECIMALS);
                    if price <= 0 {
                        return Err(Error::InvalidPrice);
                    }
                    let expected_balance =
                        portfolio::checked_value_to_balance(expected_value, price, decimals)?;
                    let actual_balance = actual_balances.get(asset.clone()).unwrap_or(0);
                    let expected_abs = if expected_balance >= 0 {
                        expected_balance
                    } else {
                        -expected_balance
                    };

                    // Contract-level per-asset slippage guard (#962, fail-closed
                    // per #1856): runs for every leg of a trade-related state
                    // change, before any balance mutation. Malformed inputs (a
                    // zero/negative oracle price, or a reported balance that would
                    // imply a non-positive execution price) are rejected outright.
                    if price <= 0 || actual_balance < 0 {
                        return Err(Error::InvalidPrice);
                    }
                    if expected_abs > 0 {
                        let diff = expected_balance - actual_balance;
                        let diff_abs = if diff >= 0 { diff } else { -diff };
                        let slippage_bps = (diff_abs * 10000) / expected_abs;

                        // Per-asset slippage check (existing behavior)
                        if slippage_bps > portfolio.slippage_tolerance as i128 {
                            return Err(Error::SlippageExceeded);
                        }

                        // `actual_price = expected_price * actual_balance /
                        // expected_balance` keeps the measured deviation identical
                        // to the balance-based `slippage_bps` above, so the
                        // portfolio-level and contract-level checks stay consistent.
                        // The guarded variant fail-closes on `actual_price <= 0` and
                        // on absurd (> +1000%) positive deviations.
                        let actual_price = (price * actual_balance) / expected_balance;
                        slippage::check_execution_slippage_guarded(env, &asset, price, actual_price)?;
                        // Accumulate for global slippage check
                        total_slippage_bps += slippage_bps;
                    } else if actual_balance != 0 {
                        // No expected leg to measure deviation against, yet the
                        // caller reports a balance: fail closed rather than let a
                        // malformed request bypass the slippage guard.
                        return Err(Error::SlippageExceeded);
                    }
                }

                // Global slippage cap check across all legs. The stored cap is
                // clamped to MAX_GLOBAL_MAX_SLIPPAGE_BPS (#1856) so a cap written
                // before that bound existed cannot disable the aggregate check.
                let global_cap_bps = slippage::cap_global_max_slippage_bps(portfolio.global_max_slippage_bps);
                if total_slippage_bps > global_cap_bps as i128 {
                    return Err(Error::SlippageExceeded);
                }
            }
        }

        if trades.is_empty() && total_value > 0 {
            return Err(Error::RebalanceNotNeeded);
        }

        let contract_address = env.current_contract_address();
        let mut total_fee_paid: i128 = 0;
        let mut absolute_amounts = Map::new(env);
        let mut fee_amounts = Map::new(env);
        let mut resulting_balances = portfolio.current_balances.clone();
        for (asset, amount) in trades.iter() {
            let current = resulting_balances.get(asset.clone()).unwrap_or(0);
            let (abs_amount, fee_amount, resulting_balance) =
                prepare_rebalance_amount(amount, effective_fee_bps, current)?;
            total_fee_paid = total_fee_paid
                .checked_add(fee_amount)
                .ok_or(Error::ArithmeticOverflow)?;
            resulting_balances.set(asset.clone(), resulting_balance);
            absolute_amounts.set(asset.clone(), abs_amount);
            fee_amounts.set(asset.clone(), fee_amount);
        }

        for (asset, amount) in trades.iter() {
            let abs_amount = absolute_amounts.get(asset.clone()).unwrap();
            let fee_amount = fee_amounts.get(asset.clone()).unwrap();
            let token_client = TokenClient::new(env, &asset);
            if amount > 0 {
                token_client.transfer(&steward, &contract_address, &abs_amount);
            } else if amount < 0 {
                token_client.transfer(&contract_address, &steward, &abs_amount);
            }

            if fee_amount > 0 {
                let token_client = token::Client::new(env, &asset);
                token_client.transfer(
                    &env.current_contract_address(),
                    &fee_config.fee_recipient,
                    &fee_amount,
                );
                env.events().publish(
                    (Symbol::new(env, "fee_collected"), asset.clone()),
                    (fee_amount, fee_config.fee_recipient.clone(), current_time),
                );
            }
        }
        portfolio.current_balances = resulting_balances;
        portfolio.total_value = total_value;
        portfolio.last_rebalance = current_time;
        env.storage()
            .persistent()
            .set(&DataKey::PortfolioV2(portfolio_id), &portfolio);
        env.storage()
            .persistent()
            .remove(&DataKey::Portfolio(portfolio_id));
        env.storage().persistent().extend_ttl(
            &DataKey::PortfolioV2(portfolio_id),
            PORTFOLIO_TTL_RENEWAL_THRESHOLD_LEDGERS,
            PORTFOLIO_TTL_EXTEND_TO_LEDGERS,
        );

        let record = RebalanceRecord {
            timestamp: current_time,
            trades: trades.clone(),
            fee_paid: total_fee_paid,
        };
        let history_key = DataKey::RebalanceHistory(portfolio_id);
        let mut history: RebalanceHistoryBuffer = env
            .storage()
            .persistent()
            .get(&history_key)
            .unwrap_or_else(|| RebalanceHistoryBuffer::new(env, DEFAULT_REBALANCE_HISTORY_CAPACITY));
        history.push(record);
        env.storage().persistent().set(&history_key, &history);

        if let Some(admin) = override_admin {
            portfolio::emit_cooldown_override(env, portfolio_id, admin, current_time);
        }
        let snapshot = NavSnapshot {
            usd_nav: total_value,
            sequence: env.ledger().sequence(),
            timestamp: current_time,
        };
        nav::save_nav_snapshot(env, portfolio_id, &snapshot)?;
        env.storage()
            .instance()
            .set(&DataKey::LastTimestamp, &current_time);

        // Publish oracle decoding and stop-loss decision events only after the
        // full outcome is committed, once per asset, so consumers can
        // reconstruct each committed outcome exactly once.
        for (asset, _) in portfolio.target_allocations.iter() {
            if let Some(price_data) = accepted_quotes.get(asset.clone()) {
                reflector::emit_price_decoded(
                    env,
                    portfolio_id,
                    asset.clone(),
                    reflector_address.clone(),
                    env.ledger().sequence(),
                    price_data.price,
                    price_data.timestamp,
                );
            }
        }
        for (asset, price) in triggered.iter() {
            stop_loss::emit_stop_loss_triggered(env, portfolio_id, asset.clone(), price);
        }

        portfolio::emit_portfolio_rebalanced(env, portfolio_id, current_time);
        portfolio::emit_rebalance_committed(
            env,
            portfolio_id,
            current_time,
            &trades,
            &portfolio.current_balances,
            total_fee_paid,
        );

        Ok(())
    }

    pub fn snapshot_nav(env: Env, portfolio_id: u64) -> Result<NavSnapshot, Error> {
        nav::snapshot_nav(&env, portfolio_id)
    }

    pub fn get_nav_history(env: Env, portfolio_id: u64, limit: u32) -> Result<Vec<NavSnapshot>, Error> {
        nav::get_nav_history(&env, portfolio_id, limit)
    }

    pub fn sweep_dust(env: Env, portfolio_id: u64) -> Result<(), Error> {
        require_admin(&env);

        let mut portfolio = Self::load_portfolio(&env, portfolio_id)?;
        let fee_config = Self::get_fee_config(env.clone());
        let destination = fee_config.fee_recipient;

        let mut swept_amounts: Map<Address, i128> = Map::new(&env);
        let mut dust_assets: Vec<Address> = Vec::new(&env);

        for (asset, balance) in portfolio.current_balances.iter() {
            if balance > 0 && balance < MIN_TRADE_AMOUNT_STROOPS {
                let token_client = TokenClient::new(&env, &asset);
                token_client.transfer(
                    &env.current_contract_address(),
                    &destination,
                    &balance,
                );
                swept_amounts.set(asset.clone(), balance);
                dust_assets.push_back(asset.clone());
            }
        }

        for asset in dust_assets.iter() {
            portfolio.current_balances.remove(asset.clone());
        }

        env.storage()
            .persistent()
            .set(&DataKey::PortfolioV2(portfolio_id), &portfolio);

        env.events().publish(
            (Symbol::new(&env, "dust_swept"),),
            (portfolio_id, swept_amounts, destination),
        );

        Ok(())
    }

    pub fn close_portfolio(env: Env, portfolio_id: u64) -> Result<(), Error> {
        let portfolio = Self::load_portfolio(&env, portfolio_id)?;
        
        portfolio.user.require_auth();
        
        // Sweep all asset balances to the owner
        let mut swept_amounts = Map::new(&env);
        for (asset, balance) in portfolio.current_balances.iter() {
            if balance > 0 {
                let token_client = token::Client::new(&env, &asset);
                token_client.transfer(
                    &env.current_contract_address(),
                    &portfolio.user,
                    &balance,
                );
                swept_amounts.set(asset, balance);
            }
        }
        
        // Remove portfolio storage
        // Remove portfolio storage (both legacy and V2 keys).
        env.storage()
            .persistent()
            .remove(&DataKey::Portfolio(portfolio_id));
        env.storage()
            .persistent()
            .remove(&DataKey::PortfolioV2(portfolio_id));
        
        // Remove steward if exists
        env.storage()
            .persistent()
            .remove(&DataKey::Steward(portfolio_id));
        
        // Remove DCA config if exists
        env.storage()
            .persistent()
            .remove(&DataKey::DCAConfig(portfolio_id));
        
        // Remove NAV history if exists
        env.storage()
            .persistent()
            .remove(&DataKey::NavHistory(portfolio_id));

        // Remove rebalance history if exists
        env.storage()
            .persistent()
            .remove(&DataKey::RebalanceHistory(portfolio_id));

        // Decrement portfolio count for user
        let user_count: u32 = env
            .storage()
            .persistent()
            .get(&DataKey::UserPortfolioCount(portfolio.user.clone()))
            .unwrap_or(0);
        if user_count > 0 {
            env.storage()
                .persistent()
                .set(&DataKey::UserPortfolioCount(portfolio.user.clone()), &(user_count - 1));
        }
        
        // Emit portfolio_closed event
        env.events().publish(
            (Symbol::new(&env, "portfolio_closed"),),
            (portfolio_id, portfolio.user, swept_amounts),
        );
        
        Ok(())
    }
}

fn require_admin(env: &Env) {
    let admin: Address = env.storage().instance().get(&DataKey::Admin).unwrap();
    admin.require_auth();
}

fn validate_asset_decimals(
    allocations: &Map<Address, u32>,
    asset_decimals: &Map<Address, u32>,
) -> bool {
    for (asset, _) in allocations.iter() {
        match asset_decimals.get(asset) {
            Some(d) => {
                if d == 0 || d > MAX_ASSET_DECIMALS {
                    return false;
                }
            }
            None => return false,
        }
    }
    true
}
