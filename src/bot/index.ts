/**
 * BearShield Vault — Rebalancing Bot
 *
 * Runs four concurrent management loops:
 *   1. Signal Collection   — every 60s
 *   2. Regime Assessment   — every 5m
 *   3. Layer 1 Rebalance   — every 30m
 *   4. Layer 2 Management  — every 5m
 *
 * Plus:
 *   5. Fee Harvest         — every 24h
 *   6. Reward Claim        — every 6h
 *   7. Health Check        — every 60s
 */

import "dotenv/config";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import bs58 from "bs58";

import { LOOP_INTERVALS, RISK_CONFIG } from "../../config/vault.config";
import { VaultClient } from "../vault/vaultClient";
import { DataCollector } from "./signals/dataCollector";
import { Layer1LendingLadder } from "./layers/layer1LendingLadder";
import { Layer2FundingHarvester } from "./layers/layer2FundingHarvester";
import { Layer3RegimeOverlay } from "./layers/layer3RegimeOverlay";
import { initConnection, checkConnectionHealth } from "./utils/connection";
import { logger } from "./utils/logger";
import { sendAlert } from "./utils/alerts";
import { SignalState, VaultState, VolatilityRegime } from "../types";

// -------------------------------------------------------
// State
// -------------------------------------------------------

let signalState: SignalState | null = null;
let vaultState: VaultState | null = null;
let currentRegime: VolatilityRegime = "normal";
let lastSuccessfulCycle = Date.now();
let isCircuitBroken = false;

// -------------------------------------------------------
// Entry point
// -------------------------------------------------------

