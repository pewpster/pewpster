import { Connection, Commitment } from "@solana/web3.js";
import { logger } from "./logger";

let primaryConnection: Connection | null = null;
let secondaryConnection: Connection | null = null;
let usingSecondary = false;

export function getConnection(): Connection {
  if (!primaryConnection) {
    throw new Error("Connection not initialized. Call initConnection() first.");
  }
  return usingSecondary && secondaryConnection
    ? secondaryConnection
    : primaryConnection;
}

export function initConnection(
  primaryRpc: string,
  secondaryRpc?: string,
  commitment: Commitment = "confirmed"
): void {
  primaryConnection = new Connection(primaryRpc, {
    commitment,
    confirmTransactionInitialTimeout: 60_000,
  });

  if (secondaryRpc) {
    secondaryConnection = new Connection(secondaryRpc, {
      commitment,
      confirmTransactionInitialTimeout: 60_000,
    });
  }

  logger.info("RPC connections initialized", {
    primary: primaryRpc,
    secondary: secondaryRpc ?? "none",
  });
}

export async function checkConnectionHealth(): Promise<boolean> {
  const conn = primaryConnection;
  if (!conn) return false;

  try {
    await conn.getSlot();
    if (usingSecondary) {
      logger.info("Primary RPC recovered, switching back");
      usingSecondary = false;
    }
    return true;
  } catch (primaryErr) {
    logger.warn("Primary RPC unreachable, trying secondary", {
      error: (primaryErr as Error).message,
    });

    if (secondaryConnection) {
      try {
        await secondaryConnection.getSlot();
        usingSecondary = true;
        logger.info("Switched to secondary RPC");
        return true;
      } catch (secondaryErr) {
        logger.error("Both RPC endpoints unreachable", {
          error: (secondaryErr as Error).message,
        });
      }
    }

    return false;
  }
}
