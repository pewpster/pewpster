import axios from "axios";
import { HermesClient } from "@pythnetwork/hermes-client";
import {
  LendingRateSnapshot,
  FundingRateSnapshot,
  PriceSnapshot,
  RvolSnapshot,
  OIChangeSnapshot,
  SignalState,
  LendingProtocol,
} from "../../types";
import { logger } from "../utils/logger";

// Pyth price feed IDs
const PYTH_FEEDS = {
  SOL_USD: "0xef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d",
};

// Rolling window for lending rate history (24h @ 1 sample/min = 1440 samples)
const RATE_HISTORY_MAX = 1440;

export class DataCollector {
  private hermesClient: HermesClient;
  private state: SignalState;
  private solPriceHistory: PriceSnapshot[] = [];

  constructor(pythHermesEndpoint: string) {
    this.hermesClient = new HermesClient(pythHermesEndpoint);
    this.state = {
      lendingRates: new Map([
        ["save", []],
        ["kamino", []],
        ["drift_lend", []],
        ["jupiter_lend", []],
      ]),
      fundingRates: [],
      solPrice: { symbol: "SOL/USD", price: 0, confidence: 0, timestamp: 0 },
      solRvol: { symbol: "SOL", rvol24h: 0, timestamp: 0 },
      oiChange: {
        market: "SOL-PERP",
        openInterestUsd: 0,
        changeRate1h: 0,
        timestamp: 0,
      },
      lastUpdated: 0,
    };
  }

  async collectAll(): Promise<SignalState> {
    const now = Date.now();

    await Promise.allSettled([
      this.fetchLendingRates(),
      this.fetchDriftFundingRates(),
      this.fetchSolPrice(),
    ]);

    this.computeRvol();
    this.state.lastUpdated = now;
    return this.state;
  }

  // -------------------------------------------------------
  // Lending rate fetchers
  // -------------------------------------------------------

  private async fetchLendingRates(): Promise<void> {
    await Promise.allSettled([
      this.fetchSaveRate(),
      this.fetchKaminoRate(),
      this.fetchDriftLendRate(),
      this.fetchJupiterLendRate(),
    ]);
  }

  private async fetchSaveRate(): Promise<void> {
    try {
      // Save Finance (formerly Solend) API
      const resp = await axios.get(
        "https://api.save.finance/v1/markets/USDC",
        { timeout: 5000 }
      );
      const supplyApy = parseFloat(resp.data?.supplyApy ?? "0") * 100;
      const utilizationRate = parseFloat(resp.data?.utilizationRate ?? "0");
      const tvlUsd = parseFloat(resp.data?.totalSupply ?? "0");

      this.appendLendingSnapshot("save", {
        protocol: "save",
        supplyApy,
        utilizationRate,
        tvlUsd,
        timestamp: Date.now(),
      });
    } catch (err) {
      logger.warn("Failed to fetch Save lending rate", {
        error: (err as Error).message,
      });
    }
  }

  private async fetchKaminoRate(): Promise<void> {
    try {
      // Kamino Finance API
      const resp = await axios.get(
        "https://api.kamino.finance/kamino-market/USDC/metrics",
        { timeout: 5000 }
      );
      const supplyApy = (resp.data?.supplyAPR ?? 0) * 100;
      const utilizationRate = resp.data?.utilizationRate ?? 0;
      const tvlUsd = resp.data?.totalSupply ?? 0;

      this.appendLendingSnapshot("kamino", {
        protocol: "kamino",
        supplyApy,
        utilizationRate,
        tvlUsd,
        timestamp: Date.now(),
      });
    } catch (err) {
      logger.warn("Failed to fetch Kamino lending rate", {
        error: (err as Error).message,
      });
    }
  }

  private async fetchDriftLendRate(): Promise<void> {
    try {
      // Drift protocol spot market metrics
      const resp = await axios.get(
        "https://dlob.drift.trade/spot/marketInfo/USDC",
        { timeout: 5000 }
      );
      const supplyApy = (resp.data?.depositRate ?? 0) * 100;
      const utilizationRate = resp.data?.utilizationRate ?? 0;
      const tvlUsd = resp.data?.totalDeposits ?? 0;

      this.appendLendingSnapshot("drift_lend", {
        protocol: "drift_lend",
        supplyApy,
        utilizationRate,
        tvlUsd,
        timestamp: Date.now(),
      });
    } catch (err) {
      logger.warn("Failed to fetch Drift lending rate", {
        error: (err as Error).message,
      });
    }
  }

  private async fetchJupiterLendRate(): Promise<void> {
    try {
      // Jupiter Lend API
      const resp = await axios.get(
        "https://api.jup.ag/lend/v1/markets/USDC",
        { timeout: 5000 }
      );
      const supplyApy = (resp.data?.supplyApr ?? 0) * 100;
      const utilizationRate = resp.data?.utilization ?? 0;
      const tvlUsd = resp.data?.totalDeposit ?? 0;

      this.appendLendingSnapshot("jupiter_lend", {
        protocol: "jupiter_lend",
        supplyApy,
        utilizationRate,
        tvlUsd,
        timestamp: Date.now(),
      });
    } catch (err) {
      logger.warn("Failed to fetch Jupiter Lend rate", {
        error: (err as Error).message,
      });
    }
  }

