"""
BearShield Backtest — Strategy Simulation

Simulates all three layers of the BearShield vault strategy over historical data.

Usage:
    python strategy.py
    python strategy.py --start 2024-01-01 --end 2024-12-31
"""

import argparse
from dataclasses import dataclass, field
from datetime import datetime
from typing import Dict, List, Optional, Tuple

import numpy as np
import pandas as pd


# -------------------------------------------------------
# Config (mirrors TypeScript vault.config.ts)
# -------------------------------------------------------

@dataclass
class BacktestConfig:
    # Fees
    management_fee_annual: float = 0.01    # 1%
    performance_fee: float = 0.10          # 10% above HWM
    redemption_fee: float = 0.001          # 0.1%

    # Layer 1 limits
    l1_max_single_protocol: float = 0.50
    l1_min_single_protocol: float = 0.10
    l1_spike_boost: float = 0.40
    l1_rate_spike_zscore: float = 1.0
    l1_rate_compression_zscore: float = -0.5
    l1_ma_window_hours: int = 24
    l1_rebalance_cooldown_hours: float = 0.5

    # Layer 2 limits
    l2_min_funding_apy: float = 15.0
    l2_min_consecutive_periods: int = 3
    l2_min_oi_usd: float = 50e6
    l2_max_allocation: float = 0.30
    l2_initial_allocation: float = 0.10
    l2_ramp_step: float = 0.05
    l2_exit_funding_apy: float = 5.0
    l2_exit_price_move_pct: float = 8.0
    l2_exit_health_floor: float = 1.5
    l2_slippage: float = 0.003           # 0.3% slippage on entry/exit

    # Layer 3 thresholds
    vol_score_low: float = 0.3
    vol_score_high: float = 0.7
    hysteresis_periods: int = 2

    signal_weights: Dict[str, float] = field(default_factory=lambda: {
        "funding_magnitude": 0.30,
        "avg_utilization": 0.25,
        "rvol_24h": 0.30,
        "oi_change_rate": 0.15,
    })

    # Regime allocations
    regimes: Dict[str, Dict[str, float]] = field(default_factory=lambda: {
        "low_vol":   {"l1": 0.55, "l2": 0.30, "idle": 0.15},
        "normal":    {"l1": 0.70, "l2": 0.15, "idle": 0.15},
        "high_vol":  {"l1": 0.75, "l2": 0.00, "idle": 0.25},
    })

    # Risk
    max_monthly_drawdown_pct: float = 2.0
    idle_reserve_min: float = 0.10
    idle_reserve_max: float = 0.15

    # Execution
    tx_cost_usdc: float = 0.01    # ~$0.01 per transaction in SOL fees


# -------------------------------------------------------
# Vault state
# -------------------------------------------------------

@dataclass
class VaultSnapshot:
    timestamp: pd.Timestamp
    total_usdc: float
    idle_usdc: float
    l1_usdc: float
    l2_usdc: float
    regime: str
    composite_score: float
    l1_allocations: Dict[str, float]
    l2_position_open: bool
    l2_funding_apy: float
    l2_entry_price: float
    drawdown_pct: float
    fees_collected: float
    tx_count: int


# -------------------------------------------------------
# Main backtest engine
# -------------------------------------------------------

