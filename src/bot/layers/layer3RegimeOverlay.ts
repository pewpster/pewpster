import { SignalState, VolatilityRegime, RegimeSignals } from "../../types";
import { REGIME_CONFIG } from "../../../config/vault.config";
import { logger } from "../utils/logger";
import { sendAlert } from "../utils/alerts";

interface RegimeAllocation {
  layer1Pct: number;
  layer2Pct: number;
  idlePct: number;
}

export class Layer3RegimeOverlay {
  private currentRegime: VolatilityRegime = "normal";
  private previousRegime: VolatilityRegime = "normal";

  // For hysteresis on downward transitions
  private consecutiveBelowHighThreshold: number = 0;
  private consecutiveBelowNormalThreshold: number = 0;

  // Normalization history (rolling min/max for each signal)
  private signalHistory: {
    fundingMagnitude: number[];
    avgUtilization: number[];
    rvol: number[];
    oiChangeRate: number[];
  } = {
    fundingMagnitude: [],
    avgUtilization: [],
    rvol: [],
    oiChangeRate: [],
  };

  private readonly HISTORY_WINDOW = 100;

  // -------------------------------------------------------
  // Main assessment entry point
  // -------------------------------------------------------

  assess(
    signals: SignalState,
    solPriceChange1h: number
  ): { regime: VolatilityRegime; allocation: RegimeAllocation; signals: RegimeSignals } {
    // Emergency override: immediate High Vol if SOL drops > 15% in 1h
    if (solPriceChange1h < -REGIME_CONFIG.emergencySolDropPct) {
      logger.warn("Emergency regime override: SOL dump detected", {
        priceChange1h: solPriceChange1h.toFixed(2) + "%",
      });
      return this.applyRegime("high_vol", this.buildEmergencySignals(solPriceChange1h));
    }

    const regimeSignals = this.computeCompositeScore(signals);
    const newRegime = this.evaluateRegimeTransition(regimeSignals.compositeScore);

    if (newRegime !== this.currentRegime) {
      this.onRegimeChange(this.currentRegime, newRegime, regimeSignals);
    }

    return this.applyRegime(newRegime, regimeSignals);
  }

  // -------------------------------------------------------
  // Composite score computation
  // -------------------------------------------------------

  private computeCompositeScore(signals: SignalState): RegimeSignals {
    // Extract raw signal values
    const latestFunding = signals.fundingRates[0];
    const fundingMagnitude = latestFunding
      ? Math.abs(latestFunding.fundingRateApy)
      : 0;

    const utilizationValues = Array.from(signals.lendingRates.values())
      .map((history) => {
        const latest = history[history.length - 1];
        return latest?.utilizationRate ?? 0;
      })
      .filter((v) => v > 0);

    const avgUtilization =
      utilizationValues.length > 0
        ? utilizationValues.reduce((s, v) => s + v, 0) / utilizationValues.length
        : 0;

    const rvol = signals.solRvol.rvol24h;
    const oiChangeRate = Math.abs(signals.oiChange.changeRate1h);

    // Update rolling history for normalization
    this.updateHistory("fundingMagnitude", fundingMagnitude);
    this.updateHistory("avgUtilization", avgUtilization);
    this.updateHistory("rvol", rvol);
    this.updateHistory("oiChangeRate", oiChangeRate);

    // Normalize each signal to [0, 1]
    const fundingNorm = this.normalize(
      fundingMagnitude,
      this.signalHistory.fundingMagnitude
    );
    const utilNorm = this.normalize(
      avgUtilization,
      this.signalHistory.avgUtilization
    );
    const rvolNorm = this.normalize(rvol, this.signalHistory.rvol);
    const oiNorm = this.normalize(
      oiChangeRate,
      this.signalHistory.oiChangeRate
    );

    const { signalWeights } = REGIME_CONFIG;
    const compositeScore =
      signalWeights.fundingRateMagnitude * fundingNorm +
      signalWeights.avgUtilization * utilNorm +
      signalWeights.sol24hRvol * rvolNorm +
      signalWeights.oiChangeRate * oiNorm;

    return {
      fundingRateMagnitudeNorm: fundingNorm,
      avgUtilizationNorm: utilNorm,
      sol24hRvolNorm: rvolNorm,
      oiChangeRateNorm: oiNorm,
      compositeScore,
      regime: this.currentRegime,
    };
  }

  // -------------------------------------------------------
  // Regime transition with hysteresis
  // -------------------------------------------------------