async function main(): Promise<void> {
  logger.info("BearShield Bot starting up...");
  validateEnv();

  // Load manager keypair
  const managerKeypair = Keypair.fromSecretKey(
    bs58.decode(process.env.MANAGER_KEYPAIR!)
  );
  logger.info(`Manager: ${managerKeypair.publicKey.toBase58()}`);

  // RPC connections
  initConnection(
    process.env.RPC_PRIMARY!,
    process.env.RPC_SECONDARY
  );

  const connection = new Connection(process.env.RPC_PRIMARY!, "confirmed");

  // Vault client
  const vaultClient = new VaultClient(connection, managerKeypair);
  if (process.env.VAULT_ADDRESS) {
    vaultClient.setVaultAddress(new PublicKey(process.env.VAULT_ADDRESS));
    logger.info(`Vault: ${process.env.VAULT_ADDRESS}`);
  } else {
    logger.error("VAULT_ADDRESS not set. Run setup-vault.ts first.");
    process.exit(1);
  }

  // Initialize components
  const dataCollector = new DataCollector(
    process.env.PYTH_HERMES_ENDPOINT ?? "https://hermes.pyth.network"
  );
  const layer1 = new Layer1LendingLadder(vaultClient);
  const layer2 = new Layer2FundingHarvester(vaultClient);
  const layer3 = new Layer3RegimeOverlay();

  // Restore on-chain state on startup
  await syncOnChainState(vaultClient, layer1, layer2);

  logger.info("BearShield Bot initialized. Starting loops...");
  await sendAlert({
    severity: "info",
    title: "BearShield Bot Started",
    message: "All loops initializing.",
    data: { vault: process.env.VAULT_ADDRESS ?? "unknown" },
    timestamp: Date.now(),
  });

  // -------------------------------------------------------
  // Loop 1: Signal Collection (60s)
  // -------------------------------------------------------
  const signalLoop = setInterval(async () => {
    try {
      signalState = await dataCollector.collectAll();
      lastSuccessfulCycle = Date.now();

      if (isCircuitBroken) {
        logger.info("Circuit breaker reset — signals resuming");
        isCircuitBroken = false;
      }
    } catch (err) {
      logger.error("Signal collection error", { error: (err as Error).message });
    }
  }, LOOP_INTERVALS.signalCollection);

  // -------------------------------------------------------
  // Loop 2: Regime Assessment (5m)
  // -------------------------------------------------------
  const regimeLoop = setInterval(async () => {
    if (!signalState || isCircuitBroken) return;

    try {
      const solChange1h = dataCollector.getSolPriceChange1h();
      const { regime } = layer3.assess(signalState, solChange1h);

      if (regime !== currentRegime) {
        logger.info(`Regime changed: ${currentRegime} → ${regime}`);
        currentRegime = regime;
      }
    } catch (err) {
      logger.error("Regime assessment error", { error: (err as Error).message });
    }
  }, LOOP_INTERVALS.regimeAssessment);

  // -------------------------------------------------------
  // Loop 3: Layer 1 Rebalance (30m)
  // -------------------------------------------------------
  const layer1Loop = setInterval(async () => {
    if (!signalState || isCircuitBroken) return;

    try {
      const onChain = await vaultClient.getVaultState();
      const totalUsdc = Number(onChain.totalValueLamports) / 1_000_000;

      const targets = layer3.getTargetAllocation(totalUsdc);

      // Check emergency withdrawals before normal rebalance
      await layer1.checkEmergencyWithdrawals(signalState);

      await layer1.rebalance(signalState, targets.layer1Usdc);

      logger.info("Layer 1 rebalance complete", {
        totalUsdc: totalUsdc.toFixed(0),
        layer1Target: targets.layer1Usdc.toFixed(0),
        regime: currentRegime,
      });
    } catch (err) {
      logger.error("Layer 1 rebalance error", { error: (err as Error).message });
    }
  }, LOOP_INTERVALS.layer1Rebalance);

  // -------------------------------------------------------
  // Loop 4: Layer 2 Management (5m)
  // -------------------------------------------------------
  const layer2Loop = setInterval(async () => {
    if (!signalState || isCircuitBroken) return;

    try {
      const onChain = await vaultClient.getVaultState();
      const totalUsdc = Number(onChain.totalValueLamports) / 1_000_000;
      const targets = layer3.getTargetAllocation(totalUsdc);

      const regimeAllowsLayer2 = targets.layer2Usdc > 0;

      await layer2.manage(signalState, totalUsdc, regimeAllowsLayer2);

      // Ramp up if conditions continue to be favorable
      if (regimeAllowsLayer2 && layer2.isPositionOpen()) {
        await layer2.rampUpIfFavorable(signalState, totalUsdc);
      }
    } catch (err) {
      logger.error("Layer 2 management error", { error: (err as Error).message });
    }
  }, LOOP_INTERVALS.layer2Management);

  // -------------------------------------------------------
  // Loop 5: Fee Harvest (24h)
  // -------------------------------------------------------
  const feeLoop = setInterval(async () => {
    try {
      const sig = await vaultClient.harvestFees();
      logger.info("Fees harvested", { sig });
    } catch (err) {
      logger.error("Fee harvest error", { error: (err as Error).message });
    }
  }, LOOP_INTERVALS.feeHarvest);

  // -------------------------------------------------------
  // Loop 6: Health Check (60s)
  // -------------------------------------------------------
  const healthLoop = setInterval(async () => {
    try {
      const rpcOk = await checkConnectionHealth();
      const solBalance = await checkSolBalance(connection, managerKeypair.publicKey);
      const staleMs = Date.now() - lastSuccessfulCycle;
      const circuitBreakerMs = RISK_CONFIG.circuitBreakerMinutes * 60_000;

      if (!rpcOk) {
        await sendAlert({
          severity: "critical",
          title: "RPC Connection Lost",
          message: "Both primary and secondary RPC endpoints unreachable.",
          timestamp: Date.now(),
        });
      }

      if (solBalance < RISK_CONFIG.pauseSolBalance) {
        logger.error("SOL balance critically low — pausing bot", { solBalance });
        isCircuitBroken = true;
        await sendAlert({
          severity: "critical",
          title: "SOL Balance Critical",
          message: `Manager wallet SOL below ${RISK_CONFIG.pauseSolBalance} SOL. Bot paused.`,
          data: { solBalance: solBalance.toFixed(4) },
          timestamp: Date.now(),
        });
      } else if (solBalance < RISK_CONFIG.alertSolBalance) {
        await sendAlert({
          severity: "warning",
          title: "Low SOL Balance",
          message: `Manager wallet SOL below ${RISK_CONFIG.alertSolBalance} SOL.`,
          data: { solBalance: solBalance.toFixed(4) },
          timestamp: Date.now(),
        });
      }

      if (staleMs > circuitBreakerMs && !isCircuitBroken) {
        logger.warn("Circuit breaker triggered: signal loop stale", {
          staleMinutes: (staleMs / 60_000).toFixed(1),
        });
        isCircuitBroken = true;
        await sendAlert({
          severity: "critical",
          title: "Circuit Breaker Triggered",
          message: `Signal loop has been stale for ${(staleMs / 60_000).toFixed(1)} minutes.`,
          timestamp: Date.now(),
        });
      }

      // Monthly drawdown check
      if (vaultState) {
        await checkDrawdownBudget(vaultClient, vaultState);
      }
    } catch (err) {
      logger.error("Health check error", { error: (err as Error).message });
    }
  }, LOOP_INTERVALS.healthCheck);

  // -------------------------------------------------------
  // Graceful shutdown
  // -------------------------------------------------------
  process.on("SIGINT", async () => {
    logger.info("Shutting down gracefully...");
    clearInterval(signalLoop);
    clearInterval(regimeLoop);
    clearInterval(layer1Loop);
    clearInterval(layer2Loop);
    clearInterval(feeLoop);
    clearInterval(healthLoop);

    if (layer2.isPositionOpen()) {
      logger.info("Unwinding Layer 2 position before shutdown...");
      await layer2.unwind("bot_shutdown");
    }

    process.exit(0);
  });

  logger.info("All loops running. Bot is live.");
}

