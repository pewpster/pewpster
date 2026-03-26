"""
BearShield Backtest — Performance Metrics

Computes and reports all performance statistics from a simulation result DataFrame.
"""

import numpy as np
import pandas as pd
from typing import Dict


def compute_metrics(df: pd.DataFrame, initial_capital: float = 100_000) -> Dict[str, float]:
    """
    Compute all performance metrics from backtest results.

    Parameters
    ----------
    df : DataFrame with columns [timestamp, nav, ...]
    initial_capital : Starting USDC

    Returns
    -------
    Dict of metric name → value
    """
    nav = df["nav"].values
    timestamps = pd.to_datetime(df["timestamp"])

    # --- Returns ---
    total_return = (nav[-1] / nav[0]) - 1
    n_years = (timestamps.iloc[-1] - timestamps.iloc[0]).days / 365.25
    net_apy = (1 + total_return) ** (1 / n_years) - 1 if n_years > 0 else 0

    # Hourly returns
    hourly_returns = np.diff(nav) / nav[:-1]
    annualized_vol = np.std(hourly_returns) * np.sqrt(8760) if len(hourly_returns) > 1 else 0

    # --- Drawdown ---
    running_max = np.maximum.accumulate(nav)
    drawdowns = (nav - running_max) / running_max * 100
    max_drawdown = drawdowns.min()

    # Monthly max drawdowns
    df_copy = df.copy()
    df_copy["timestamp"] = timestamps
    df_copy["month"] = df_copy["timestamp"].dt.to_period("M")
    monthly_max_dd = df_copy.groupby("month").apply(
        lambda g: _calc_max_drawdown(g["nav"].values)
    )
    avg_monthly_dd = monthly_max_dd.mean()
    max_monthly_dd = monthly_max_dd.min()

    # --- Risk-adjusted returns ---
    risk_free_hourly = 0.05 / 8760  # 5% annual risk-free
    excess_returns = hourly_returns - risk_free_hourly
    sharpe = (
        np.mean(excess_returns) / np.std(excess_returns) * np.sqrt(8760)
        if np.std(excess_returns) > 0 else 0
    )

    downside_returns = excess_returns[excess_returns < 0]
    sortino = (
        np.mean(excess_returns) / np.std(downside_returns) * np.sqrt(8760)
        if len(downside_returns) > 0 and np.std(downside_returns) > 0 else 0
    )

    calmar = net_apy / abs(max_drawdown / 100) if max_drawdown < 0 else float("inf")

    # --- Layer 2 analysis ---
    l2_entries = int(df["l2_open"].diff().fillna(0).gt(0).sum()) if "l2_open" in df else 0
    l2_time_pct = df["l2_open"].mean() * 100 if "l2_open" in df else 0
    avg_l2_funding_when_open = (
        df[df["l2_open"]]["l2_funding_apy"].mean() if "l2_open" in df and df["l2_open"].any() else 0
    )

    # --- Regime distribution ---
    regime_dist: Dict[str, float] = {}
    if "regime" in df.columns:
        regime_dist = (df["regime"].value_counts(normalize=True) * 100).to_dict()

    # --- Capital utilization ---
    capital_utilization = (
        (df["l1_usdc"] + df["l2_usdc"]) / df["nav"] * 100
    ).mean() if "l1_usdc" in df else 0

    # --- Monthly win rate ---
    monthly_nav = df_copy.groupby("month")["nav"].last()
    monthly_returns = monthly_nav.pct_change().dropna()
    monthly_win_rate = (monthly_returns > 0).mean() * 100

    # --- Fee drag ---
    total_fees = df["fees_collected"].iloc[-1] if "fees_collected" in df else 0
    fee_drag = total_fees / initial_capital * 100

    return {
        "total_return_pct": total_return * 100,
        "net_apy_pct": net_apy * 100,
        "annualized_vol_pct": annualized_vol * 100,
        "sharpe_ratio": sharpe,
        "sortino_ratio": sortino,
        "calmar_ratio": calmar,
        "max_drawdown_pct": max_drawdown,
        "avg_monthly_max_drawdown_pct": avg_monthly_dd,
        "worst_monthly_drawdown_pct": max_monthly_dd,
        "monthly_win_rate_pct": monthly_win_rate,
        "capital_utilization_pct": capital_utilization,
        "l2_entries": l2_entries,
        "l2_time_in_market_pct": l2_time_pct,
        "avg_l2_funding_apy_when_open": avg_l2_funding_when_open,
        "total_fees_usdc": total_fees,
        "fee_drag_pct": fee_drag,
        "n_years": n_years,
        "regime_low_vol_pct": regime_dist.get("low_vol", 0),
        "regime_normal_pct": regime_dist.get("normal", 0),
        "regime_high_vol_pct": regime_dist.get("high_vol", 0),
    }


