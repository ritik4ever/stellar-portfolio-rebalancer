# Stellar Portfolio Rebalancer
 
<p align="center">
  <img src="https://img.shields.io/badge/Stellar-Reflector%20Protocol-blue" alt="Stellar" /> 
  <img src="https://img.shields.io/badge/Soroban-Smart%20Contracts-orange" alt="Soroban" />
  <img src="https://img.shields.io/badge/Backend-Node.js%20%2F%20Express%20%2F%20TypeScript-green" alt="Backend" />
  <img src="https://img.shields.io/badge/license-MIT-brightgreen" alt="License" />
</p>

[![GitHub Repo](https://img.shields.io/badge/repo-Stellar%20Portfolio%20Rebalancer-blue?style=flat-square)](https://github.com/ritik4ever/stellar-portfolio-rebalancer)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

**Docs:** [English](README.md) · [Español](docs/README.es.md) · [Português](docs/README.pt.md)

**UI languages:** English · Español · Português · Français · Deutsch

---

## Overview

Stellar Portfolio Rebalancer is an **intelligent DeFi portfolio management platform** built on Stellar that automatically rebalances crypto portfolios using real-time price data from Reflector oracles.  

It helps users maintain optimal asset allocation through automated rebalancing triggered by configurable drift thresholds while leveraging Stellar's fast, low-cost infrastructure.

---

## Features

* **Smart Rebalancing** – Automatic maintenance of target allocations based on threshold triggers.
* **Target-Weight Invariants & Bounds** – Portfolio allocations are strictly bounded (1..=10,000 bps per asset) and verified to sum to exactly 100% (10,000 bps) in integer units; under-allocation, over-allocation, or unauthorized submissions are rejected atomically, preserving stored weights, current balances, and contract funds unchanged while emitting events only for committed state transitions to allow unambiguous off-chain state reconstruction.
* **Bounded Drift Thresholds** – Portfolio thresholds are constrained to 1%–50%; an out-of-range threshold is rejected atomically, so no portfolio, balance or configuration is changed.
* **Admin-Gated Price Source** – Only the contract admin can change the oracle price source or its deviation bound; a rejected caller leaves the authorized oracle, balances and last accepted price unchanged.
* **Bounded Quote Freshness** – Oracle quotes are accepted up to 1 hour old; an older quote is stale, its asset is skipped, and the rebalance is blocked with `StaleOraclePrice`.
* **On-chain NAV Precision Boundaries** – `snapshot_nav` values integer token balances in integer 7-decimal USD units using checked `i128` arithmetic and truncation toward zero. Zero-balance assets contribute 0 without an oracle quote; a non-zero balance with no price fails explicitly with `MissingPrice` and stores no snapshot or event.
* **Multi-Wallet Support** – Compatible with Freighter, Rabet, xBull, and other Stellar wallets.
* **Real-Time Price Feeds** – Powered by Reflector oracles with API fallbacks.
* **Risk Management** – Circuit breakers, concentration limits, and volatility detection.
* **Professional UI** – Responsive interface with real-time portfolio visualization.
* **Portfolio Drift Chart UX Contract** – Signed zero/negative drift, the chart scale, and an as-of timestamp stay visible across time ranges.
  A late price update after a range change must expose retry or correction without duplicate actions or losing unrelated edits.
  Keyboard and screen-reader users must get named controls, retained focus, and state announcements.
  Controls and chart details must remain operable at 320px and 200% text size without horizontal clipping.
* **Demo Mode** – $10,000 simulated portfolio for testing.
* **Trust & Transparency** – Landing page summarizes architecture, risk controls, and observability; legal documents show a fixed version and effective date.
* **Rate-Limit Telemetry Scope (SPR-2026-399/400)** – Burst diagnostics will trace success, rejection, and upstream 429 outcomes with window, policy, retry signal, and a redacted correlation ID, with tests for threshold crossings and duplicate effects.
* **Contract Diagnostics Cache (SPR-2026-404/405)** – Diagnostics currently run per request with 5s Horizon health and contract-call timeouts; cache outcomes must record success, rejection, and RPC timeout with checked network, contract ID, result age, and a redacted correlation ID, with no duplicate effects.
* **Public Share Image Boundary (SPR-2026-406/407)** – `GET /portfolio/share/:hash/og.png` renders a 1200x630 PNG from the masked `publicShare.ts` view only; private balances must stay excluded, and screenshot render timeouts need bounded retry or an explicit unknown state without duplicating writes or transfers.
* **Verification Surface** – Exercise admin-gated `/contract/diagnostics` and the public OG route with testnet or mocks, asserting checked network, contract ID, result age, and shared fields only with a bounded error and no credential exposure.
* **Contract Diagnostics Scope (SPR-2026-401/403)** – Cache boundaries must preserve checked network, contract ID, and result age when a contract ID changes, including bounded RPC refresh and authorization checks.
* **Safe Verification** – These observability changes use testnet or mocks, leave unrelated rate-limit and rebalance behavior unchanged, and avoid exposing credentials in logs or responses.

---

## Project Roadmap

See where the Stellar Portfolio Rebalancer is headed!

| **Now** (Current Sprint) | **Next** (1-2 months) | **Later** (3-6+ months) |
| :--- | :--- | :--- |
| Core rebalancing algorithm | Portfolio dashboard | Mobile app |
| Reflector oracle integration | Historical reports | Custom strategies |
| Wallet connection stability | Notification system | DeFi integration |
| Bug fixes | Multi-asset support | Tax optimization |

**[View detailed roadmap →](docs/ROADMAP.md)**

---

## Architecture

```text
stellar-portfolio-rebalancer/
├── contracts/     # Soroban smart contracts
├── frontend/      # React + TypeScript frontend
├── backend/       # Node.js + Express API
├── deployment/    # Docker deployment files
├── scripts/       # Test, validation, and observability tooling
├── security/      # SBOM and npm audit baseline
├── terraform/     # AWS infrastructure (RDS, SNS, budgets)
└── docs/          # Documentation (including ADRs)

Core Terms
New contributors should read the glossary before deeper setup or contract work.

Portfolio: The user-managed allocation object tracked by portfolio_id.

Target Allocation, Rebalance Threshold, & Slippage Tolerance: The main contract parameters for automated rebalancing.

Reflector Oracle: The price source used by the contract for drift and rebalance decisioning.

Cooldown Period & Emergency Stop: Built-in safety controls for rebalances.

📘 Glossary Access: See docs/GLOSSARY.md for the central glossary and cross-links to contract, API, and deployment docs.

Tech Stack
Layer: Technology

Smart Contracts: Rust + Soroban

Frontend: React + TypeScript + Tailwind CSS

Backend: Node.js + Express + TypeScript

Price Data: Reflector + CoinGecko API. See [backend oracle quotes](backend/docs/oracle-quotes.md) for precision and fallback diagnostics.


Rust + Cargo

Soroban CLI

Stellar wallet (Freighter or Rabet recommended)

Installation
Bash
# Clone the repository
git clone [https://github.com/ritik4ever/stellar-portfolio-rebalancer.git](https://github.com/ritik4ever/stellar-portfolio-rebalancer.git)
cd stellar-portfolio-rebalancer

# Frontend Setup
cd frontend
npm install

# Backend Setup
cd ../backend
npm install

# Smart Contracts Setup
cd ../contracts
cargo build

Environment Setup
Bash
# Backend
cp backend/.env.example backend/.env

# Frontend
cp frontend/.env.example frontend/.env
Edit the .env files with your own configuration (contract addresses, API keys, etc.).

Environment Reference: Full backend environment reference can be found at docs/ENVIRONMENT.md.

API Versioning: The frontend HTTP client targets /api/v1/* for resource routes by default (VITE_API_VERSION=v1 in frontend/.env.example). JWT auth still uses /api/auth/*. See API.md for complete versioning details.

API Client Examples: Check out the Python API Client Example (or corresponding examples file).

Database Setup
PostgreSQL migrations are available for environments configured with DATABASE_URL or the PGHOST / PGDATABASE / PGUSER variables.

Bash
cd backend
npm run db:migrate                 # Apply migrations
npm run db:migrate -- --dry-run   # Preview migrations
Local Development: For local SQLite development, leave PostgreSQL variables unset and use DB_PATH instead. The default path is backend/data/portfolio.db. The backend creates the database file plus its parent directory automatically on startup. Fresh clones should not include any prebuilt .db, .db-wal, or .db-shm files.

Demo Seeding: SQLite demo data appears only when demo seeding is enabled through ENABLE_DEMO_DB_SEED or via Demo Mode. Otherwise, the local database starts empty and bootstraps from the checked-in schema and seed sources.

Email Notifications (Optional)
Gmail Config Example:

Code snippet
SMTP_HOST=smtp.gmail.com
SMTP_PORT=587
SMTP_SECURE=false
SMTP_USER=your-email@gmail.com
SMTP_PASS=your-app-password
SMTP_FROM=your-email@gmail.com
Other supported providers include SendGrid, Mailgun, and AWS SES.

Test Notifications:
```bash
curl -X POST http://localhost:3001/api/v1/notifications/test -H "Content-Type: application/json" -d '{"userId": "YOUR_STELLAR_ADDRESS"}'
```

Development
Start your local development servers:

Terminal 1 - Backend:

Bash
cd backend
npm run dev

Terminal 2 - Frontend:

Bash
cd frontend
npm run dev

Frontend Local URL: http://localhost:3000

Smart Contract Deployment
Bash
cd contracts

# Build contract
soroban contract build

# Deploy to testnet
soroban contract deploy \
  --wasm target/wasm32-unknown-unknown/release/portfolio_rebalancer.wasm \
  --source deployer \
  --network testnet

# Initialize contract
soroban contract invoke \
  --id YOUR_CONTRACT_ID \
  --source deployer \
  --network testnet \
  -- initialize \
  --admin YOUR_ADMIN_ADDRESS \
  --reflector_address CDSWUUXGPWDZG76ISK6SUCVPZJMD5YUV66J2FXFXFGDX25XKZJIEITAO
Contract Address Example: CCQ4LISQJFTZJKQDRJHRLXQ2UML45GVXUECN5NGSQKAT55JKAK2JAX7I

WASM Hash Verification
Before deploying, you can compute and audit the canonical SHA-256 hash of the compiled WASM contract to ensure reproducibility and security:

Bash
cd contracts
make hash
This target outputs the hash of both the release WASM and the optimized WASM (if available). The same hash calculation runs automatically on release/PR builds to simplify deployment audits.

Developer Resources:

Contract interface reference (functions, errors, type notes): contracts/CONTRACT_ABI.md

Common Soroban invoke commands and examples: docs/soroban-cookbook.md

Frontend compatibility & capability matrix (degradation mapping): docs/CONTRACT_CAPABILITY_MATRIX.md

Usage
📸 New to the platform? Check out our Visual Demo Walkthrough with step-by-step screenshots and detailed explanations.

Quick Start Workflow
Connect your Stellar wallet.

Create a portfolio and set target allocations (sum must equal 100%, maximum 10 assets per portfolio).

Configure rebalance thresholds (1–50%).

Volatility Detection: Pauses rebalancing during extreme market conditions.

Concentration Limits: Prevents over-allocation to single assets.

Circuit Breakers: Multiple safety checks before executing trades.

Notifications
Email and Webhook notifications for rebalancing events.

Event types: rebalance, circuit breaker, price movement, risk changes.

Configurable per user.

API Reference
Canonical: /api/v1/*

Legacy (Deprecated): /api/*
# Create portfolio
POST /api/v1/portfolio
Content-Type: application/json
{
  "userAddress": "STELLAR_ADDRESS",
  "allocations": {"XLM": 40, "USDC": 35, "BTC": 25},
  "threshold": 5
}

# Get portfolio
GET /api/v1/portfolio/:id

# Execute rebalance
POST /api/v1/portfolio/:id/rebalance

# Dry-run rebalance (read-only plan, no DB writes or contract call)
POST /api/v1/portfolio/:id/rebalance/dry-run

# Rebalance status
GET /api/v1/portfolio/:id/rebalance-status

# Subscribe to notifications
POST /api/v1/notifications/subscribe

# Get preferences
GET /api/v1/notifications/preferences?userId=STELLAR_ADDRESS

# Unsubscribe from notifications
DELETE /api/v1/notifications/unsubscribe?userId=STELLAR_ADDRESS

# Price Data Feeds
GET /api/v1/prices
GET /api/v1/portfolio/:id/rebalance-plan


Stellar DEX Integration
Real trades executed on Stellar testnet using @stellar/stellar-sdk.

Slippage-aware execution, partial fills, and automated rollback handling.

Rebalance history tracks outcomes and explicit slippage metrics.

Testing
Bash
# Full suite (backend + frontend + contracts)
npm test

# Frontend tests
cd frontend && npm test

# Backend tests
cd backend && npm test

# Smart contract tests (unit + property suites, incl. threshold-bounds, oracle-authorization, stale-quote, and target-weight event/regression suites)
cd contracts && cargo test --features testutils

# Smart contract gas benchmarks
cd contracts && make bench

Docker Deployment
Bash
docker compose -f deployment/docker-compose.yml config
docker compose -f deployment/docker-compose.yml build frontend backend
docker compose -f deployment/docker-compose.yml up --build -d

Contributing
See CONTRIBUTING.md for the canonical contributor guide. It includes minimum local setup, optional services (Redis, PostgreSQL, SMTP), test commands, API doc generation, queue worker expectations, and frontend E2E setup.



PR Requirement: Pull Requests must explicitly link to an open issue, or provide a detailed rationale when no issue exists. A block-level CI check strictly enforces this rule.

Quick Steps to Contribute:
Fork the repository.

Create a feature branch: git checkout -b feature/awesome-feature.

Follow the setup instructions in docs/CONTRIBUTING.md.

Ensure all local tests pass: cd backend && npm test && cd ../frontend && npm test.

Open a well-documented Pull Request.

Troubleshooting
Wallet Issues
Having trouble connecting your Stellar wallet? See the Wallet Troubleshooting FAQ for step-by-step fixes for:

"Wallet is not installed" errors

Connection timeouts and declines

Transaction signing failures

Network mismatch between wallet and app

Wallet-specific quirks (Freighter, Rabet, xBull)

Disconnected Wallet Behavior
Wondering what happens if you set up a portfolio and never reconnect? See [Disconnected Wallet Behavior](docs/DISCONNECTED_WALLET_BEHAVIOR.md) for a full explanation of how rebalancing authorization works and how to delegate signing authority to another address.

Common Setup Issues
See CONTRIBUTING.md §10 "Common setup failures" for backend, database, and environment issues.

License
This project is licensed under the MIT License.

Acknowledgments
Stellar Development Foundation

Reflector Protocol

Soroban

Community wallet integrations

Built with ❤️ for the Stellar ecosystem
