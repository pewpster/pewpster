// ============================================================
// BearShield Vault - Shared Types
// ============================================================

export type VolatilityRegime = "low_vol" | "normal" | "high_vol";
export type LendingProtocol = "save" | "kamino" | "drift_lend" | "jupiter_lend";

// -------------------------------------------------------
// Signal data collected each cycle
// -------------------------------------------------------

export interface LendingRateSnapshot {
  protocol: LendingProtocol;
  supplyApy: number;        // Annualized %
  utilizationRate: number;  // 0-1
  tvlUsd: number;
  timestamp: number;        // Unix ms
}

export interface FundingRateSnapshot {
  market: string;           // e.g. "SOL-PERP"
  fundingRate8h: number;    // Raw 8h rate
  fundingRateApy: number;   // Annualized %
  openInterestUsd: number;
  isPositive: boolean;      // Longs pay shorts
  timestamp: number;
}

export interface PriceSnapshot {
  symbol: string;
  price: number;
  confidence: number;
  timestamp: number;
}

export interface RvolSnapshot {
  symbol: string;
  rvol24h: number;  // 24h realized volatility (annualized %)
  timestamp: number;
}

export interface OIChangeSnapshot {
  market: string;
  openInterestUsd: number;
  changeRate1h: number;  // Fractional change per hour
  timestamp: number;
}

// -------------------------------------------------------
// Composite signal state
// -------------------------------------------------------

export interface SignalState {
  lendingRates: Map<LendingProtocol, LendingRateSnapshot[]>;  // Rolling 24h
  fundingRates: FundingRateSnapshot[];                         // Rolling 24 periods
  solPrice: PriceSnapshot;
  solRvol: RvolSnapshot;
  oiChange: OIChangeSnapshot;
  lastUpdated: number;
}

export interface RegimeSignals {
  fundingRateMagnitudeNorm: number;
  avgUtilizationNorm: number;
  sol24hRvolNorm: number;
  oiChangeRateNorm: number;
  compositeScore: number;
  regime: VolatilityRegime;
}

// -------------------------------------------------------
// Position state
// -------------------------------------------------------

export interface LendingAllocation {
  protocol: LendingProtocol;
  currentAmountUsdc: number;
  targetAmountUsdc: number;
  currentWeight: number;
  targetWeight: number;
}

export interface DeltaNeutralPosition {
  isOpen: boolean;
  solSpotAmountUsdc: number;     // USDC value of SOL held
  solPerpShortUsdc: number;      // Notional of perp short
  driftAccountHealth: number;
  entryFundingApy: number;
  openedAtTimestamp: number;
  consecutiveFavorablePeriods: number;
}

export interface VaultState {
  totalValueUsdc: number;
  idleUsdc: number;
  layer1Usdc: number;
  layer2Usdc: number;
  lendingAllocations: LendingAllocation[];
  deltaNeutralPosition: DeltaNeutralPosition;
  currentRegime: VolatilityRegime;
  monthStartHighWaterMarkUsdc: number;
  lastRebalanceTimestamp: number;
}

// -------------------------------------------------------
// Layer 1 signal processing
// -------------------------------------------------------

export interface LendingRateStats {
  protocol: LendingProtocol;
  currentApy: number;
  ma24h: number;
  stdDev24h: number;
  zScore: number;  // (current - MA) / stddev
  signal: "spike" | "compression" | "neutral";
}

// -------------------------------------------------------
// Bot health / monitoring
// -------------------------------------------------------

export interface HealthStatus {
  isHealthy: boolean;
  rpcConnected: boolean;
  solBalance: number;
  lastSuccessfulCycle: number;
  errors: string[];
}

export interface AlertPayload {
  severity: "info" | "warning" | "critical";
  title: string;
  message: string;
  data?: Record<string, unknown>;
  timestamp: number;
}

// -------------------------------------------------------
// Rebalance instructions
// -------------------------------------------------------

export interface RebalanceAction {
  type: "deposit" | "withdraw" | "swap" | "perp_open" | "perp_close";
  protocol?: LendingProtocol;
  amountUsdc: number;
  reason: string;
}
