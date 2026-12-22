use soroban_sdk::{contracterror, contracttype, Address, BytesN, Env, Map, String, Vec};

pub const MIN_TRADE_AMOUNT_STROOPS: i128 = 1_000_000;
/// Denominator used for target allocation percentages (10,000 basis points = 100.00%).
pub const ALLOCATION_DENOMINATOR: u32 = 10_000;
/// Minimum allowed target weight for an individual asset in basis points (1 bps = 0.01%).
/// Target weights equal to 0 bps are rejected with `Error::InvalidAllocation`.
pub const MIN_TARGET_WEIGHT_BPS: u32 = 1;
/// Maximum allowed target weight for an individual asset in basis points (10,000 bps = 100.00%).
pub const MAX_TARGET_WEIGHT_BPS: u32 = ALLOCATION_DENOMINATOR;
/// Strict sum invariant: all asset target weights must sum to exactly 10,000 basis points (100.00%).
pub const TARGET_WEIGHT_SUM_BPS: u32 = ALLOCATION_DENOMINATOR;
pub const REFLECTOR_PRICE_DECIMALS: u32 = 14;
/// Precision of USD portfolio values, expressed in the smallest USD amount unit.
pub const USD_AMOUNT_DECIMALS: u32 = 7;
pub const DEFAULT_ASSET_DECIMALS: u32 = 7;
pub const MAX_ASSET_DECIMALS: u32 = 18;
pub const SLIPPAGE_POLICY_VERSION_V1: u32 = 1;
pub const CURRENT_SLIPPAGE_POLICY_VERSION: u32 = SLIPPAGE_POLICY_VERSION_V1;
/// Contract version representing the overall deployed logic version.
/// Contract version representing the overall deployed logic version.
/// Version 2 adds `strategy` and `strategy_config` fields to the Portfolio
/// struct, stored under `DataKey::PortfolioV2(u64)`. Legacy portfolios
/// stored under `DataKey::Portfolio(u64)` are migrated on read.
pub const CONTRACT_VERSION: u32 = 2;
/// Contract event schema version matching backend expected schema version.
pub const CONTRACT_EVENT_SCHEMA_VERSION: u32 = 2;
/// Persistent storage schema version. Tracked separately from
/// `CONTRACT_EVENT_SCHEMA_VERSION` (which only versions emitted event
/// shapes): this one versions the on-chain storage layout itself and is
/// advanced by `upgrade::migrate_storage`, which runs automatically as part
/// of `execute_upgrade`. A contract with no stored value is treated as
/// version 0 (pre-versioning / legacy storage).
pub const CURRENT_STORAGE_SCHEMA_VERSION: u32 = 1;
/// Maximum number of assets allowed in a single portfolio (#296).
///
/// Soroban persistent storage entries are bounded by ledger entry size limits.
/// Each additional asset adds two `Map` entries (target allocation + current
/// balance) plus oracle price lookup overhead during rebalance.
/// 10 assets is the tested practical maximum that keeps all operations within
/// Soroban CPU and memory budgets.
///
/// Attempting to create a portfolio with more assets returns [`Error::TooManyAssets`].

pub const MAX_PORTFOLIO_ASSETS: u32 = 10;
pub const MAX_PORTFOLIOS_PER_USER: u32 = 10;
pub const DEFAULT_REBALANCE_HISTORY_CAPACITY: u32 = 10;
pub const MAX_PORTFOLIO_STORAGE_BYTES: u32 = 3_072;
pub const REBALANCE_COOLDOWN_SECONDS: u64 = 3600;
pub const PRICE_MAX_AGE_SECONDS: u64 = 3600;
pub const MAX_TIMESTAMP_DRIFT_SECONDS: u64 = 7200;
/// Renew portfolio entries below one day of remaining lifetime.
pub const PORTFOLIO_TTL_RENEWAL_THRESHOLD_LEDGERS: u32 = 17_280;
/// Extend portfolios to thirty days (five seconds per ledger), below Soroban's
/// protocol maximum persistent-entry TTL of 535,680 ledgers.
pub const PORTFOLIO_TTL_EXTEND_TO_LEDGERS: u32 = 518_400;

