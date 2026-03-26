import { PublicKey } from "@solana/web3.js";
import {
  DeltaNeutralPosition,
  FundingRateSnapshot,
  SignalState,
} from "../../types";
import { FUNDING_CONFIG, PROGRAM_IDS } from "../../../config/vault.config";
import { VaultClient } from "../../vault/vaultClient";
import { logger } from "../utils/logger";
import { sendAlert } from "../utils/alerts";

const DRIFT_PERPS_STRATEGY = new PublicKey(
  "DriftPerpsStrategyPubkeyPlaceholder1111111111"
);
const JUPITER_SWAP_STRATEGY = new PublicKey(
  "JupSwapStrategyPubkeyPlaceholder111111111111"
);

export class Layer2FundingHarvester {
  private vaultClient: VaultClient;
  private position: DeltaNeutralPosition;

  constructor(vaultClient: VaultClient) {
    this.vaultClient = vaultClient;
    this.position = {
      isOpen: false,
      solSpotAmountUsdc: 0,
      solPerpShortUsdc: 0,
      driftAccountHealth: 999,
      entryFundingApy: 0,
      openedAtTimestamp: 0,
      consecutiveFavorablePeriods: 0,
    };
  }

  // -------------------------------------------------------
  // Main management loop entry
  // -------------------------------------------------------

  async manage(
    signals: SignalState,
    totalVaultUsdc: number,
    regimeAllowsLayer2: boolean
  ): Promise<void> {
    if (!regimeAllowsLayer2) {
      if (this.position.isOpen) {
        logger.info("Regime disallows Layer 2 — unwinding delta-neutral position");
        await this.unwind("regime_override");
      }
      return;
    }

    await this.refreshDriftHealth();

    if (this.position.isOpen) {
      await this.manageOpenPosition(signals);
    } else {
      await this.checkEntry(signals, totalVaultUsdc);
    }
  }

  // -------------------------------------------------------
  // Entry logic
  // -------------------------------------------------------

  private async checkEntry(
    signals: SignalState,
    totalVaultUsdc: number
  ): Promise<void> {
    const latestFunding = signals.fundingRates[0];
    if (!latestFunding) return;

    // Condition 1: Funding rate must exceed minimum threshold
    if (latestFunding.fundingRateApy < FUNDING_CONFIG.minFundingApy) {
      this.position.consecutiveFavorablePeriods = 0;
      return;
    }

    // Condition 2: Must have been positive for N consecutive periods
    const consecutivePositive = this.countConsecutivePositivePeriods(
      signals.fundingRates
    );

    if (consecutivePositive < FUNDING_CONFIG.minPositivePeriods) {
      this.position.consecutiveFavorablePeriods = consecutivePositive;
      logger.debug("Layer 2 entry check: waiting for consecutive periods", {
        current: consecutivePositive,
        required: FUNDING_CONFIG.minPositivePeriods,
      });
      return;
    }

    // Condition 3: Sufficient OI
    if (signals.oiChange.openInterestUsd < FUNDING_CONFIG.minOpenInterestUsd) {
      logger.debug("Layer 2 entry check: insufficient OI", {
        oi: signals.oiChange.openInterestUsd,
      });
      return;
    }

    // All conditions met — open position
    const allocationUsdc = Math.min(
      totalVaultUsdc * FUNDING_CONFIG.initialAllocation,
      totalVaultUsdc * FUNDING_CONFIG.maxLayer2Allocation
    );

    logger.info("Layer 2 entry conditions met — opening delta-neutral position", {
      fundingApy: latestFunding.fundingRateApy.toFixed(2) + "%",
      allocationUsdc: allocationUsdc.toFixed(0),
      consecutivePeriods: consecutivePositive,
    });

    await this.openPosition(allocationUsdc, latestFunding);
  }

  // -------------------------------------------------------
  // Ramp-up: increase allocation each favorable period
  // -------------------------------------------------------