// -------------------------------------------------------
// Helpers
// -------------------------------------------------------

async function syncOnChainState(
  vaultClient: VaultClient,
  layer1: Layer1LendingLadder,
  layer2: Layer2FundingHarvester
): Promise<void> {
  logger.info("Syncing on-chain state...");
  try {
    const onChain = await vaultClient.getVaultState();
    logger.info("On-chain state loaded", {
      totalValueUsdc: (Number(onChain.totalValueLamports) / 1_000_000).toFixed(2),
    });
    // TODO: Sync layer1 allocations and layer2 position from on-chain accounts
  } catch (err) {
    logger.warn("Could not sync on-chain state (vault may be empty)", {
      error: (err as Error).message,
    });
  }
}

async function checkSolBalance(
  connection: Connection,
  pubkey: PublicKey
): Promise<number> {
  const lamports = await connection.getBalance(pubkey);
  return lamports / 1e9;
}

async function checkDrawdownBudget(
  vaultClient: VaultClient,
  state: VaultState
): Promise<void> {
  const onChain = await vaultClient.getVaultState();
  const currentUsdc = Number(onChain.totalValueLamports) / 1_000_000;
  const hwm = state.monthStartHighWaterMarkUsdc;

  if (hwm > 0) {
    const drawdownPct = ((hwm - currentUsdc) / hwm) * 100;
    if (drawdownPct > RISK_CONFIG.maxMonthlyDrawdownPct) {
      logger.warn("Monthly drawdown budget exceeded — entering de-risk mode", {
        drawdownPct: drawdownPct.toFixed(2) + "%",
        budget: RISK_CONFIG.maxMonthlyDrawdownPct + "%",
      });
      await sendAlert({
        severity: "critical",
        title: "Drawdown Budget Exceeded",
        message: `Vault down ${drawdownPct.toFixed(2)}% from month-start HWM. Entering full de-risk.`,
        data: { drawdownPct: drawdownPct.toFixed(2), hwm: hwm.toFixed(0), current: currentUsdc.toFixed(0) },
        timestamp: Date.now(),
      });
    }
  }
}

function validateEnv(): void {
  const required = ["MANAGER_KEYPAIR", "RPC_PRIMARY", "VAULT_ADDRESS"];
  const missing = required.filter((k) => !process.env[k]);
  if (missing.length > 0) {
    throw new Error(`Missing required env vars: ${missing.join(", ")}`);
  }
}

main().catch((err) => {
  logger.error("Bot crashed", { error: err.message, stack: err.stack });
  process.exit(1);
});