class BearShieldBacktest:
    def __init__(
        self,
        lending_data: Dict[str, pd.DataFrame],
        funding_data: pd.DataFrame,
        price_data: pd.DataFrame,
        config: BacktestConfig = None,
        initial_capital: float = 100_000,
    ):
        self.lending = lending_data
        self.funding = funding_data
        self.prices = price_data.set_index("timestamp").sort_index()
        self.cfg = config or BacktestConfig()
        self.initial_capital = initial_capital

        # State
        self.total_usdc = initial_capital
        self.idle_usdc = initial_capital
        self.l1_usdc: Dict[str, float] = {p: 0.0 for p in ["kamino", "save", "drift_lend", "jupiter_lend"]}
        self.l2_usdc = 0.0
        self.l2_open = False
        self.l2_entry_sol_price = 0.0
        self.l2_entry_funding_apy = 0.0
        self.l2_consecutive_periods = 0
        self.l2_low_funding_streak = 0

        # Regime state
        self.regime = "normal"
        self.hysteresis_below_high = 0
        self.hysteresis_below_normal = 0

        # HWM tracking (monthly drawdown budget)
        self.month_start_hwm = initial_capital
        self.current_month = None
        self.in_derisk_mode = False

        # Performance tracking
        self.nav_history: List[float] = []
        self.snapshots: List[VaultSnapshot] = []
        self.fees_collected = 0.0
        self.tx_count = 0
        self.hwm = initial_capital  # All-time HWM for performance fee

        # Normalization history
        self._norm_history: Dict[str, List[float]] = {
            k: [] for k in ["funding_magnitude", "avg_utilization", "rvol_24h", "oi_change_rate"]
        }

        # Layer 1 rate history
        self._rate_history: Dict[str, List[float]] = {
            p: [] for p in ["kamino", "save", "drift_lend", "jupiter_lend"]
        }
        self._l1_last_rebalance_idx = -9999

    # -------------------------------------------------------
    # Run simulation
    # -------------------------------------------------------

    def run(self, timestamps: pd.DatetimeIndex) -> pd.DataFrame:
        print(f"Running backtest: {timestamps[0]} → {timestamps[-1]}")
        print(f"Initial capital: ${self.initial_capital:,.0f}")

        for i, ts in enumerate(timestamps):
            self._step(i, ts)

            if i % 720 == 0:  # Progress every 30 days (hourly steps)
                nav = self.total_usdc
                ret = (nav / self.initial_capital - 1) * 100
                print(f"  {ts.date()} | NAV: ${nav:,.0f} | Return: {ret:.2f}% | Regime: {self.regime}")

        return self._build_results_df()

    def _step(self, i: int, ts: pd.Timestamp) -> None:
        # Accrue management fee (hourly fraction of annual)
        self._accrue_management_fee()

        # Get current market data
        lending_rates = self._get_lending_rates(ts)
        funding = self._get_funding_rate(ts)
        sol_price = self._get_sol_price(ts)
        rvol = self._get_rvol(ts)

        # Update monthly HWM
        self._update_monthly_hwm(ts)

        # Layer 3: compute regime
        regime, score = self._assess_regime(lending_rates, funding, rvol, sol_price, ts)

        # Layer 1 rate history (for MA signal)
        for protocol, rate in lending_rates.items():
            self._rate_history[protocol].append(rate)
            if len(self._rate_history[protocol]) > self.cfg.l1_ma_window_hours:
                self._rate_history[protocol].pop(0)

        # Layer 2: manage delta-neutral position
        if self.l2_open:
            self._manage_l2_position(funding, sol_price, regime, i)
        else:
            self._check_l2_entry(funding, sol_price, regime, i)

        # Layer 1: rebalance lending (every 30 min = every 0.5h step)
        if i - self._l1_last_rebalance_idx >= self.cfg.l1_rebalance_cooldown_hours:
            self._rebalance_l1(lending_rates, regime, i)
            self._l1_last_rebalance_idx = i

        # Accrue yield
        self._accrue_yield(lending_rates, funding, sol_price)

        # Record snapshot
        self._record_snapshot(ts, regime, score, funding, sol_price)

    # -------------------------------------------------------
    # Layer 3
    # -------------------------------------------------------

    def _assess_regime(
        self,
        lending_rates: Dict[str, float],
        funding: Optional[pd.Series],
        rvol: float,
        sol_price: float,
        ts: pd.Timestamp,
    ) -> Tuple[str, float]:
        funding_mag = abs(funding["funding_rate_apy"]) if funding is not None else 0
        avg_util = np.mean([r / 25 for r in lending_rates.values()])  # normalize to rough 0-1
        oi_change = abs(funding["oi_change_rate"]) if funding is not None and "oi_change_rate" in funding.index else 0

        for key, val in [("funding_magnitude", funding_mag), ("avg_utilization", avg_util),
                         ("rvol_24h", rvol), ("oi_change_rate", oi_change)]:
            self._norm_history[key].append(val)
            if len(self._norm_history[key]) > 100:
                self._norm_history[key].pop(0)

        fn = self._normalize
        score = (
            self.cfg.signal_weights["funding_magnitude"] * fn("funding_magnitude", funding_mag) +
            self.cfg.signal_weights["avg_utilization"] * fn("avg_utilization", avg_util) +
            self.cfg.signal_weights["rvol_24h"] * fn("rvol_24h", rvol) +
            self.cfg.signal_weights["oi_change_rate"] * fn("oi_change_rate", oi_change)
        )

        # Upward transitions: immediate
        if score > self.cfg.vol_score_high and self.regime != "high_vol":
            self.hysteresis_below_high = 0
            self.regime = "high_vol"
        elif score > self.cfg.vol_score_low and self.regime == "low_vol":
            self.regime = "normal"

        # Downward transitions: hysteresis
        elif self.regime == "high_vol":
            if score <= self.cfg.vol_score_high:
                self.hysteresis_below_high += 1
                if self.hysteresis_below_high >= self.cfg.hysteresis_periods:
                    self.hysteresis_below_high = 0
                    self.regime = "low_vol" if score <= self.cfg.vol_score_low else "normal"
            else:
                self.hysteresis_below_high = 0

        elif self.regime == "normal":
            if score <= self.cfg.vol_score_low:
                self.hysteresis_below_normal += 1
                if self.hysteresis_below_normal >= self.cfg.hysteresis_periods:
                    self.hysteresis_below_normal = 0
                    self.regime = "low_vol"
            else:
                self.hysteresis_below_normal = 0

        return self.regime, score

    # -------------------------------------------------------
    # Layer 2 management
    # -------------------------------------------------------

    def _check_l2_entry(
        self,
        funding: Optional[pd.Series],
        sol_price: float,
        regime: str,
        step: int,
    ) -> None:
        if funding is None or regime == "high_vol":
            self.l2_consecutive_periods = 0
            return

        if (funding["funding_rate_apy"] >= self.cfg.l2_min_funding_apy and
                funding.get("open_interest_usd", 0) >= self.cfg.l2_min_oi_usd):
            self.l2_consecutive_periods += 1
        else:
            self.l2_consecutive_periods = 0
            return

        if self.l2_consecutive_periods >= self.cfg.l2_min_consecutive_periods:
            target_alloc = self.cfg.regimes[regime]["l2"]
            entry_usdc = min(
                self.idle_usdc * 0.9,  # don't use all idle
                self.total_usdc * self.cfg.l2_initial_allocation,
                self.total_usdc * target_alloc,
            )
            if entry_usdc < 100:
                return

            # Entry cost: slippage on spot buy
            slippage_cost = entry_usdc * self.cfg.l2_slippage
            entry_usdc -= slippage_cost
            self.tx_count += 2  # spot buy + perp open

            self.idle_usdc -= entry_usdc + slippage_cost
            self.l2_usdc = entry_usdc
            self.l2_open = True
            self.l2_entry_sol_price = sol_price
            self.l2_entry_funding_apy = funding["funding_rate_apy"]
            self.l2_low_funding_streak = 0

    def _manage_l2_position(
        self,
        funding: Optional[pd.Series],
        sol_price: float,
        regime: str,
        step: int,
    ) -> None:
        # Check exit conditions
        if regime == "high_vol":
            self._close_l2("regime_override", sol_price)
            return

        if funding is None:
            return

        if funding["funding_rate_apy"] < self.cfg.l2_exit_funding_apy:
            self.l2_low_funding_streak += 1
            if self.l2_low_funding_streak >= 2:
                self._close_l2("funding_rate_too_low", sol_price)
                return
        else:
            self.l2_low_funding_streak = 0

        # Price move check (simplified: compare to entry)
        if self.l2_entry_sol_price > 0:
            move = abs(sol_price - self.l2_entry_sol_price) / self.l2_entry_sol_price * 100
            if move > self.cfg.l2_exit_price_move_pct:
                self._close_l2("price_move", sol_price)
                return

        # Ramp up if favorable (every 8h period)
        if step % 8 == 0:
            target_alloc = self.cfg.regimes[regime]["l2"]
            max_l2_usdc = self.total_usdc * target_alloc
            ramp = self.total_usdc * self.cfg.l2_ramp_step
            if self.l2_usdc + ramp <= max_l2_usdc and self.idle_usdc >= ramp:
                self.idle_usdc -= ramp
                self.l2_usdc += ramp * (1 - self.cfg.l2_slippage)
                self.tx_count += 2

    def _close_l2(self, reason: str, sol_price: float) -> None:
        # Exit slippage
        slippage_cost = self.l2_usdc * self.cfg.l2_slippage
        recovered = self.l2_usdc - slippage_cost
        self.idle_usdc += recovered
        self.tx_count += 2  # perp close + spot sell
        self.l2_usdc = 0
        self.l2_open = False
        self.l2_consecutive_periods = 0
        self.l2_low_funding_streak = 0

    # -------------------------------------------------------
    # Layer 1 rebalance
    # -------------------------------------------------------

    def _rebalance_l1(
        self, lending_rates: Dict[str, float], regime: str, step: int
    ) -> None:
        target_l1_usdc = self.total_usdc * self.cfg.regimes[regime]["l1"]
        current_l1_total = sum(self.l1_usdc.values())

        # Compute target weights using rate z-scores
        weights = self._compute_l1_weights(lending_rates)

        # Rebalance
        for protocol, target_w in weights.items():
            target_usdc = target_l1_usdc * target_w
            current_usdc = self.l1_usdc[protocol]
            delta = target_usdc - current_usdc

            if abs(delta) < self.total_usdc * 0.01:  # 1% tolerance
                continue

            if delta > 0:
                # Deposit: take from idle
                deposit = min(delta, self.idle_usdc)
                self.idle_usdc -= deposit
                self.l1_usdc[protocol] += deposit
                self.tx_count += 1
            else:
                # Withdraw: add to idle
                withdraw = min(-delta, self.l1_usdc[protocol])
                self.l1_usdc[protocol] -= withdraw
                self.idle_usdc += withdraw
                self.tx_count += 1

    def _compute_l1_weights(self, rates: Dict[str, float]) -> Dict[str, float]:
        weights = {p: 0.25 for p in rates}  # equal-weight base

        for protocol, rate in rates.items():
            history = self._rate_history.get(protocol, [])
            if len(history) < 2:
                continue
            ma = np.mean(history)
            sigma = np.std(history)
            if sigma == 0:
                continue
            z = (rate - ma) / sigma

            if z > self.cfg.l1_rate_spike_zscore:
                weights[protocol] = min(
                    weights[protocol] + self.cfg.l1_spike_boost / max(
                        1, sum(1 for r in rates.values()
                               if len(self._rate_history.get(list(rates.keys())[0], [])) >= 2)
                    ),
                    self.cfg.l1_max_single_protocol,
                )
            elif z < self.cfg.l1_rate_compression_zscore:
                weights[protocol] = max(
                    weights[protocol] * 0.5, self.cfg.l1_min_single_protocol
                )

        # Normalize
        total = sum(weights.values())
        return {p: w / total for p, w in weights.items()}

    # -------------------------------------------------------
    # Yield accrual
    # -------------------------------------------------------

    def _accrue_yield(
        self,
        lending_rates: Dict[str, float],
        funding: Optional[pd.Series],
        sol_price: float,
    ) -> None:
        # Layer 1 lending yield (hourly fraction)
        for protocol, usdc in self.l1_usdc.items():
            apy = lending_rates.get(protocol, 0) / 100
            hourly_yield = usdc * apy / 8760
            self.l1_usdc[protocol] += hourly_yield

        # Layer 2 funding yield (8h payments, simplified to hourly accrual)
        if self.l2_open and funding is not None:
            apy = max(funding["funding_rate_apy"], 0) / 100
            hourly_yield = self.l2_usdc * apy / 8760
            self.l2_usdc += hourly_yield

        self._sync_total()

    def _accrue_management_fee(self) -> None:
        hourly_fee = self.total_usdc * self.cfg.management_fee_annual / 8760
        fee = min(hourly_fee, self.idle_usdc)
        self.idle_usdc -= fee
        self.fees_collected += fee
        self._sync_total()

        # Performance fee (check monthly in _record_snapshot)

    # -------------------------------------------------------
    # Monthly HWM + drawdown budget
    # -------------------------------------------------------

    def _update_monthly_hwm(self, ts: pd.Timestamp) -> None:
        month = ts.to_period("M")
        if month != self.current_month:
            self.current_month = month
            self.month_start_hwm = self.total_usdc
            self.in_derisk_mode = False

        drawdown = (self.month_start_hwm - self.total_usdc) / self.month_start_hwm * 100
        if drawdown > self.cfg.max_monthly_drawdown_pct and not self.in_derisk_mode:
            self.in_derisk_mode = True
            # Force unwind L2 if open
            if self.l2_open:
                sol_price_approx = self.l2_entry_sol_price  # Use entry as proxy
                self._close_l2("drawdown_budget", sol_price_approx)

    # -------------------------------------------------------
    # Data getters
    # -------------------------------------------------------

    def _get_lending_rates(self, ts: pd.Timestamp) -> Dict[str, float]:
        rates = {}
        for protocol, df in self.lending.items():
            df_ts = df.set_index("timestamp") if "timestamp" in df.columns else df
            try:
                idx = df_ts.index.get_indexer([ts], method="nearest")[0]
                rates[protocol] = float(df_ts.iloc[idx]["supply_apy"])
            except Exception:
                rates[protocol] = 4.0  # fallback
        return rates

    def _get_funding_rate(self, ts: pd.Timestamp) -> Optional[pd.Series]:
        df_8h = self.funding.set_index("timestamp")
        try:
            idx = df_8h.index.get_indexer([ts], method="nearest")[0]
            row = df_8h.iloc[idx].copy()

            # Add OI change rate
            if idx > 0:
                prev_oi = float(df_8h.iloc[idx - 1]["open_interest_usd"])
                curr_oi = float(row["open_interest_usd"])
                row["oi_change_rate"] = (curr_oi - prev_oi) / prev_oi if prev_oi > 0 else 0
            else:
                row["oi_change_rate"] = 0.0
            return row
        except Exception:
            return None

    def _get_sol_price(self, ts: pd.Timestamp) -> float:
        try:
            idx = self.prices.index.get_indexer([ts], method="nearest")[0]
            return float(self.prices.iloc[idx]["price"])
        except Exception:
            return 100.0

    def _get_rvol(self, ts: pd.Timestamp) -> float:
        try:
            idx = self.prices.index.get_indexer([ts], method="nearest")[0]
            return float(self.prices.iloc[idx].get("rvol_24h", 50.0))
        except Exception:
            return 50.0

    # -------------------------------------------------------
    # Helpers
    # -------------------------------------------------------

    def _sync_total(self) -> None:
        self.total_usdc = self.idle_usdc + sum(self.l1_usdc.values()) + self.l2_usdc

    def _normalize(self, key: str, value: float) -> float:
        history = self._norm_history[key]
        if len(history) < 2:
            return 0.5
        mn, mx = min(history), max(history)
        if mx == mn:
            return 0.5
        return max(0.0, min(1.0, (value - mn) / (mx - mn)))

    def _record_snapshot(
        self,
        ts: pd.Timestamp,
        regime: str,
        score: float,
        funding: Optional[pd.Series],
        sol_price: float,
    ) -> None:
        hwm_drawdown = (self.month_start_hwm - self.total_usdc) / self.month_start_hwm * 100

        # All-time HWM & performance fee
        if self.total_usdc > self.hwm:
            profit_above_hwm = self.total_usdc - self.hwm
            perf_fee = profit_above_hwm * self.cfg.performance_fee
            self.idle_usdc = max(0, self.idle_usdc - perf_fee)
            self.fees_collected += perf_fee
            self.hwm = self.total_usdc
            self._sync_total()

        self.nav_history.append(self.total_usdc)
        self.snapshots.append(VaultSnapshot(
            timestamp=ts,
            total_usdc=self.total_usdc,
            idle_usdc=self.idle_usdc,
            l1_usdc=sum(self.l1_usdc.values()),
            l2_usdc=self.l2_usdc,
            regime=regime,
            composite_score=score,
            l1_allocations=dict(self.l1_usdc),
            l2_position_open=self.l2_open,
            l2_funding_apy=float(funding["funding_rate_apy"]) if funding is not None else 0,
            l2_entry_price=self.l2_entry_sol_price,
            drawdown_pct=hwm_drawdown,
            fees_collected=self.fees_collected,
            tx_count=self.tx_count,
        ))

    def _build_results_df(self) -> pd.DataFrame:
        return pd.DataFrame([
            {
                "timestamp": s.timestamp,
                "nav": s.total_usdc,
                "idle_usdc": s.idle_usdc,
                "l1_usdc": s.l1_usdc,
                "l2_usdc": s.l2_usdc,
                "regime": s.regime,
                "composite_score": s.composite_score,
                "l2_open": s.l2_position_open,
                "l2_funding_apy": s.l2_funding_apy,
                "drawdown_pct": s.drawdown_pct,
                "fees_collected": s.fees_collected,
            }
            for s in self.snapshots
        ])
