# BearShield Vault

**Multi-Regime Adaptive Yield Engine for Solana**
Ranger Finance Build-A-Bear Hackathon — Main Track + Drift Side Track

> Accepts USDC deposits and dynamically allocates capital across three complementary yield layers, targeting 8-15% net APY with a 2% monthly drawdown budget.

---

## Architecture

```
┌─────────────────────────────────────────────────────┐
│                  BearShield Vault                   │
│                   (USDC Deposits)                   │
└──────────────────────┬──────────────────────────────┘
                       │
         ┌─────────────▼─────────────┐
         │  Layer 3: Regime Overlay  │  (every 5m)
         │  vol_score → Low/Normal/  │
         │  High Vol regime          │
         └──────┬──────────┬─────────┘
                │          │
    ┌───────────▼───┐  ┌───▼──────────────┐
    │  Layer 1      │  │  Layer 2         │
    │  Lending      │  │  Funding Rate    │
    │  Ladder       │  │  Harvester       │
    │               │  │  (Delta-Neutral) │
    │  Save         │  │                  │
    │  Kamino       │  │  Drift SOL-PERP  │
    │  Drift Lend   │  │  Short + Jupiter │
    │  Jupiter Lend │  │  SOL Spot Long   │
    └───────────────┘  └──────────────────┘
```

## Quick Start

```bash
# Install dependencies
npm install

# Copy and configure environment
cp .env.example .env

# Deploy vault (devnet)
npm run setup:devnet
npm run add-adaptors
npm run init-strategies

# Run bot
npm run dev

# Backtest
cd backtest && pip install -r requirements.txt
python run_backtest.py --plot
```

## Project Structure

```
bearshield-vault/
├── config/
│   └── vault.config.ts        # All strategy & risk parameters
├── src/
│   ├── types/index.ts         # Shared TypeScript types
│   ├── vault/
│   │   └── vaultClient.ts     # Ranger Earn SDK wrapper
│   └── bot/
│       ├── index.ts           # Main bot entry point (all loops)
│       ├── signals/
│       │   └── dataCollector.ts   # Lending rates, funding, Pyth oracle
│       ├── layers/
│       │   ├── layer1LendingLadder.ts   # Layer 1: smart lending
│       │   ├── layer2FundingHarvester.ts # Layer 2: delta-neutral
│       │   └── layer3RegimeOverlay.ts    # Layer 3: vol regime
│       └── utils/
│           ├── logger.ts
│           ├── connection.ts
│           └── alerts.ts
├── scripts/
│   ├── setup-vault.ts         # Create vault on-chain
│   ├── add-adaptors.ts        # Register adaptors
│   └── init-strategies.ts     # Initialize all 6 strategies
├── backtest/
│   ├── data_loader.py         # Historical data fetching + synthetic fallback
│   ├── strategy.py            # Full 3-layer simulation engine
│   ├── metrics.py             # Performance metrics & reporting
│   └── run_backtest.py        # CLI runner with charting
└── docs/
    └── STRATEGY.md            # Strategy documentation
```

## Strategy Summary

| Layer | Protocol | Purpose | Active When |
|---|---|---|---|
| L1 Lending | Save, Kamino, Drift, Jupiter | Baseline yield via mean-reversion allocation | Always |
| L2 Funding | Drift SOL-PERP + Jupiter Swap | Delta-neutral funding rate harvest | Funding > 15% APY |
| L3 Overlay | — | Capital allocation conductor | Always |

See [docs/STRATEGY.md](docs/STRATEGY.md) for full strategy documentation.

## Fee Structure

| Fee | Rate |
|---|---|
| Management | 1% annual |
| Performance | 10% above high water mark |
| Redemption | 0.1% |
| Withdrawal waiting period | 2 days (1 epoch) |

## Author

Rich (thunninisec) — Ranger Finance Build-A-Bear Hackathon 2026
