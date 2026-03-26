"""
BearShield Backtest — Data Loader

Fetches and caches historical data for:
  - USDC lending rates (Kamino, Save, Drift, Jupiter Lend)
  - SOL-PERP funding rates (Drift)
  - SOL/USD price (Birdeye / Pyth historical)

Data is stored as CSV files under backtest/data/ for reproducibility.
"""

import os
import json
import requests
import pandas as pd
import numpy as np
from datetime import datetime, timedelta
from pathlib import Path

DATA_DIR = Path(__file__).parent / "data"
DATA_DIR.mkdir(exist_ok=True)


# -------------------------------------------------------
# Lending rate data
# -------------------------------------------------------

def load_kamino_usdc_rates(
    start: datetime, end: datetime, use_cache: bool = True
) -> pd.DataFrame:
    """
    Fetches historical USDC supply APY from Kamino.
    Returns DataFrame with columns: [timestamp, supply_apy, utilization_rate].
    """
    cache_path = DATA_DIR / "kamino_usdc_rates.csv"
    if use_cache and cache_path.exists():
        df = pd.read_csv(cache_path, parse_dates=["timestamp"])
        return df[(df["timestamp"] >= start) & (df["timestamp"] <= end)].reset_index(drop=True)

    # Kamino historical metrics API
    url = "https://api.kamino.finance/metrics/history"
    params = {
        "market": "USDC",
        "from": int(start.timestamp()),
        "to": int(end.timestamp()),
        "resolution": "1h",
    }

    try:
        resp = requests.get(url, params=params, timeout=30)
        resp.raise_for_status()
        data = resp.json()

        rows = [
            {
                "timestamp": pd.Timestamp(r["timestamp"], unit="s", tz="UTC"),
                "supply_apy": r.get("supplyAPR", 0) * 100,
                "utilization_rate": r.get("utilizationRate", 0),
                "protocol": "kamino",
            }
            for r in data.get("metrics", [])
        ]
        df = pd.DataFrame(rows)
        df.to_csv(cache_path, index=False)
        return df
    except Exception as e:
        print(f"[WARN] Kamino data fetch failed: {e}. Generating synthetic data.")
        return _synthetic_lending_rates("kamino", start, end)


def load_save_usdc_rates(
    start: datetime, end: datetime, use_cache: bool = True
) -> pd.DataFrame:
    cache_path = DATA_DIR / "save_usdc_rates.csv"
    if use_cache and cache_path.exists():
        df = pd.read_csv(cache_path, parse_dates=["timestamp"])
        return df[(df["timestamp"] >= start) & (df["timestamp"] <= end)].reset_index(drop=True)

    try:
        url = "https://api.save.finance/v1/history/USDC"
        resp = requests.get(url, timeout=30)
        resp.raise_for_status()
        data = resp.json()

        rows = [
            {
                "timestamp": pd.Timestamp(r["timestamp"], unit="s", tz="UTC"),
                "supply_apy": float(r.get("supplyApy", 0)) * 100,
                "utilization_rate": float(r.get("utilizationRate", 0)),
                "protocol": "save",
            }
            for r in data.get("data", [])
        ]
        df = pd.DataFrame(rows)
        df.to_csv(cache_path, index=False)
        return df
    except Exception as e:
        print(f"[WARN] Save data fetch failed: {e}. Generating synthetic data.")
        return _synthetic_lending_rates("save", start, end)