  async rampUpIfFavorable(
    signals: SignalState,
    totalVaultUsdc: number
  ): Promise<void> {
    if (!this.position.isOpen) return;

    const latestFunding = signals.fundingRates[0];
    if (!latestFunding) return;

    if (latestFunding.fundingRateApy < FUNDING_CONFIG.minFundingApy) return;

    const maxAlloc = totalVaultUsdc * FUNDING_CONFIG.maxLayer2Allocation;
    const currentAlloc = this.position.solSpotAmountUsdc;
    const rampAmount = totalVaultUsdc * FUNDING_CONFIG.allocationRampStep;

    if (currentAlloc + rampAmount <= maxAlloc) {
      logger.info("Layer 2: ramping up position", {
        currentUsdc: currentAlloc.toFixed(0),
        addUsdc: rampAmount.toFixed(0),
        maxUsdc: maxAlloc.toFixed(0),
      });

      await this.addToPosition(rampAmount, latestFunding);
    }
  }

  // -------------------------------------------------------
  // Exit / risk monitoring
  // -------------------------------------------------------

  private async manageOpenPosition(signals: SignalState): Promise<void> {
    const latestFunding = signals.fundingRates[0];
    if (!latestFunding) return;

    // Check exit condition 1: Funding rate too low
    const lowFundingPeriods = this.countLowFundingPeriods(
      signals.fundingRates,
      FUNDING_CONFIG.exitFundingApy
    );
    if (lowFundingPeriods >= 2) {
      await this.unwind("funding_rate_too_low");
      return;
    }

    // Check exit condition 2: Health factor
    if (this.position.driftAccountHealth < FUNDING_CONFIG.exitHealthFactorFloor) {
      await this.unwind("health_factor_breach");
      return;
    }

    // Emergency: critical health
    if (this.position.driftAccountHealth < FUNDING_CONFIG.emergencyHealthFactor) {
      await this.unwind("emergency_health_factor");
      return;
    }

    // Check exit condition 3: Extreme price move
    const priceMove = this.getRecentPriceMovePct(signals);
    if (Math.abs(priceMove) > FUNDING_CONFIG.exitPriceMovePct) {
      logger.warn("Layer 2: SOL price move exceeds threshold, unwinding", {
        priceMoveAbs: Math.abs(priceMove).toFixed(2) + "%",
        threshold: FUNDING_CONFIG.exitPriceMovePct + "%",
      });
      await this.unwind("price_move_exceeded");
      return;
    }

    logger.debug("Layer 2: position healthy", {
      health: this.position.driftAccountHealth.toFixed(2),
      fundingApy: latestFunding.fundingRateApy.toFixed(2) + "%",
      positionUsdc: this.position.solSpotAmountUsdc.toFixed(0),
    });
  }

  // -------------------------------------------------------
  // Position management helpers
  // -------------------------------------------------------

  private async openPosition(
    allocationUsdc: number,
    funding: FundingRateSnapshot
  ): Promise<void> {
    try {
      // Step 1: Buy SOL spot via Jupiter adaptor
      await this.vaultClient.depositToStrategy(
        PROGRAM_IDS.lendingAdaptor,
        JUPITER_SWAP_STRATEGY,
        allocationUsdc
      );

      // Step 2: Open short perp on Drift
      await this.vaultClient.depositToStrategy(
        PROGRAM_IDS.driftAdaptor,
        DRIFT_PERPS_STRATEGY,
        allocationUsdc
      );

      this.position = {
        isOpen: true,
        solSpotAmountUsdc: allocationUsdc,
        solPerpShortUsdc: allocationUsdc,
        driftAccountHealth: 999, // will be refreshed
        entryFundingApy: funding.fundingRateApy,
        openedAtTimestamp: Date.now(),
        consecutiveFavorablePeriods: FUNDING_CONFIG.minPositivePeriods,
      };

      await sendAlert({
        severity: "info",
        title: "Layer 2 Position Opened",
        message: "Delta-neutral funding harvest position opened.",
        data: {
          allocationUsdc: allocationUsdc.toFixed(0),
          fundingApyEntry: funding.fundingRateApy.toFixed(2) + "%",
        },
        timestamp: Date.now(),
      });
    } catch (err) {
      logger.error("Failed to open Layer 2 position", {
        error: (err as Error).message,
      });
    }
  }

  private async addToPosition(
    additionalUsdc: number,
    funding: FundingRateSnapshot
  ): Promise<void> {
    try {
      await this.vaultClient.depositToStrategy(
        PROGRAM_IDS.lendingAdaptor,
        JUPITER_SWAP_STRATEGY,
        additionalUsdc
      );
      await this.vaultClient.depositToStrategy(
        PROGRAM_IDS.driftAdaptor,
        DRIFT_PERPS_STRATEGY,
        additionalUsdc
      );

      this.position.solSpotAmountUsdc += additionalUsdc;
      this.position.solPerpShortUsdc += additionalUsdc;

      logger.info("Layer 2 position increased", {
        totalSpotUsdc: this.position.solSpotAmountUsdc.toFixed(0),
        fundingApy: funding.fundingRateApy.toFixed(2) + "%",
      });
    } catch (err) {
      logger.error("Failed to increase Layer 2 position", {
        error: (err as Error).message,
      });
    }
  }

