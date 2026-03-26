/**
 * BearShield Vault Setup Script
 *
 * Creates the vault on-chain and saves the address for the bot to use.
 * Run with:
 *   ts-node scripts/setup-vault.ts --cluster devnet
 *   ts-node scripts/setup-vault.ts --cluster mainnet-beta
 */

import "dotenv/config";
import { Connection, Keypair, clusterApiUrl } from "@solana/web3.js";
import bs58 from "bs58";
import fs from "fs";
import path from "path";

import { VAULT_CONFIG } from "../config/vault.config";
import { VaultClient } from "../src/vault/vaultClient";
import { logger } from "../src/bot/utils/logger";

async function main() {
  const cluster = process.argv.includes("--cluster")
    ? (process.argv[process.argv.indexOf("--cluster") + 1] as
        | "devnet"
        | "mainnet-beta")
    : "devnet";

  logger.info(`Setting up BearShield vault on ${cluster}`);

  // -------------------------------------------------------
  // Load keypair
  // -------------------------------------------------------
  const managerPrivkey = process.env.MANAGER_KEYPAIR;
  if (!managerPrivkey) {
    throw new Error("MANAGER_KEYPAIR not set in environment");
  }

  const managerKeypair = Keypair.fromSecretKey(bs58.decode(managerPrivkey));
  logger.info(`Manager: ${managerKeypair.publicKey.toBase58()}`);

  // -------------------------------------------------------
  // RPC connection
  // -------------------------------------------------------
  const rpcUrl =
    process.env.RPC_PRIMARY ?? clusterApiUrl(cluster);

  const connection = new Connection(rpcUrl, "confirmed");
  const balance = await connection.getBalance(managerKeypair.publicKey);
  logger.info(`Manager SOL balance: ${(balance / 1e9).toFixed(4)} SOL`);

  if (balance < 0.2 * 1e9) {
    logger.error("Insufficient SOL for transaction fees. Fund manager wallet.");
    process.exit(1);
  }

  // -------------------------------------------------------
  // Create vault
  // -------------------------------------------------------
  const client = new VaultClient(connection, managerKeypair);

  const vaultAddress = await client.createVault({
    vaultAssetMint: VAULT_CONFIG.vaultAssetMint,
    maxCap: VAULT_CONFIG.maxCap,
    managerManagementFee: VAULT_CONFIG.managerManagementFee,
    managerPerformanceFee: VAULT_CONFIG.managerPerformanceFee,
    redemptionFee: VAULT_CONFIG.redemptionFee,
    issuanceFee: VAULT_CONFIG.issuanceFee,
    withdrawalWaitingPeriod: VAULT_CONFIG.withdrawalWaitingPeriod,
    lockedProfitDegradationDuration:
      VAULT_CONFIG.lockedProfitDegradationDuration,
  });

  // -------------------------------------------------------
  // Persist vault address
  // -------------------------------------------------------
  const deploymentFile = path.join(
    __dirname,
    `../config/deployment.${cluster}.json`
  );

  const existing = fs.existsSync(deploymentFile)
    ? JSON.parse(fs.readFileSync(deploymentFile, "utf-8"))
    : {};

  const deployment = {
    ...existing,
    vaultAddress: vaultAddress.toBase58(),
    cluster,
    createdAt: new Date().toISOString(),
    manager: managerKeypair.publicKey.toBase58(),
  };

  fs.writeFileSync(deploymentFile, JSON.stringify(deployment, null, 2));
  logger.info(`Vault address saved to ${deploymentFile}`);
  logger.info(`\nVault setup complete!`);
  logger.info(`Address: ${vaultAddress.toBase58()}`);
  logger.info(`\nNext steps:`);
  logger.info(`  1. Set VAULT_ADDRESS=${vaultAddress.toBase58()} in .env`);
  logger.info(`  2. Run: ts-node scripts/add-adaptors.ts`);
  logger.info(`  3. Run: ts-node scripts/init-strategies.ts`);
}

main().catch((err) => {
  logger.error("Vault setup failed", { error: err.message });
  process.exit(1);
});