pub const MIN_REBALANCE_THRESHOLD: u32 = 1;
pub const MAX_REBALANCE_THRESHOLD: u32 = 50;
pub const MIN_SLIPPAGE_TOLERANCE_BPS: u32 = 10;
pub const MAX_SLIPPAGE_TOLERANCE_BPS: u32 = 500;
pub const MAX_FEE_BPS: u32 = 50;
/// Maximum number of named templates the registry (`DataKey::TemplateNames`)
/// may hold. Bounds `list_templates`'s result size and the per-write cost of
/// rewriting the registry on every `create_template` call.
pub const MAX_TEMPLATES: u32 = 50;

/// Maximum number of portfolios accepted by `batch_rebalance` in one call.
pub const MAX_BATCH_REBALANCE_PORTFOLIOS: u32 = 10;

pub const DEFAULT_CIRCUIT_BREAKER_SPIKE_THRESHOLD_BPS: u32 = 100; // 1%
pub const DEFAULT_CIRCUIT_BREAKER_WINDOW_SECONDS: u64 = 3600; // 1 hour
/// Minimum window_seconds for circuit breaker config (60 seconds / 1 minute).
/// Below this, TWAP records would be zero causing divide-by-zero in check_volatility.
pub const MIN_CIRCUIT_BREAKER_WINDOW_SECONDS: u64 = 60;
/// Maximum window_seconds for circuit breaker config (~365 days).
/// Prevents unreasonably large windows that could cause overflow or excessive storage reads.
pub const MAX_CIRCUIT_BREAKER_WINDOW_SECONDS: u64 = 31_536_000; // 365 days
pub const DEFAULT_GLOBAL_MAX_SLIPPAGE_BPS: u32 = 300; // 3%
pub const TIMELOCK_DELAY_SECONDS: u64 = 172800; // 48 hours

/// Default contract-level max execution slippage per asset class (1%).
pub const DEFAULT_ASSET_SLIPPAGE_BPS: u32 = 100; // 1%
/// Maximum configurable contract-level max execution slippage per asset class (5%).
pub const MAX_ASSET_SLIPPAGE_BPS: u32 = 500; // 5%
/// Contract-level upper bound on a portfolio's aggregate (`global_max_slippage_bps`)
/// slippage cap (10%). `set_global_max_slippage` rejects larger values and the
/// aggregate check clamps stored values to this bound, so the sum-of-legs
/// slippage defense can never be disabled by a malformed or malicious request.
pub const MAX_GLOBAL_MAX_SLIPPAGE_BPS: u32 = 1000; // 10%

/// Rebalancing strategy types, mirroring backend `RebalanceStrategyType`.
#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum StrategyType {
    /// Rebalance when allocation drift exceeds the configured threshold (default).
    Threshold = 0,
    /// Rebalance on a fixed schedule (e.g. every N seconds).
    Periodic = 1,
    /// Rebalance when market volatility exceeds a threshold.
    Volatility = 2,
    /// Custom rules: minimum interval between rebalances plus threshold check.
    Custom = 3,
}

/// Per-strategy configuration parameters stored alongside the portfolio.
/// Only the fields relevant to the portfolio's chosen strategy are used.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct StrategyConfig {
    /// For Periodic: interval in seconds between automatic rebalances.
    pub interval_seconds: u64,
    /// For Volatility: max allowable price change in basis points before triggering.
    pub volatility_threshold_bps: u32,
    /// For Custom: minimum seconds that must elapse between rebalances.
    pub min_interval_seconds: u64,
}

