# BearShield Vault — Strategy Summary

**Multi-Regime Adaptive Yield Engine for Solana**
Ranger Finance Build-A-Bear Hackathon — Main Track + Drift Side Track

---

## Overview

BearShield is a USDC yield vault that dynamically allocates capital across three complementary strategies, shifting weight based on real-time market regime signals. Target: **8-15% net APY** with a **2% monthly drawdown budget**.

---

## Three-Layer Architecture

### Layer 1: Smart Lending Ladder
Always active. Monitors supply APY across **Kamino, Save, Drift Lend, and Jupiter Lend**. Uses a 24h mean-reversion signal (z-score) to overweight protocols experiencing rate spikes and reduce exposure to compressing rates. Rebalances every 30 minutes with a 1% allocation tolerance.

| Signal | Action |
|---|---|
| Rate > MA + 1σ | Boost allocation up to +40% of Layer 1 |
| Rate < MA - 0.5σ | Reduce to 10% minimum |
| Otherwise | Equal-weight (25% each) |

### Layer 2: Funding Rate Harvester (Delta-Neutral)
Active only when SOL-PERP funding on Drift is elevated. Opens a **delta-neutral** position: long SOL spot via Jupiter + short SOL-PERP on Drift. Collects the funding spread with no directional exposure.

**Entry** (all required):
- Funding rate ≥ 15% APY (annualized)
- Positive for 3+ consecutive 8h periods
- OI > $50M
- Regime not in High Vol

**Exit** (any trigger):
- Funding < 5% APY for 2 periods
- SOL moves > 8% in 4h
- Drift health factor < 1.5

### Layer 3: Volatility Regime Overlay
The "conductor" — computes a composite score every 5 minutes from 4 signals:

```
vol_score = 0.30 × norm(funding_magnitude)
          + 0.25 × norm(avg_utilization)
          + 0.30 × norm(sol_24h_rvol)
          + 0.15 × norm(oi_change_rate)
```

| Regime | Score | L1 | L2 | Idle |
|---|---|---|---|---|
| Low Vol | < 0.3 | 55% | 30% | 15% |
| Normal | 0.3–0.7 | 70% | 15% | 15% |
| High Vol | > 0.7 | 75% | 0% | 25% |

Upward transitions are **immediate** (safety first). Downward transitions require **2 consecutive readings** below threshold (hysteresis).

---

## Risk Controls

| Control | Limit |
|---|---|
| Monthly drawdown budget | 2% of month-start HWM → full de-risk |
| Single protocol (Layer 1) | Max 50% of L1 capital |
| Delta-neutral position | Max 30% of total TVL |
| Drift health factor | Exit at 1.5, emergency at 1.3 |
| Jupiter slippage | Max 0.3% |
| Idle reserve | 10–15% of TVL always maintained |
| Circuit breaker | Pause all new allocations if bot fails > 15m |
| Emergency override | Immediate High Vol if SOL -15% in 1h |

---

## Technical Stack

- **Vault**: Ranger Earn SDK (`@voltr/vault-sdk`)
- **Lending**: Lending Adaptor (Save, Kamino, Jupiter Lend), Drift Adaptor (Drift Lend)
- **Perps**: Drift Adaptor (`@drift-labs/sdk`)
- **Swaps**: Jupiter Adaptor (`@jup-ag/api`)
- **Oracle**: Pyth Network (`@pythnetwork/hermes-client`)
- **Bot**: TypeScript, Node.js, self-hosted on Railway/Fly.io
- **Backtest**: Python (pandas, numpy, matplotlib)

---

## Key Program IDs

| Program | Address |
|---|---|
| Ranger Vault | `vVoLTRjQmtFpiYoegx285Ze4gsLJ8ZxgFKVcuvmG1a8` |
| Lending Adaptor | `aVoLTRCRt3NnnchvLYH6rMYehJHwM5m45RmLBZq7PGz` |
| Drift Adaptor | `EBN93eXs5fHGBABuajQqdsKRkCgaqtJa8vEFD6vKXiP` |
| USDC Mint | `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v` |

---

## Deployment

```bash
# 1. Install dependencies
npm install

# 2. Configure environment
cp .env.example .env
# Fill in MANAGER_KEYPAIR, RPC_PRIMARY, etc.

# 3. Create vault on devnet
npm run setup:devnet

# 4. Register adaptors
npm run add-adaptors

# 5. Initialize strategies
npm run init-strategies

# 6. Start rebalancing bot
npm run dev

# 7. Run backtest
cd backtest
pip install -r requirements.txt
python run_backtest.py --start 2024-01-01 --end 2024-12-31 --plot
```

---

## Target Performance

| Metric | Target | Minimum |
|---|---|---|
| Net APY | > 12% | > 8% |
| Max Drawdown | < 1.5% | < 2% |
| Sharpe Ratio | > 2.0 | > 1.5 |
| Monthly Win Rate | > 90% | > 80% |
| Capital Utilization | > 80% | > 70% |
