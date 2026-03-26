import { PublicKey } from "@solana/web3.js";
import {
  LendingProtocol,
  LendingRateSnapshot,
  LendingRateStats,
  LendingAllocation,
  SignalState,
} from "../../types";
import { LENDING_CONFIG, PROGRAM_IDS } from "../../../config/vault.config";
import { VaultClient } from "../../vault/vaultClient";
import { logger } from "../utils/logger";

// Protocol adaptor + strategy addresses for depositStrategy/withdrawStrategy
const PROTOCOL_STRATEGIES: Record<
  LendingProtocol,
  { adaptor: PublicKey; strategy: PublicKey }
> = {
  save: {
    adaptor: PROGRAM_IDS.lendingAdaptor,
    strategy: new PublicKey("SaveStrategyPubkeyPlaceholder111111111111111"),
  },
  kamino: {
    adaptor: PROGRAM_IDS.lendingAdaptor,
    strategy: new PublicKey("KaminoStrategyPubkeyPlaceholder11111111111"),
  },
  drift_lend: {
    adaptor: PROGRAM_IDS.driftAdaptor,
    strategy: new PublicKey("DriftLendStrategyPubkeyPlaceholder111111111"),
  },
  jupiter_lend: {
    adaptor: PROGRAM_IDS.lendingAdaptor,
    strategy: new PublicKey("JupLendStrategyPubkeyPlaceholder1111111111"),
  },
};

export class Layer1LendingLadder {
  private vaultClient: VaultClient;
  private lastRebalanceAt: number = 0;

  // Current tracked allocations (in USDC)
  private currentAllocations: Map<LendingProtocol, number> = new Map(
    LENDING_CONFIG.protocols.map((p) => [p, 0])
  );

  constructor(vaultClient: VaultClient) {
    this.vaultClient = vaultClient;
  }

  // -------------------------------------------------------
  // Public: main rebalance entry point
  // -------------------------------------------------------

  async rebalance(
    signals: SignalState,
    layer1TotalUsdc: number
  ): Promise<void> {
    const now = Date.now();
    const cooldownMs = LENDING_CONFIG.rebalanceCooldownMinutes * 60_000;

    if (now - this.lastRebalanceAt < cooldownMs) {
      const waitMin = Math.ceil((cooldownMs - (now - this.lastRebalanceAt)) / 60_000);
      logger.debug(`Layer 1 rebalance cooldown active. ${waitMin}m remaining.`);
      return;
    }

    const stats = this.computeRateStats(signals);
    const targets = this.computeTargetAllocations(stats, layer1TotalUsdc);

    const actions = this.diffAllocations(targets, layer1TotalUsdc);
    if (actions.length === 0) {
      logger.debug("Layer 1: allocations within tolerance, no rebalance needed");
      return;
    }

    logger.info("Layer 1 rebalancing", {
      targets: Object.fromEntries(
        targets.map((t) => [t.protocol, `${t.targetAmountUsdc.toFixed(0)} USDC`])
      ),
    });

    await this.executeRebalance(actions);
    this.lastRebalanceAt = now;
  }

  // -------------------------------------------------------
  // Emergency withdrawal if utilization is too high
  // -------------------------------------------------------

  async checkEmergencyWithdrawals(signals: SignalState): Promise<void> {
    for (const protocol of LENDING_CONFIG.protocols) {
      const history = signals.lendingRates.get(protocol) ?? [];
      const latest = history[history.length - 1];
      if (!latest) continue;

      if (latest.utilizationRate > LENDING_CONFIG.maxUtilizationEmergency) {
        const currentAmt = this.currentAllocations.get(protocol) ?? 0;
        if (currentAmt > 0) {
          logger.warn(`Emergency withdrawal from ${protocol}`, {
            utilization: latest.utilizationRate,
            amount: currentAmt,
          });
          await this.withdraw(protocol, currentAmt);
        }
      }
    }
  }

  // -------------------------------------------------------
  // Signal processing
  // -------------------------------------------------------

  private computeRateStats(signals: SignalState): LendingRateStats[] {
    return LENDING_CONFIG.protocols.map((protocol) => {
      const history: LendingRateSnapshot[] =
        signals.lendingRates.get(protocol) ?? [];

      if (history.length < 2) {
        return {
          protocol,
          currentApy: 0,
          ma24h: 0,
          stdDev24h: 0,
          zScore: 0,
          signal: "neutral" as const,
        };
      }

      const apys = history.map((h) => h.supplyApy);
      const current = apys[apys.length - 1];
      const ma = apys.reduce((s, a) => s + a, 0) / apys.length;
      const variance =
        apys.reduce((s, a) => s + Math.pow(a - ma, 2), 0) / apys.length;
      const sigma = Math.sqrt(variance);
      const zScore = sigma > 0 ? (current - ma) / sigma : 0;

      let signal: LendingRateStats["signal"] = "neutral";
      if (zScore > LENDING_CONFIG.rateSpikeThreshold) {
        signal = "spike";
      } else if (zScore < -LENDING_CONFIG.rateCompressionThreshold) {
        signal = "compression";
      }

      return { protocol, currentApy: current, ma24h: ma, stdDev24h: sigma, zScore, signal };
    });
  }

  // -------------------------------------------------------
  // Target weight calculation
  // -------------------------------------------------------

