# Contract event schema: committed rebalances

`execute_rebalance` and `admin_force_rebalance` emit one canonical
`("portfolio", "rebalance_committed")` event for each successfully committed
rebalance. Rejected calls do not produce a committed event; Soroban invocation
rollback keeps failed state changes and events from becoming observable.

## `rebalance_committed`

- **Topics**, in order: `(symbol_short!("portfolio"), Symbol::new(env, "rebalance_committed"))`.
- **Payload**, in order:
  1. `portfolio_id: u64` — the portfolio whose state was committed.
  2. `timestamp: u64` — the ledger timestamp used for this rebalance.
  3. `trades: Map<Address, i128>` — signed committed trade amount per asset. The map key is the asset contract address; the value is the signed amount for that asset.
  4. `resulting_balances: Map<Address, i128>` — complete balance snapshot after the committed trades and fees.
  5. `total_fee_paid: i128` — total fee collected across all trade legs.

The contract persists the updated portfolio and rebalance history, saves its NAV
snapshot, and then emits the legacy `("portfolio", "rebalanced")` notification
followed by exactly one `rebalance_committed` event. Consumers should treat the
detailed committed event as the canonical state transition: apply it once using
`portfolio_id`, and do not interpret the legacy notification as a second trade
outcome. The `trades` map preserves each asset's signed amount; a positive value
is an increase to the portfolio balance and a negative value is a decrease.