def load_drift_lend_usdc_rates(
    start: datetime, end: datetime, use_cache: bool = True
) -> pd.DataFrame:
    cache_path = DATA_DIR / "drift_lend_usdc_rates.csv"
    if use_cache and cache_path.exists():
        df = pd.read_csv(cache_path, parse_dates=["timestamp"])
        return df[(df["timestamp"] >= start) & (df["timestamp"] <= end)].reset_index(drop=True)

    try:
        url = "https://data.api.drift.trade/spot/depositRateHistory"
        params = {"market": "USDC", "resolution": "1h"}
        resp = requests.get(url, params=params, timeout=30)
        resp.raise_for_status()
        data = resp.json()

        rows = [
            {
                "timestamp": pd.Timestamp(r["ts"], unit="s", tz="UTC"),
                "supply_apy": r.get("depositRate", 0) * 100,
                "utilization_rate": r.get("utilizationRate", 0),
                "protocol": "drift_lend",
            }
            for r in data.get("records", [])
        ]
        df = pd.DataFrame(rows)
        df.to_csv(cache_path, index=False)
        return df
    except Exception as e:
        print(f"[WARN] Drift lend data fetch failed: {e}. Generating synthetic data.")
        return _synthetic_lending_rates("drift_lend", start, end)


# -------------------------------------------------------
# Drift funding rate data
# -------------------------------------------------------

def load_drift_funding_rates(
    start: datetime, end: datetime, use_cache: bool = True
) -> pd.DataFrame:
    """
    Returns DataFrame: [timestamp, funding_rate_8h, funding_rate_apy,
                         open_interest_usd, is_positive]
    """
    cache_path = DATA_DIR / "drift_sol_perp_funding.csv"
    if use_cache and cache_path.exists():
        df = pd.read_csv(cache_path, parse_dates=["timestamp"])
        return df[(df["timestamp"] >= start) & (df["timestamp"] <= end)].reset_index(drop=True)

    try:
        url = "https://data.api.drift.trade/fundingRates"
        params = {"marketSymbol": "SOL-PERP", "limit": 10000}
        resp = requests.get(url, params=params, timeout=30)
        resp.raise_for_status()
        data = resp.json()

        rows = []
        for r in data.get("fundingRates", []):
            rate_8h = r.get("fundingRate", 0)
            rows.append({
                "timestamp": pd.Timestamp(r["ts"], unit="s", tz="UTC"),
                "funding_rate_8h": rate_8h,
                "funding_rate_apy": rate_8h * 365 * 3 * 100,
                "open_interest_usd": r.get("openInterest", 0),
                "is_positive": rate_8h > 0,
            })

        df = pd.DataFrame(rows).sort_values("timestamp").reset_index(drop=True)
        df.to_csv(cache_path, index=False)
        return df
    except Exception as e:
        print(f"[WARN] Drift funding rate fetch failed: {e}. Generating synthetic data.")
        return _synthetic_funding_rates(start, end)


# -------------------------------------------------------
# SOL price data
# -------------------------------------------------------

def load_sol_prices(
    start: datetime, end: datetime, use_cache: bool = True
) -> pd.DataFrame:
    """
    Returns DataFrame: [timestamp, price, log_return, rvol_24h]
    Resolution: 1-minute bars aggregated to hourly.
    """
    cache_path = DATA_DIR / "sol_prices_hourly.csv"
    if use_cache and cache_path.exists():
        df = pd.read_csv(cache_path, parse_dates=["timestamp"])
        return df[(df["timestamp"] >= start) & (df["timestamp"] <= end)].reset_index(drop=True)

    try:
        # Birdeye historical OHLCV
        url = "https://public-api.birdeye.so/defi/history_price"
        headers = {"X-API-KEY": os.getenv("BIRDEYE_API_KEY", "")}
        params = {
            "address": "So11111111111111111111111111111111111111112",
            "address_type": "token",
            "type": "1H",
            "time_from": int(start.timestamp()),
            "time_to": int(end.timestamp()),
        }
        resp = requests.get(url, headers=headers, params=params, timeout=30)
        resp.raise_for_status()
        data = resp.json()

        rows = [
            {
                "timestamp": pd.Timestamp(item["unixTime"], unit="s", tz="UTC"),
                "price": item["value"],
            }
            for item in data.get("data", {}).get("items", [])
        ]
        df = pd.DataFrame(rows).sort_values("timestamp").reset_index(drop=True)
        df = _add_rvol(df, window=24)
        df.to_csv(cache_path, index=False)
        return df
    except Exception as e:
        print(f"[WARN] SOL price fetch failed: {e}. Generating synthetic data.")
        return _synthetic_sol_prices(start, end)