  private evaluateRegimeTransition(score: number): VolatilityRegime {
    const { volScoreLowThreshold, volScoreHighThreshold, hysteresisPeriodsDown } =
      REGIME_CONFIG;

    // Upward transitions: immediate
    if (score > volScoreHighThreshold && this.currentRegime !== "high_vol") {
      this.consecutiveBelowHighThreshold = 0;
      return "high_vol";
    }

    if (
      score > volScoreLowThreshold &&
      score <= volScoreHighThreshold &&
      this.currentRegime === "low_vol"
    ) {
      this.consecutiveBelowNormalThreshold = 0;
      return "normal";
    }

    // Downward transitions: require hysteresis
    if (this.currentRegime === "high_vol") {
      if (score <= volScoreHighThreshold) {
        this.consecutiveBelowHighThreshold++;
        if (this.consecutiveBelowHighThreshold >= hysteresisPeriodsDown) {
          this.consecutiveBelowHighThreshold = 0;
          return score <= volScoreLowThreshold ? "low_vol" : "normal";
        }
      } else {
        this.consecutiveBelowHighThreshold = 0;
      }
    }

    if (this.currentRegime === "normal") {
      if (score <= volScoreLowThreshold) {
        this.consecutiveBelowNormalThreshold++;
        if (this.consecutiveBelowNormalThreshold >= hysteresisPeriodsDown) {
          this.consecutiveBelowNormalThreshold = 0;
          return "low_vol";
        }
      } else {
        this.consecutiveBelowNormalThreshold = 0;
      }
    }

    return this.currentRegime;
  }

  // -------------------------------------------------------
  // Helpers
  // -------------------------------------------------------

  private applyRegime(
    regime: VolatilityRegime,
    regimeSignals: RegimeSignals
  ): { regime: VolatilityRegime; allocation: RegimeAllocation; signals: RegimeSignals } {
    this.currentRegime = regime;
    const allocation = REGIME_CONFIG.regimes[regime];
    return {
      regime,
      allocation: {
        layer1Pct: allocation.layer1Pct,
        layer2Pct: allocation.layer2Pct,
        idlePct: allocation.idlePct,
      },
      signals: { ...regimeSignals, regime },
    };
  }

  private onRegimeChange(
    from: VolatilityRegime,
    to: VolatilityRegime,
    signals: RegimeSignals
  ): void {
    this.previousRegime = from;
    const severity =
      to === "high_vol" ? "warning" : to === "normal" ? "info" : "info";

    logger.info(`Regime transition: ${from} → ${to}`, {
      compositeScore: signals.compositeScore.toFixed(3),
      fundingNorm: signals.fundingRateMagnitudeNorm.toFixed(3),
      rvolNorm: signals.sol24hRvolNorm.toFixed(3),
    });

    sendAlert({
      severity,
      title: `Regime Change: ${from} → ${to}`,
      message: `BearShield volatility regime transitioned.`,
      data: {
        compositeScore: signals.compositeScore.toFixed(3),
        from,
        to,
        layer1Pct: REGIME_CONFIG.regimes[to].layer1Pct * 100 + "%",
        layer2Pct: REGIME_CONFIG.regimes[to].layer2Pct * 100 + "%",
      },
      timestamp: Date.now(),
    }).catch(() => {});
  }

  private buildEmergencySignals(solDrop: number): RegimeSignals {
    return {
      fundingRateMagnitudeNorm: 1,
      avgUtilizationNorm: 1,
      sol24hRvolNorm: 1,
      oiChangeRateNorm: 1,
      compositeScore: 1,
      regime: "high_vol",
    };
  }

  private normalize(value: number, history: number[]): number {
    if (history.length < 2) return 0.5;
    const min = Math.min(...history);
    const max = Math.max(...history);
    if (max === min) return 0.5;
    return Math.max(0, Math.min(1, (value - min) / (max - min)));
  }

  private updateHistory(
    key: keyof typeof this.signalHistory,
    value: number
  ): void {
    this.signalHistory[key].push(value);
    if (this.signalHistory[key].length > this.HISTORY_WINDOW) {
      this.signalHistory[key].shift();
    }
  }

  // -------------------------------------------------------
  // Accessors
  // -------------------------------------------------------

  getCurrentRegime(): VolatilityRegime {
    return this.currentRegime;
  }

  getTargetAllocation(totalVaultUsdc: number): {
    layer1Usdc: number;
    layer2Usdc: number;
    idleUsdc: number;
  } {
    const alloc = REGIME_CONFIG.regimes[this.currentRegime];
    return {
      layer1Usdc: totalVaultUsdc * alloc.layer1Pct,
      layer2Usdc: totalVaultUsdc * alloc.layer2Pct,
      idleUsdc: totalVaultUsdc * alloc.idlePct,
    };
  }
}
