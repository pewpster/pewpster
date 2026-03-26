"""
BearShield Backtest — Main Runner

Usage:
    python run_backtest.py
    python run_backtest.py --start 2024-01-01 --end 2024-12-31 --capital 1000000
    python run_backtest.py --use-cache --plot
"""

import argparse
import sys
from datetime import datetime
from pathlib import Path

import pandas as pd
import numpy as np

from data_loader import (
    load_kamino_usdc_rates,
    load_save_usdc_rates,
    load_drift_lend_usdc_rates,
    load_drift_funding_rates,
    load_sol_prices,
)
from strategy import BearShieldBacktest, BacktestConfig
from metrics import compute_metrics, print_report


def parse_args():
    parser = argparse.ArgumentParser(description="BearShield Vault Backtest")
    parser.add_argument(
        "--start", default="2024-01-01",
        help="Backtest start date (YYYY-MM-DD)"
    )
    parser.add_argument(
        "--end", default="2024-12-31",
        help="Backtest end date (YYYY-MM-DD)"
    )
    parser.add_argument(
        "--capital", type=float, default=100_000,
        help="Initial capital in USDC"
    )
    parser.add_argument(
        "--use-cache", action="store_true", default=True,
        help="Use cached data if available"
    )
    parser.add_argument(
        "--plot", action="store_true", default=False,
        help="Generate performance charts"
    )
    parser.add_argument(
        "--out", default="results",
        help="Output directory for results CSV"
    )
    return parser.parse_args()


def main():
    args = parse_args()

    start = datetime.fromisoformat(args.start)
    end = datetime.fromisoformat(args.end)

    print(f"\nBearShield Vault Backtest")
    print(f"Period: {start.date()} → {end.date()}")
    print(f"Initial Capital: ${args.capital:,.0f}\n")

    # Load data
    print("Loading market data...")
    lending_data = {
        "kamino":      load_kamino_usdc_rates(start, end, use_cache=args.use_cache),
        "save":        load_save_usdc_rates(start, end, use_cache=args.use_cache),
        "drift_lend":  load_drift_lend_usdc_rates(start, end, use_cache=args.use_cache),
        "jupiter_lend": load_kamino_usdc_rates(start, end, use_cache=args.use_cache),  # proxy
    }

    for name, df in lending_data.items():
        print(f"  {name}: {len(df)} hourly samples")

    funding_data = load_drift_funding_rates(start, end, use_cache=args.use_cache)
    print(f"  drift_funding: {len(funding_data)} 8h periods")

    price_data = load_sol_prices(start, end, use_cache=args.use_cache)
    print(f"  sol_prices: {len(price_data)} hourly bars")

    # Build simulation timestamps (hourly)
    timestamps = pd.date_range(start, end, freq="1h", tz="UTC")

    # Run backtest
    print(f"\nRunning simulation ({len(timestamps)} steps)...")
    config = BacktestConfig()
    backtest = BearShieldBacktest(
        lending_data=lending_data,
        funding_data=funding_data,
        price_data=price_data,
        config=config,
        initial_capital=args.capital,
    )
    results = backtest.run(timestamps)

    # Compute & print metrics
    metrics = compute_metrics(results, initial_capital=args.capital)
    print_report(metrics, initial_capital=args.capital)

    # Save results
    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)

    results_path = out_dir / f"backtest_{args.start}_{args.end}.csv"
    results.to_csv(results_path, index=False)
    print(f"Results saved to {results_path}")

    metrics_df = pd.DataFrame([metrics])
    metrics_path = out_dir / f"metrics_{args.start}_{args.end}.csv"
    metrics_df.to_csv(metrics_path, index=False)
    print(f"Metrics saved to {metrics_path}")

    # Optionally plot
    if args.plot:
        plot_results(results, metrics, args.capital, args.start, args.end, out_dir)

    return metrics


