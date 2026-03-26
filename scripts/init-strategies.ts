/**
 * Initialize Strategies for BearShield Vault
 *
 * Initializes all 6 strategies across the 2 adaptors:
 *   Layer 1: Save, Kamino Lending, Drift Lend, Jupiter Lend
 *   Layer 2: Drift Perps (short), Jupiter Swap
 *
 * Run: ts-node scripts/init-strategies.ts
 */

import "dotenv/config";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import bs58 from "bs58";

import { PROGRAM_IDS } from "../config/vault.config";
import { VaultClient } from "../src/vault/vaultClient";
import { logger } from "../src/bot/utils/logger";
import { loadDeployment } from "./utils/loadDeployment";

// Market config addresses (replace with actual values from respective protocol docs)
const MARKET_CONFIGS = {
  // Save Finance USDC pool
  saveUsdcMarket: new PublicKey("8PbodeaosQP19SjYFx855UMqWxH2HynZLdBXmsrbac36"),
  // Kamino USDC market
  kaminoUsdcMarket: new PublicKey("7u3HeHxYDLhnCoErrtycNokbQYbWGzLs6JSDqGAv5PfF"),
  // Drift spot USDC market index 0
  driftUsdcMarket: new PublicKey("6gMq3mRCKf8aP3ttTyYhuijVZ2LGi14oDsBbkgubfLB3"),
  // Jupiter Lend USDC pool
  jupiterUsdcMarket: new PublicKey("C6kYXcaRUMqeBF5fhg165RWU7AnpT9z92fvKNoMqjmz6"),
  // SOL-PERP market on Drift (market index 0)
  driftSolPerpMarket: new PublicKey("8UJgxaiQx5nTrdDgph5FiahMmzduuLTLf5WmsPegYA6W"),
  // Jupiter swap program
  jupiterSwapProgram: new PublicKey("JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4"),
} as const;

interface StrategyDef {
  name: string;
  adaptor: PublicKey;
  strategyType: string;
  marketConfig: PublicKey;
}

const STRATEGIES: StrategyDef[] = [
  // Layer 1
  {
    name: "Save USDC Lending",
    adaptor: PROGRAM_IDS.lendingAdaptor,
    strategyType: "save_lend",
    marketConfig: MARKET_CONFIGS.saveUsdcMarket,
  },
  {
    name: "Kamino USDC Lending",
    adaptor: PROGRAM_IDS.lendingAdaptor,
    strategyType: "kamino_lend",
    marketConfig: MARKET_CONFIGS.kaminoUsdcMarket,
  },
  {
    name: "Drift USDC Lending",
    adaptor: PROGRAM_IDS.driftAdaptor,
    strategyType: "drift_lend",
    marketConfig: MARKET_CONFIGS.driftUsdcMarket,
  },
  {
    name: "Jupiter USDC Lending",
    adaptor: PROGRAM_IDS.lendingAdaptor,
    strategyType: "jupiter_lend",
    marketConfig: MARKET_CONFIGS.jupiterUsdcMarket,
  },
  // Layer 2
  {
    name: "Drift SOL-PERP Short",
    adaptor: PROGRAM_IDS.driftAdaptor,
    strategyType: "drift_perps",
    marketConfig: MARKET_CONFIGS.driftSolPerpMarket,
  },
  {
    name: "Jupiter SOL Spot Swap",
    adaptor: PROGRAM_IDS.lendingAdaptor,
    strategyType: "jupiter_swap",
    marketConfig: MARKET_CONFIGS.jupiterSwapProgram,
  },
];

async function main() {
  const deployment = loadDeployment();
  const vaultAddress = new PublicKey(deployment.vaultAddress);
  logger.info(`Initializing strategies for vault: ${vaultAddress.toBase58()}`);

  const managerKeypair = Keypair.fromSecretKey(
    bs58.decode(process.env.MANAGER_KEYPAIR!)
  );
  const connection = new Connection(process.env.RPC_PRIMARY!, "confirmed");
  const client = new VaultClient(connection, managerKeypair);
  client.setVaultAddress(vaultAddress);

  for (const strategy of STRATEGIES) {
    logger.info(`Initializing strategy: ${strategy.name}`);
    await client.initStrategy(
      strategy.adaptor,
      strategy.strategyType,
      strategy.marketConfig
    );
    logger.info(`Initialized: ${strategy.name}`);

    // Small delay to avoid RPC rate limits
    await new Promise((res) => setTimeout(res, 1000));
  }

  logger.info("\nAll 6 strategies initialized!");
  logger.info("Vault is ready. Start the bot: npm run dev");
}

main().catch((err) => {
  logger.error("Strategy init failed", { error: err.message });
  process.exit(1);
});
