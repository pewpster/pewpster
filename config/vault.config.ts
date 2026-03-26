import { PublicKey } from "@solana/web3.js";

// ============================================================
// Vault On-Chain Configuration
// ============================================================

export const VAULT_CONFIG = {
  // Asset
  vaultAssetMint: new PublicKey(
    "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"
  ), // USDC

  // Capacity
  maxCap: BigInt(2_000_000_000_000), // 2M USDC in lamports (6 decimals)

  // Fees (in basis points)
  managerManagementFee: 100,  // 1%
  managerPerformanceFee: 1000, // 10%
  redemptionFee: 10,           // 0.1%
  issuanceFee: 0,

  // Timing (seconds)
  withdrawalWaitingPeriod: 172800,         // 2 days
  lockedProfitDegradationDuration: 21600,  // 6 hours
} as const;

// ============================================================
// Program IDs
// ============================================================

export const PROGRAM_IDS = {
  rangerVault: new PublicKey("vVoLTRjQmtFpiYoegx285Ze4gsLJ8ZxgFKVcuvmG1a8"),
  lendingAdaptor: new PublicKey("aVoLTRCRt3NnnchvLYH6rMYehJHwM5m45RmLBZq7PGz"),
  driftAdaptor: new PublicKey("EBN93eXs5fHGBABuajQqdsKRkCgaqtJa8vEFD6vKXiP"),
  metadataProgram: new PublicKey("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s"),
  usdcMint: new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"),
} as const;

// ============================================================
// Layer 1 - Smart Lending Ladder
// ============================================================

export const LENDING_CONFIG = {
  // Allocation bounds (fraction of Layer 1 capital)
  baseWeight: 0.25,          // Equal-weight base: 25% each
  maxSingleProtocol: 0.50,   // Hard cap per protocol
  minSingleProtocol: 0.10,   // Minimum per protocol (diversification)
  spikeAllocationBoost: 0.40, // Max additional allocation on rate spike

  // Signal thresholds (standard deviations)
  rateSpikeThreshold: 1.0,      // Spike signal: rate > MA + 1*sigma
  rateCompressionThreshold: 0.5, // Compression: rate < MA - 0.5*sigma

  // MA window and rebalance timing
  movingAverageWindowHours: 24,
  rebalanceCooldownMinutes: 30,

  // Emergency trigger
  maxUtilizationEmergency: 0.95, // Trigger withdrawal if utilization > 95%

  protocols: ["save", "kamino", "drift_lend", "jupiter_lend"] as const,
} as const;

// ============================================================
// Layer 2 - Funding Rate Harvester (Delta-Neutral)
// ============================================================

export const FUNDING_CONFIG = {
  // Entry conditions
  minFundingApy: 15,          // 15% APY annualized minimum to enter
  minPositivePeriods: 3,      // Must be positive for 3 consecutive 8h periods
  minOpenInterestUsd: 50_000_000, // $50M minimum OI

  // Position sizing (fraction of total TVL)
  maxLayer2Allocation: 0.30,  // 30% max
  initialAllocation: 0.10,    // Start at 10%
  allocationRampStep: 0.05,   // Increase by 5% per favorable period
  leverage: 1,                // No leverage

  // Exit conditions
  exitFundingApy: 5,           // Exit if funding < 5% APY for 2 periods
  exitPriceMovePct: 8,         // Exit if SOL moves > 8% in 4 hours
  exitHealthFactorFloor: 1.5,  // Exit if Drift health < 1.5
  emergencyHealthFactor: 1.3,  // Emergency unwind at 1.3

  // Execution
  maxSlippagePct: 0.3,         // 0.3% max slippage on Jupiter swaps
  fundingPeriodHours: 8,       // Drift uses 8-hour funding periods

  // SOL-PERP market on Drift
  solPerpMarketIndex: 0,
} as const;

// ============================================================
// Layer 3 - Volatility Regime Overlay
// ============================================================

export const REGIME_CONFIG = {
  // Target allocations per regime (fraction of vault TVL)
  regimes: {
    low_vol: {
      layer1Pct: 0.55,
      layer2Pct: 0.30,
      idlePct: 0.15,
    },
    normal: {
      layer1Pct: 0.70,
      layer2Pct: 0.15,
      idlePct: 0.15,
    },
    high_vol: {
      layer1Pct: 0.75,
      layer2Pct: 0.00, // Unwind Layer 2
      idlePct: 0.25,
    },
  },

  // Composite score thresholds
  volScoreLowThreshold: 0.3,
  volScoreHighThreshold: 0.7,

  // Signal weights for composite score
  signalWeights: {
    fundingRateMagnitude: 0.30,
    avgUtilization: 0.25,
    sol24hRvol: 0.30,
    oiChangeRate: 0.15,
  },

  // Hysteresis: consecutive readings required to transition DOWN
  hysteresisPeriodsDown: 2,

  // Emergency override: immediate High Vol if SOL drops > 15% in 1 hour
  emergencySolDropPct: 15,
  emergencyWindowMinutes: 60,
} as const;

// ============================================================
// Vault-Level Risk Controls
// ============================================================

export const RISK_CONFIG = {
  // Monthly drawdown budget: 2%
  maxMonthlyDrawdownPct: 2,

  // Idle reserve range (fraction of TVL)
  idleReserveMin: 0.10,
  idleReserveMax: 0.15,

  // Circuit breaker: pause if bot fails for > 15 minutes
  circuitBreakerMinutes: 15,

  // Gas budget monitoring (SOL)
  alertSolBalance: 0.5,
  pauseSolBalance: 0.1,

  // Oracle divergence: pause Layer 2 if Pyth vs TWAP diverges > 2%
  maxOracleDivergencePct: 2,
} as const;

// ============================================================
// Bot Loop Intervals (milliseconds)
// ============================================================

export const LOOP_INTERVALS = {
  signalCollection: 60_000,      // 60 seconds
  regimeAssessment: 300_000,     // 5 minutes
  layer1Rebalance: 1_800_000,    // 30 minutes
  layer2Management: 300_000,     // 5 minutes
  feeHarvest: 86_400_000,        // 24 hours
  rewardClaim: 21_600_000,       // 6 hours
  healthCheck: 60_000,           // 60 seconds
} as const;