  async unwind(reason: string): Promise<void> {
    if (!this.position.isOpen) return;

    logger.info(`Layer 2: unwinding position — reason: ${reason}`);

    try {
      // Step 1: Close Drift perp short
      await this.vaultClient.withdrawFromStrategy(
        PROGRAM_IDS.driftAdaptor,
        DRIFT_PERPS_STRATEGY,
        this.position.solPerpShortUsdc
      );

      // Step 2: Sell SOL spot back to USDC via Jupiter
      await this.vaultClient.withdrawFromStrategy(
        PROGRAM_IDS.lendingAdaptor,
        JUPITER_SWAP_STRATEGY,
        this.position.solSpotAmountUsdc
      );

      const prevPosition = { ...this.position };
      this.position = {
        isOpen: false,
        solSpotAmountUsdc: 0,
        solPerpShortUsdc: 0,
        driftAccountHealth: 999,
        entryFundingApy: 0,
        openedAtTimestamp: 0,
        consecutiveFavorablePeriods: 0,
      };

      await sendAlert({
        severity: reason.includes("emergency") ? "critical" : "warning",
        title: "Layer 2 Position Unwound",
        message: `Delta-neutral position closed. Reason: ${reason}`,
        data: {
          reason,
          spotUsdc: prevPosition.solSpotAmountUsdc.toFixed(0),
          holdingHours: (
            (Date.now() - prevPosition.openedAtTimestamp) /
            3_600_000
          ).toFixed(1),
        },
        timestamp: Date.now(),
      });
    } catch (err) {
      logger.error("Failed to unwind Layer 2 position", {
        error: (err as Error).message,
        reason,
      });
    }
  }

  // -------------------------------------------------------
  // Health refresh (calls Drift SDK in production)
  // -------------------------------------------------------

  private async refreshDriftHealth(): Promise<void> {
    // In production: use @drift-labs/sdk to query account health
    // BN health = margin ratio = total collateral / total liabilities
    // Placeholder: assume health is fine unless position just opened
    if (!this.position.isOpen) return;

    // TODO: integrate DriftClient.getUser().getHealth()
    // this.position.driftAccountHealth = await driftClient.getAccountHealth();
    logger.debug("Drift health refresh (placeholder)", {
      health: this.position.driftAccountHealth,
    });
  }

  // -------------------------------------------------------
  // Signal helpers
  // -------------------------------------------------------

  private countConsecutivePositivePeriods(rates: FundingRateSnapshot[]): number {
    let count = 0;
    for (const r of rates) {
      if (r.isPositive && r.fundingRateApy >= FUNDING_CONFIG.minFundingApy) {
        count++;
      } else {
        break;
      }
    }
    return count;
  }

  private countLowFundingPeriods(
    rates: FundingRateSnapshot[],
    threshold: number
  ): number {
    let count = 0;
    for (const r of rates) {
      if (r.fundingRateApy < threshold) {
        count++;
      } else {
        break;
      }
    }
    return count;
  }

  private getRecentPriceMovePct(signals: SignalState): number {
    // Compare current SOL price to 4h ago
    // DataCollector exposes full price history; here we use current snapshot
    // In a full impl, pass in the 4h-ago price from DataCollector
    return 0; // placeholder — wired in the main bot loop
  }

  // -------------------------------------------------------
  // State accessors
  // -------------------------------------------------------

  getPosition(): DeltaNeutralPosition {
    return { ...this.position };
  }

  isPositionOpen(): boolean {
    return this.position.isOpen;
  }

  getCurrentAllocationUsdc(): number {
    return this.position.isOpen ? this.position.solSpotAmountUsdc : 0;
  }

  setDriftHealth(health: number): void {
    this.position.driftAccountHealth = health;
  }

  syncPositionFromChain(position: Partial<DeltaNeutralPosition>): void {
    this.position = { ...this.position, ...position };
  }
}