  // -------------------------------------------------------
  // Drift funding rate
  // -------------------------------------------------------

  private async fetchDriftFundingRates(): Promise<void> {
    try {
      // Drift protocol funding rate history endpoint
      const resp = await axios.get(
        "https://data.api.drift.trade/fundingRates?marketSymbol=SOL-PERP&limit=30",
        { timeout: 5000 }
      );

      const rates: FundingRateSnapshot[] = (resp.data?.fundingRates ?? []).map(
        (r: { fundingRate: number; openInterest: number; ts: number }) => {
          const rate8h = r.fundingRate;
          const apyAnnualized = rate8h * (365 * 3) * 100; // 3 periods/day * 365
          return {
            market: "SOL-PERP",
            fundingRate8h: rate8h,
            fundingRateApy: apyAnnualized,
            openInterestUsd: r.openInterest,
            isPositive: rate8h > 0,
            timestamp: r.ts * 1000,
          };
        }
      );

      this.state.fundingRates = rates.slice(0, 30);

      // Update OI change rate
      if (rates.length >= 2) {
        const latest = rates[0];
        const prev = rates[1];
        const changeRate =
          prev.openInterestUsd > 0
            ? (latest.openInterestUsd - prev.openInterestUsd) /
              prev.openInterestUsd
            : 0;

        this.state.oiChange = {
          market: "SOL-PERP",
          openInterestUsd: latest.openInterestUsd,
          changeRate1h: changeRate,
          timestamp: Date.now(),
        };
      }
    } catch (err) {
      logger.warn("Failed to fetch Drift funding rates", {
        error: (err as Error).message,
      });
    }
  }

  // -------------------------------------------------------
  // Pyth oracle
  // -------------------------------------------------------

  private async fetchSolPrice(): Promise<void> {
    try {
      const priceUpdates = await this.hermesClient.getLatestPriceUpdates([
        PYTH_FEEDS.SOL_USD,
      ]);

      const feed = priceUpdates.parsed?.[0];
      if (!feed) return;

      const price =
        feed.price.price * Math.pow(10, feed.price.expo);
      const confidence =
        feed.price.conf * Math.pow(10, feed.price.expo);

      const snapshot: PriceSnapshot = {
        symbol: "SOL/USD",
        price,
        confidence,
        timestamp: Date.now(),
      };

      this.state.solPrice = snapshot;
      this.solPriceHistory.push(snapshot);

      // Keep 24h of price history at 1-minute intervals = 1440 points
      if (this.solPriceHistory.length > RATE_HISTORY_MAX) {
        this.solPriceHistory.shift();
      }
    } catch (err) {
      logger.warn("Failed to fetch SOL price from Pyth", {
        error: (err as Error).message,
      });
    }
  }

  // -------------------------------------------------------
  // Derived: 24h realized volatility
  // -------------------------------------------------------

  private computeRvol(): void {
    if (this.solPriceHistory.length < 2) return;

    const prices = this.solPriceHistory.map((p) => p.price);
    const logReturns: number[] = [];

    for (let i = 1; i < prices.length; i++) {
      if (prices[i - 1] > 0) {
        logReturns.push(Math.log(prices[i] / prices[i - 1]));
      }
    }

    if (logReturns.length < 2) return;

    const mean = logReturns.reduce((s, r) => s + r, 0) / logReturns.length;
    const variance =
      logReturns.reduce((s, r) => s + Math.pow(r - mean, 2), 0) /
      (logReturns.length - 1);
    const stdDev = Math.sqrt(variance);

    // Annualize: sqrt(365 * 24 * 60) for 1-minute samples
    const annualizedRvol = stdDev * Math.sqrt(365 * 24 * 60) * 100;

    this.state.solRvol = {
      symbol: "SOL",
      rvol24h: annualizedRvol,
      timestamp: Date.now(),
    };
  }

  // -------------------------------------------------------
  // Utility
  // -------------------------------------------------------

  private appendLendingSnapshot(
    protocol: LendingProtocol,
    snapshot: LendingRateSnapshot
  ): void {
    const history = this.state.lendingRates.get(protocol)!;
    history.push(snapshot);
    if (history.length > RATE_HISTORY_MAX) {
      history.shift();
    }
  }

  getState(): SignalState {
    return this.state;
  }

  /** Check 1h price move for emergency override detection */
  getSolPriceChange1h(): number {
    const oneHourAgo = Date.now() - 3_600_000;
    const hour = this.solPriceHistory.filter(
      (p) => p.timestamp >= oneHourAgo
    );
    if (hour.length < 2) return 0;

    const oldest = hour[0].price;
    const latest = hour[hour.length - 1].price;
    return oldest > 0 ? ((latest - oldest) / oldest) * 100 : 0;
  }
}