  private computeTargetAllocations(
    stats: LendingRateStats[],
    totalUsdc: number
  ): LendingAllocation[] {
    // Start with equal-weight base
    const weights: Map<LendingProtocol, number> = new Map(
      LENDING_CONFIG.protocols.map((p) => [p, LENDING_CONFIG.baseWeight])
    );

    // Apply spike/compression adjustments
    const spikeProtocols = stats.filter((s) => s.signal === "spike");

    for (const stat of stats) {
      const w = weights.get(stat.protocol)!;

      if (stat.signal === "spike") {
        // Boost proportionally; divide boost evenly among all spiking protocols
        const boost = LENDING_CONFIG.spikeAllocationBoost / spikeProtocols.length;
        weights.set(
          stat.protocol,
          Math.min(w + boost, LENDING_CONFIG.maxSingleProtocol)
        );
      } else if (stat.signal === "compression") {
        weights.set(
          stat.protocol,
          Math.max(w * 0.5, LENDING_CONFIG.minSingleProtocol)
        );
      }
    }

    // Normalize so weights sum to 1
    const total = Array.from(weights.values()).reduce((s, w) => s + w, 0);
    for (const [p, w] of weights) {
      weights.set(p, w / total);
    }

    // Enforce min/max bounds after normalization
    for (const [p, w] of weights) {
      const clamped = Math.max(
        LENDING_CONFIG.minSingleProtocol,
        Math.min(LENDING_CONFIG.maxSingleProtocol, w)
      );
      weights.set(p, clamped);
    }

    // Re-normalize after clamping
    const total2 = Array.from(weights.values()).reduce((s, w) => s + w, 0);
    const allocations: LendingAllocation[] = [];

    for (const protocol of LENDING_CONFIG.protocols) {
      const targetWeight = (weights.get(protocol) ?? 0) / total2;
      allocations.push({
        protocol,
        currentAmountUsdc: this.currentAllocations.get(protocol) ?? 0,
        targetAmountUsdc: totalUsdc * targetWeight,
        currentWeight:
          totalUsdc > 0
            ? (this.currentAllocations.get(protocol) ?? 0) / totalUsdc
            : 0,
        targetWeight,
      });
    }

    return allocations;
  }

  // -------------------------------------------------------
  // Diff + action generation (1% tolerance)
  // -------------------------------------------------------

  private diffAllocations(
    targets: LendingAllocation[],
    totalUsdc: number
  ): Array<{ type: "deposit" | "withdraw"; protocol: LendingProtocol; amountUsdc: number }> {
    const tolerance = totalUsdc * 0.01; // 1% of total
    const actions: Array<{
      type: "deposit" | "withdraw";
      protocol: LendingProtocol;
      amountUsdc: number;
    }> = [];

    for (const t of targets) {
      const delta = t.targetAmountUsdc - t.currentAmountUsdc;
      if (Math.abs(delta) < tolerance) continue;

      actions.push({
        type: delta > 0 ? "deposit" : "withdraw",
        protocol: t.protocol,
        amountUsdc: Math.abs(delta),
      });
    }

    // Execute withdrawals before deposits to free up capital
    actions.sort((a) => (a.type === "withdraw" ? -1 : 1));
    return actions;
  }

  // -------------------------------------------------------
  // Execution
  // -------------------------------------------------------

  private async executeRebalance(
    actions: Array<{
      type: "deposit" | "withdraw";
      protocol: LendingProtocol;
      amountUsdc: number;
    }>
  ): Promise<void> {
    for (const action of actions) {
      const { adaptor, strategy } = PROTOCOL_STRATEGIES[action.protocol];

      try {
        if (action.type === "deposit") {
          await this.vaultClient.depositToStrategy(
            adaptor,
            strategy,
            action.amountUsdc
          );
          this.currentAllocations.set(
            action.protocol,
            (this.currentAllocations.get(action.protocol) ?? 0) + action.amountUsdc
          );
        } else {
          await this.withdraw(action.protocol, action.amountUsdc);
        }

        logger.info(`Layer 1 ${action.type}`, {
          protocol: action.protocol,
          amountUsdc: action.amountUsdc.toFixed(2),
        });
      } catch (err) {
        logger.error(`Layer 1 ${action.type} failed`, {
          protocol: action.protocol,
          error: (err as Error).message,
        });
      }
    }
  }

  private async withdraw(protocol: LendingProtocol, amountUsdc: number): Promise<void> {
    const { adaptor, strategy } = PROTOCOL_STRATEGIES[protocol];
    await this.vaultClient.withdrawFromStrategy(adaptor, strategy, amountUsdc);
    const current = this.currentAllocations.get(protocol) ?? 0;
    this.currentAllocations.set(
      protocol,
      Math.max(0, current - amountUsdc)
    );
  }

  // -------------------------------------------------------
  // State sync
  // -------------------------------------------------------

  setCurrentAllocation(protocol: LendingProtocol, amountUsdc: number): void {
    this.currentAllocations.set(protocol, amountUsdc);
  }

  getCurrentAllocations(): Map<LendingProtocol, number> {
    return new Map(this.currentAllocations);
  }

  getTotalDeployed(): number {
    return Array.from(this.currentAllocations.values()).reduce((s, v) => s + v, 0);
  }
}
