import fs from "fs";
import path from "path";

export interface Deployment {
  vaultAddress: string;
  cluster: string;
  createdAt: string;
  manager: string;
}

export function loadDeployment(): Deployment {
  const cluster = process.env.CLUSTER ?? "devnet";

  // Prefer explicit env var
  if (process.env.VAULT_ADDRESS) {
    return {
      vaultAddress: process.env.VAULT_ADDRESS,
      cluster,
      createdAt: "",
      manager: "",
    };
  }

  const file = path.join(__dirname, `../../config/deployment.${cluster}.json`);
  if (!fs.existsSync(file)) {
    throw new Error(
      `Deployment file not found: ${file}\n` +
        `Run: ts-node scripts/setup-vault.ts --cluster ${cluster}`
    );
  }

  return JSON.parse(fs.readFileSync(file, "utf-8")) as Deployment;
}