def plot_results(
    results: pd.DataFrame,
    metrics: dict,
    initial_capital: float,
    start: str,
    end: str,
    out_dir: Path,
) -> None:
    try:
        import matplotlib.pyplot as plt
        import matplotlib.gridspec as gridspec
    except ImportError:
        print("matplotlib not installed. Skipping plots.")
        return

    fig = plt.figure(figsize=(16, 12))
    fig.suptitle(
        f"BearShield Vault Backtest {start} → {end}\n"
        f"Net APY: {metrics['net_apy_pct']:.1f}% | Sharpe: {metrics['sharpe_ratio']:.2f} | "
        f"Max DD: {metrics['max_drawdown_pct']:.2f}%",
        fontsize=14,
        fontweight="bold",
    )

    gs = gridspec.GridSpec(3, 2, hspace=0.4, wspace=0.3)

    # 1. NAV over time
    ax1 = fig.add_subplot(gs[0, :])
    ax1.plot(results["timestamp"], results["nav"], color="#2563eb", lw=1.5)
    ax1.axhline(initial_capital, color="gray", linestyle="--", lw=0.8, label="Initial")
    ax1.set_title("Vault NAV (USDC)")
    ax1.set_ylabel("USDC")
    ax1.legend()
    ax1.grid(True, alpha=0.3)

    # 2. Capital allocation breakdown
    ax2 = fig.add_subplot(gs[1, 0])
    ax2.stackplot(
        results["timestamp"],
        results["idle_usdc"],
        results["l1_usdc"],
        results["l2_usdc"],
        labels=["Idle", "Layer 1 Lending", "Layer 2 Funding"],
        colors=["#94a3b8", "#3b82f6", "#10b981"],
        alpha=0.8,
    )
    ax2.set_title("Capital Allocation")
    ax2.set_ylabel("USDC")
    ax2.legend(fontsize=8)
    ax2.grid(True, alpha=0.3)

    # 3. Drawdown
    nav = results["nav"].values
    running_max = np.maximum.accumulate(nav)
    drawdown = (nav - running_max) / running_max * 100
    ax3 = fig.add_subplot(gs[1, 1])
    ax3.fill_between(results["timestamp"], drawdown, 0, color="#ef4444", alpha=0.5)
    ax3.axhline(-2, color="red", linestyle="--", lw=0.8, label="Budget (-2%)")
    ax3.set_title("Drawdown")
    ax3.set_ylabel("%")
    ax3.legend()
    ax3.grid(True, alpha=0.3)

    # 4. Regime timeline
    regime_map = {"low_vol": 0, "normal": 1, "high_vol": 2}
    regime_vals = results["regime"].map(regime_map).fillna(1)
    ax4 = fig.add_subplot(gs[2, 0])
    ax4.fill_between(
        results["timestamp"], regime_vals, step="post",
        color="#f59e0b", alpha=0.7
    )
    ax4.set_yticks([0, 1, 2])
    ax4.set_yticklabels(["Low Vol", "Normal", "High Vol"])
    ax4.set_title("Volatility Regime")
    ax4.grid(True, alpha=0.3)

    # 5. Layer 2 funding APY when open
    l2_mask = results["l2_open"]
    l2_apy = results["l2_funding_apy"].where(l2_mask, other=np.nan)
    ax5 = fig.add_subplot(gs[2, 1])
    ax5.plot(results["timestamp"], l2_apy, color="#10b981", lw=0.8)
    ax5.axhline(15, color="green", linestyle="--", lw=0.8, label="Entry threshold (15%)")
    ax5.axhline(5, color="orange", linestyle="--", lw=0.8, label="Exit threshold (5%)")
    ax5.set_title("Layer 2 Funding APY (when open)")
    ax5.set_ylabel("APY %")
    ax5.legend(fontsize=8)
    ax5.grid(True, alpha=0.3)

    chart_path = out_dir / f"chart_{start}_{end}.png"
    plt.savefig(chart_path, dpi=150, bbox_inches="tight")
    print(f"Chart saved to {chart_path}")
    plt.close()


if __name__ == "__main__":
    main()