# -------------------------------------------------------
# Synthetic data generators (fallback for backtesting)
# -------------------------------------------------------

def _synthetic_lending_rates(
    protocol: str, start: datetime, end: datetime
) -> pd.DataFrame:
    """
    Generates realistic synthetic USDC lending rate data.
    Uses mean-reverting process (Ornstein-Uhlenbeck) around 4% APY base.
    """
    np.random.seed({"kamino": 42, "save": 43, "drift_lend": 44, "jupiter_lend": 45}.get(protocol, 0))

    timestamps = pd.date_range(start, end, freq="1h", tz="UTC")
    n = len(timestamps)

    # OU process parameters
    mu = 4.0       # mean APY %
    theta = 0.05   # mean-reversion speed
    sigma = 0.3    # volatility
    dt = 1 / 8760  # 1 hour in years

    rates = np.zeros(n)
    rates[0] = mu
    for i in range(1, n):
        dW = np.random.normal(0, np.sqrt(dt))
        rates[i] = rates[i - 1] + theta * (mu - rates[i - 1]) * dt + sigma * dW * np.sqrt(dt) * 100

    rates = np.clip(rates, 0.5, 25.0)
    utilization = np.clip(0.3 + (rates - mu) / 20, 0.2, 0.98)

    return pd.DataFrame({
        "timestamp": timestamps,
        "supply_apy": rates,
        "utilization_rate": utilization,
        "protocol": protocol,
    })


def _synthetic_funding_rates(start: datetime, end: datetime) -> pd.DataFrame:
    """
    Generates synthetic Drift SOL-PERP 8h funding rates.
    Regimes alternate between positive (bull), negative (bear), and near-zero.
    """
    np.random.seed(100)

    # 8h periods
    timestamps = pd.date_range(start, end, freq="8h", tz="UTC")
    n = len(timestamps)

    rates = np.zeros(n)
    regime = 1  # 1 = bull, -1 = bear, 0 = neutral
    regime_duration = 0

    for i in range(n):
        # Regime switching
        if regime_duration <= 0:
            r = np.random.random()
            if r < 0.4:
                regime = 1
                regime_duration = np.random.randint(10, 60)
            elif r < 0.7:
                regime = -1
                regime_duration = np.random.randint(5, 30)
            else:
                regime = 0
                regime_duration = np.random.randint(3, 15)

        base = 0.0001 * regime
        noise = np.random.normal(0, 0.00005)
        rates[i] = base + noise
        regime_duration -= 1

    apy = rates * 365 * 3 * 100
    oi = np.random.uniform(30e6, 200e6, n)

    return pd.DataFrame({
        "timestamp": timestamps,
        "funding_rate_8h": rates,
        "funding_rate_apy": apy,
        "open_interest_usd": oi,
        "is_positive": rates > 0,
    })


def _synthetic_sol_prices(start: datetime, end: datetime) -> pd.DataFrame:
    """Geometric Brownian Motion SOL price simulation."""
    np.random.seed(200)

    timestamps = pd.date_range(start, end, freq="1h", tz="UTC")
    n = len(timestamps)

    mu = 0.0002    # hourly drift
    sigma = 0.04   # hourly volatility
    S0 = 100.0

    log_returns = np.random.normal(mu - 0.5 * sigma**2, sigma, n)
    prices = S0 * np.exp(np.cumsum(log_returns))

    df = pd.DataFrame({"timestamp": timestamps, "price": prices})
    return _add_rvol(df, window=24)


def _add_rvol(df: pd.DataFrame, window: int = 24) -> pd.DataFrame:
    """Add log returns and rolling realized volatility (annualized)."""
    df = df.copy()
    df["log_return"] = np.log(df["price"] / df["price"].shift(1))
    df["rvol_24h"] = df["log_return"].rolling(window).std() * np.sqrt(365 * 24) * 100
    df["rvol_24h"] = df["rvol_24h"].fillna(method="bfill")
    return df
