/**
 * Add Adaptors to BearShield Vault
 *
 * Registers the Lending and Drift adaptors with the vault.
 * Must be run after setup-vault.ts.
 *
 * Run: ts-node scripts/add-adaptors.ts
 */

import "dotenv/config";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import bs58 from "bs58";

import { PROGRAM_IDS } from "../config/vault.config";
import { VaultClient } from "../src/vault/vaultClient";
import { logger } from "../src/bot/utils/logger";
import { loadDeployment } from "./utils/loadDeployment";

async function main() {
  const deployment = loadDeployment();
  const vaultAddress = new PublicKey(deployment.vaultAddress);
  logger.info(`Adding adaptors to vault: ${vaultAddress.toBase58()}`);

  const managerKeypair = Keypair.fromSecretKey(
    bs58.decode(process.env.MANAGER_KEYPAIR!)
  );
  const connection = new Connection(process.env.RPC_PRIMARY!, "confirmed");
  const client = new VaultClient(connection, managerKeypair);
  client.setVaultAddress(vaultAddress);

  const adaptors = [
    { name: "Lending Adaptor", programId: PROGRAM_IDS.lendingAdaptor },
    { name: "Drift Adaptor", programId: PROGRAM_IDS.driftAdaptor },
  ];

  for (const adaptor of adaptors) {
    logger.info(`Adding ${adaptor.name}...`);
    await client.addAdaptor(adaptor.programId);
    logger.info(`${adaptor.name} added successfully`);
  }

  logger.info("All adaptors registered. Run: ts-node scripts/init-strategies.ts");
}

main().catch((err) => {
  logger.error("Add adaptors failed", { error: err.message });
  process.exit(1);
});