def print_report(metrics: Dict[str, float], initial_capital: float) -> None:
    """Pretty-print the performance report."""
    print("\n" + "=" * 60)
    print("  BEARSHIELD VAULT — BACKTEST PERFORMANCE REPORT")
    print("=" * 60)

    print(f"\n  Capital: ${initial_capital:,.0f} initial")
    print(f"  Period:  {metrics['n_years']:.1f} years\n")

    print("  RETURNS")
    print(f"    Net APY:          {metrics['net_apy_pct']:>8.2f}%")
    print(f"    Total Return:     {metrics['total_return_pct']:>8.2f}%")
    print(f"    Annualized Vol:   {metrics['annualized_vol_pct']:>8.2f}%")

    print("\n  RISK")
    print(f"    Max Drawdown:     {metrics['max_drawdown_pct']:>8.2f}%")
    print(f"    Worst Month DD:   {metrics['worst_monthly_drawdown_pct']:>8.2f}%")
    print(f"    Monthly Win Rate: {metrics['monthly_win_rate_pct']:>8.1f}%")

    print("\n  RISK-ADJUSTED")
    print(f"    Sharpe Ratio:     {metrics['sharpe_ratio']:>8.2f}")
    print(f"    Sortino Ratio:    {metrics['sortino_ratio']:>8.2f}")
    print(f"    Calmar Ratio:     {metrics['calmar_ratio']:>8.2f}")

    print("\n  LAYER 2")
    print(f"    Entries:          {metrics['l2_entries']:>8.0f}")
    print(f"    Time in Market:   {metrics['l2_time_in_market_pct']:>8.1f}%")
    print(f"    Avg Funding APY:  {metrics['avg_l2_funding_apy_when_open']:>8.2f}%")

    print("\n  REGIMES")
    print(f"    Low Vol:          {metrics['regime_low_vol_pct']:>8.1f}%")
    print(f"    Normal:           {metrics['regime_normal_pct']:>8.1f}%")
    print(f"    High Vol:         {metrics['regime_high_vol_pct']:>8.1f}%")

    print("\n  FEES & UTILIZATION")
    print(f"    Total Fees:       ${metrics['total_fees_usdc']:>8,.0f}")
    print(f"    Fee Drag:         {metrics['fee_drag_pct']:>8.2f}%")
    print(f"    Capital Util:     {metrics['capital_utilization_pct']:>8.1f}%")

    # Target comparison
    print("\n  TARGET vs ACTUAL")
    targets = {
        "Net APY": (8, 12, metrics["net_apy_pct"]),
        "Max Drawdown": (None, -2, metrics["max_drawdown_pct"]),
        "Sharpe Ratio": (1.5, 2.0, metrics["sharpe_ratio"]),
        "Monthly Win Rate": (80, 90, metrics["monthly_win_rate_pct"]),
        "Capital Utilization": (70, 80, metrics["capital_utilization_pct"]),
    }

    for name, (min_t, tgt, actual) in targets.items():
        if name == "Max Drawdown":
            status = "✓ PASS" if actual > tgt else "✗ FAIL"
            print(f"    {name:<20} Target: >{tgt}%  Actual: {actual:.2f}%  {status}")
        else:
            status = "✓ PASS" if actual >= tgt else ("~ WARN" if actual >= min_t else "✗ FAIL")
            print(f"    {name:<20} Target: {tgt}   Actual: {actual:.2f}  {status}")

    print("=" * 60 + "\n")


def _calc_max_drawdown(nav: np.ndarray) -> float:
    if len(nav) < 2:
        return 0.0
    running_max = np.maximum.accumulate(nav)
    drawdowns = (nav - running_max) / running_max * 100
    return drawdowns.min()