impl Default for StrategyConfig {
    fn default() -> Self {
        StrategyConfig {
            interval_seconds: 604800,          // 7 days
            volatility_threshold_bps: 1000,     // 10%
            min_interval_seconds: 86400,       // 1 day
        }
    }
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CircuitBreakerConfig {
    pub window_seconds: u64,
    pub spike_threshold_bps: u32,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ContractCapabilitySummary {
    pub version: u32,
    pub schema_version: u32,
    pub capability_flags: u32,
    pub min_rebalance_threshold: u32,
    pub max_rebalance_threshold: u32,
    pub min_slippage_tolerance_bps: u32,
    pub max_slippage_tolerance_bps: u32,
    pub max_portfolio_assets: u32,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Portfolio {
    pub user: Address,
    pub target_allocations: Map<Address, u32>,
    pub current_balances: Map<Address, i128>,
    pub asset_decimals: Map<Address, u32>,
    pub rebalance_threshold: u32,
    pub slippage_tolerance: u32,
    pub slippage_policy_version: u32,
    pub last_rebalance: u64,
    pub total_value: i128,
    pub is_active: bool,
    pub pause_reason: PauseReason,
    pub circuit_breaker_config: CircuitBreakerConfig,
    pub global_max_slippage_bps: u32,
    /// Rebalancing strategy type (defaults to Threshold for backward compatibility).
    pub strategy: StrategyType,
    /// Strategy-specific configuration parameters.
    pub strategy_config: StrategyConfig,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum PauseReason {
    None = 0,
    UserPaused = 1,
    AdminEmergency = 2,
    VolatilityCircuitBreaker = 3,
    CooldownActive = 4,
}

/// Legacy portfolio struct without strategy fields — used for on-read migration
/// of portfolios stored before the strategy-aware schema. Once a legacy
/// portfolio is read it is automatically upgraded and re-written under
/// `DataKey::PortfolioV2` so subsequent reads use the new format directly.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LegacyPortfolio {
    pub user: Address,
    pub target_allocations: Map<Address, u32>,
    pub current_balances: Map<Address, i128>,
    pub asset_decimals: Map<Address, u32>,
    pub rebalance_threshold: u32,
    pub slippage_tolerance: u32,
    pub slippage_policy_version: u32,
    pub last_rebalance: u64,
    pub total_value: i128,
    pub is_active: bool,
    pub pause_reason: PauseReason,
    pub circuit_breaker_config: CircuitBreakerConfig,
    pub global_max_slippage_bps: u32,
}

impl Default for StrategyType {
    fn default() -> Self {
        StrategyType::Threshold
    }
}

impl From<LegacyPortfolio> for Portfolio {
    fn from(lp: LegacyPortfolio) -> Self {
        Portfolio {
            user: lp.user,
            target_allocations: lp.target_allocations,
            current_balances: lp.current_balances,
            asset_decimals: lp.asset_decimals,
            rebalance_threshold: lp.rebalance_threshold,
            slippage_tolerance: lp.slippage_tolerance,
            slippage_policy_version: lp.slippage_policy_version,
            last_rebalance: lp.last_rebalance,
            total_value: lp.total_value,
            is_active: lp.is_active,
            pause_reason: lp.pause_reason,
            circuit_breaker_config: lp.circuit_breaker_config,
            global_max_slippage_bps: lp.global_max_slippage_bps,
            strategy: StrategyType::Threshold,
            strategy_config: StrategyConfig::default(),
        }
    }
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum AssetSkipReason {
    MissingPrice = 1,
    StalePrice = 2,
    BelowMinTrade = 3,
    WithinThreshold = 4,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ThresholdDecision {
    pub current_percent: u32,
    pub target_percent: u32,
    pub drift: u32,
    pub exceeds_threshold: bool,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RebalancePreview {
    pub candidate_trades: Map<Address, i128>,
    pub skipped_assets: Vec<Address>,
    pub skip_reasons: Map<Address, AssetSkipReason>,
    pub threshold_decisions: Map<Address, ThresholdDecision>,
    pub rebalance_needed: bool,
    pub total_value: i128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FeeConfig {
    pub platform_name: String,
    pub fee_bps: u32,
    pub fee_recipient: Address,
    pub enabled: bool,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct UpgradeEvent {
    pub from_hash: BytesN<32>,
    pub to_hash: BytesN<32>,
    pub timestamp: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum DataKey {
    Admin,
    ReflectorAddress,
    EmergencyStop,
    ContractPauseReason,
    Initialized,
    Portfolio(u64),
    NextPortfolioId,
    Steward(u64),
    FeeConfig,
    UpgradeAuthority,
    WasmHash,
    LastTimestamp,
    DCAConfig(u64),
    NavHistory(u64),
    CircuitBreakerConfig,
    StopLoss(u64, Address),
    /// Storage key for portfolios stored with the V2 (strategy-aware) schema.
    PortfolioV2(u64),
    QueuedFeeConfig,
    QueuedUpgrade,
    /// Address of an optional secondary price source (CoinGecko) used by the
    /// oracle price-validation layer.
    CoinGeckoAddress,
    /// Oracle validation configuration (deviation threshold, fallback behavior).
    OracleConfig,
    /// Contract-level max execution slippage (in basis points) for an asset class.
    AssetSlippage(Address),
    Template(String),
    TemplateNames,
    /// Persisted storage schema version; see `CURRENT_STORAGE_SCHEMA_VERSION`.
    SchemaVersion,
    /// Marks `Address` as a registered operator (scoped permission distinct
    /// from full Admin rights) when present and `true`.
    Operator(Address),
    /// Address nominated by the current admin via `propose_admin`, pending
    /// its own `accept_admin` call. Cleared once the transfer completes.
    /// Absence of this key means no admin transfer is in flight.
    PendingAdmin,
    /// Fixed-capacity ring buffer storing rebalance history per portfolio.
    RebalanceHistory(u64),
    /// Stored admin-configurable max assets limit per portfolio.
    MaxPortfolioAssets,
    /// Stored admin-configurable max portfolios limit per user.
    MaxPortfoliosPerUser,
    /// Portfolio count per user address.
    UserPortfolioCount(Address),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RebalanceRecord {
    pub timestamp: u64,
    pub trades: Map<Address, i128>,
    pub fee_paid: i128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RebalanceHistoryBuffer {
    pub records: Vec<RebalanceRecord>,
    pub capacity: u32,
}

impl RebalanceHistoryBuffer {
    pub fn new(env: &Env, capacity: u32) -> Self {
        Self {
            records: Vec::new(env),
            capacity,
        }
    }

    pub fn push(&mut self, record: RebalanceRecord) {
        self.records.push_back(record);
        if self.capacity > 0 && self.records.len() > self.capacity {
            self.records = self.records.slice(1..self.records.len());
        }
    }

    pub fn len(&self) -> u32 {
        self.records.len()
    }

    pub fn is_empty(&self) -> bool {
        self.records.is_empty()
    }
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DCAConfig {
    pub enabled: bool,
    pub amount: i128, // Fixed USDC amount per execution (in smallest units)
    pub interval: u64, // Execution interval in seconds
    pub next_execution: u64, // Timestamp of next scheduled execution
}


/// Contract error variants.
///
/// Every variant has at least one call site returning it:
/// - `InvalidAllocation` — allocation sum != 10000 bps (create, update, template)
/// - `RebalanceNotNeeded` — no candidate trades when portfolio has positive value
/// - `EmergencyStop` — contract-level emergency stop is active
/// - `CooldownActive` — rebalance attempted before cooldown elapses
/// - `StaleData` — NAV or DCA staleness, portfolio value calculation failure
/// - `ExcessiveDrift` — any asset drift exceeds 50% (safety guard)
/// - `AlreadyInitialized` — initialize called on an already-initialized contract
/// - `InvalidThreshold` — rebalance threshold or circuit breaker window out of range
/// - `InvalidSlippageTolerance` — slippage tolerance out of allowed range
/// - `SlippageExceeded` — per-asset, contract-level, or global slippage cap breached
/// - `TooManyAssets` — portfolio or template exceeds MAX_PORTFOLIO_ASSETS
/// - `StaleOraclePrice` — oracle price data is stale (AssetSkipReason::StalePrice)
/// - `InvalidAssetThreshold` — per-portfolio circuit breaker spike threshold out of range
/// - `InvariantViolation` — portfolio invariant check failed
/// - `InvalidAssetDecimals` — asset decimals missing or out of range
/// - `UnsupportedSlippagePolicyVersion` — unknown slippage policy version
/// - `InvalidWithdrawAmount` — deposit or withdraw amount <= 0
/// - `PortfolioPaused` — portfolio is inactive (user-paused or emergency)
/// - `InsufficientBalance` — withdraw amount exceeds current balance
/// - `MissingPrice` — oracle has no price for a required asset
/// - `PortfolioNotFound` — portfolio_id does not exist in storage
/// - `PortfolioStorageFootprintTooLarge` — portfolio XDR exceeds storage limit
/// - `PreviewUnavailable` — rebalance preview or queued config not available
/// - `InvalidCooldown` — DCA cooldown or strategy/DCA interval validation failure
/// - `AssetNotSupported` — asset not in portfolio's asset_decimals map
/// - `InvalidAmount` — DCA amount validation failure
/// - `InvalidAllocationSum` — stored allocations do not sum to 10000 bps
/// - `BatchTooLarge` — batch_rebalance exceeds MAX_BATCH_REBALANCE_PORTFOLIOS
/// - `InvalidOracleAddress` — reflector address does not implement Reflector interface
/// - `TimelockNotElapsed` — timelocked operation attempted before delay expires
/// - `InvalidSlippageLimit` — asset slippage limit exceeds MAX_ASSET_SLIPPAGE_BPS
/// - `InvalidPrice` — expected price <= 0 in slippage check
/// - `TemplateNotFound` — template name does not exist in registry
/// - `TemplateAlreadyExists` — template name already registered
/// - `TooManyTemplates` — template registry at MAX_TEMPLATES limit
/// - `Unauthorized` — caller is neither admin nor registered operator
/// - `NoPendingAdmin` — accept_admin called with no pending nomination
/// - `InvalidAdminProposal` — proposed admin is the current admin
#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    InvalidAllocation = 1,
    RebalanceNotNeeded = 2,
    EmergencyStop = 3,
    CooldownActive = 4,
    StaleData = 5,
    ExcessiveDrift = 6,
    AlreadyInitialized = 7,
    InvalidThreshold = 8,
    InvalidSlippageTolerance = 9,
    SlippageExceeded = 10,
    TooManyAssets = 11,
    StaleOraclePrice = 12,
    InvalidAssetThreshold = 13,
    InvariantViolation = 14,
    InvalidAssetDecimals = 15,
    UnsupportedSlippagePolicyVersion = 16,
    InvalidWithdrawAmount = 17,
    PortfolioPaused = 18,
    InsufficientBalance = 19,
    MissingPrice = 20,
    PortfolioNotFound = 21,
    PortfolioStorageFootprintTooLarge = 22,
    PreviewUnavailable = 23,
    InvalidCooldown = 24,
    AssetNotSupported = 25,
    InvalidAmount = 26,
    InvalidAllocationSum = 28,
    BatchTooLarge = 29,
    InvalidOracleAddress = 30,
    TimelockNotElapsed = 31,
    InvalidSlippageLimit = 32,
    InvalidPrice = 33,
    TemplateNotFound = 34,
    TemplateAlreadyExists = 35,
    TooManyTemplates = 36,
    InvalidSplitPercentage = 37,
    CannotMergeSamePortfolio = 38,
    PortfolioOwnerMismatch = 39,
    ArithmeticOverflow = 40,
    /// Caller authenticated successfully but is neither the contract admin
    /// nor a registered operator for an operator-eligible entrypoint.
    Unauthorized = 41,
    /// `accept_admin` was called while no admin transfer is in flight
    /// (`propose_admin` has never run, or the transfer already completed).
    NoPendingAdmin = 42,
    /// A proposed admin is required to differ from the current admin;
    /// re-proposing the incumbent would be a no-op transfer.
    InvalidAdminProposal = 43,
    /// Portfolio creation failed because the user reached the maximum allowed portfolios.
    TooManyPortfolios = 44,
}

pub(crate) fn prepare_rebalance_amount(
    amount: i128,
    fee_bps: u32,
    current_balance: i128,
) -> Result<(i128, i128, i128), Error> {
    let absolute_amount = amount.checked_abs().ok_or(Error::ArithmeticOverflow)?;
    let fee_amount = absolute_amount
        .checked_mul(fee_bps as i128)
        .ok_or(Error::ArithmeticOverflow)?
        / 10_000;
    let effective_amount = amount
        .checked_sub(fee_amount)
        .ok_or(Error::ArithmeticOverflow)?;
    let resulting_balance = current_balance
        .checked_add(effective_amount)
        .ok_or(Error::ArithmeticOverflow)?;

    Ok((absolute_amount, fee_amount, resulting_balance))
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BatchRebalanceResult {
    pub portfolio_id: u64,
    pub result: BatchRebalanceResultStatus,
}

// The `#[contracterror]` derive does not emit `SorobanArbitrary` impls, but
// `#[contracttype]` types that embed `Error` (e.g. `BatchRebalanceResultStatus`)
// require it when the `testutils` feature is active. Implement it manually,
// mapping an arbitrary `u32` contract error code onto the matching variant.
// Gate on the package `testutils` feature (NOT `cfg(test)`): the macros emit
// `SorobanArbitrary` code whenever `soroban-sdk/testutils` is enabled, which
// only happens here via this package's `testutils` feature (see Cargo.toml).
#[cfg(feature = "testutils")]
impl soroban_sdk::testutils::arbitrary::SorobanArbitrary for Error {
    type Prototype = u32;
}

#[cfg(feature = "testutils")]
impl soroban_sdk::TryFromVal<soroban_sdk::Env, u32> for Error {
    type Error = soroban_sdk::ConversionError;

    fn try_from_val(
        _env: &soroban_sdk::Env,
        val: &u32,
    ) -> Result<Self, soroban_sdk::ConversionError> {
        Self::try_from(soroban_sdk::Error::from_contract_error(*val))
            .map_err(|_| soroban_sdk::ConversionError)
    }
}

// The `#[contracttype]` derive builds the ScVec representation of tuple
// variants (e.g. `BatchRebalanceResultStatus::Failed(Error)`) by converting
// each payload element to an `ScVal` (`ScVec: TryFrom<(ScSymbol, &Error)>`).
// The `#[contracterror]` macro does not emit a `From<&Error> for ScVal`
// conversion, so provide one for the testutils-gated arbitrary code.
#[cfg(feature = "testutils")]
impl From<&Error> for soroban_sdk::xdr::ScVal {
    fn from(error: &Error) -> Self {
        soroban_sdk::xdr::ScVal::U32(*error as u32)
    }
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum BatchRebalanceResultStatus {
    Success,
    Failed(Error),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct QueuedFeeConfig {
    pub config: FeeConfig,
    pub execute_after: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct QueuedUpgrade {
    pub new_wasm_hash: BytesN<32>,
    pub execute_after: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum PortfolioOption {
    None,
    Some(Portfolio),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ConfigView {
    pub admin: Address,
    pub reflector_address: Address,
    pub emergency_stop: bool,
    pub portfolio: PortfolioOption,
}

#[repr(u32)]
pub enum CapabilityFlag {
    PerPortfolioSteward = 1 << 0,
    DifferentiatedPricing = 1 << 1,
    EmergencyStop = 1 << 2,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AssetValuation {
    pub asset: Address,
    pub quantity: i128,
    pub oracle_price: i128,
    pub usd_value: i128,
    pub target_pct: u32,
    pub current_pct: u32,
    pub drift: i32,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PortfolioValuation {
    pub total_usd_value: i128,
    pub assets: Vec<AssetValuation>,
}

/// Per-asset allocation drift computed from live oracle prices.
/// Only assets with available, non-stale oracle prices are included.
/// The `needs_rebalance` flag is `true` when this asset's drift exceeds the
/// portfolio's `rebalance_threshold`, matching exactly the check used by
/// `build_rebalance_preview` and `execute_rebalance`.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AssetDrift {
    /// The on-chain asset address.
    pub asset: Address,
    /// Current allocation in basis points (0–10 000), computed from live prices.
    pub current_pct: u32,
    /// Target allocation in basis points as stored in the portfolio.
    pub target_pct: u32,
    /// Absolute drift in basis points: |current_pct - target_pct|.
    pub drift_pct: u32,
    /// `true` when `drift_pct` exceeds the portfolio's rebalance threshold.
    pub needs_rebalance: bool,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct NavSnapshot {
    pub usd_nav: i128,
    pub sequence: u32,
    pub timestamp: u64,
}
