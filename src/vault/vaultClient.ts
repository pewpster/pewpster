import {
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import { AnchorProvider, Wallet } from "@coral-xyz/anchor";
import { logger } from "../bot/utils/logger";

// Type stubs for @voltr/vault-sdk
// Replace with actual SDK types once installed
interface VaultSdk {
  createVault(params: CreateVaultParams): Promise<{ vaultAddress: PublicKey; tx: Transaction }>;
  addAdaptor(params: AddAdaptorParams): Promise<Transaction>;
  initStrategy(params: InitStrategyParams): Promise<Transaction>;
  depositStrategy(params: DepositStrategyParams): Promise<Transaction>;
  withdrawStrategy(params: WithdrawStrategyParams): Promise<Transaction>;
  createHarvestFeeIx(params: HarvestFeeParams): Promise<Transaction>;
  getVaultState(vaultAddress: PublicKey): Promise<VaultOnChainState>;
}

interface CreateVaultParams {
  vaultAssetMint: PublicKey;
  maxCap: bigint;
  managerManagementFee: number;
  managerPerformanceFee: number;
  redemptionFee: number;
  issuanceFee: number;
  withdrawalWaitingPeriod: number;
  lockedProfitDegradationDuration: number;
}

interface AddAdaptorParams {
  vault: PublicKey;
  adaptorProgramId: PublicKey;
}

interface InitStrategyParams {
  vault: PublicKey;
  adaptor: PublicKey;
  strategyType: string;
  marketConfig: PublicKey;
}

interface DepositStrategyParams {
  vault: PublicKey;
  adaptor: PublicKey;
  strategy: PublicKey;
  amountLamports: bigint;
}

interface WithdrawStrategyParams {
  vault: PublicKey;
  adaptor: PublicKey;
  strategy: PublicKey;
  amountLamports: bigint;
}

interface HarvestFeeParams {
  vault: PublicKey;
}

interface VaultOnChainState {
  totalValueLamports: bigint;
  idleLamports: bigint;
  managementFeeBps: number;
  performanceFeeBps: number;
  highWaterMark: bigint;
}

export class VaultClient {
  private sdk: VaultSdk;
  private connection: Connection;
  private managerKeypair: Keypair;
  private vaultAddress: PublicKey | null = null;

  constructor(connection: Connection, managerKeypair: Keypair) {
    this.connection = connection;
    this.managerKeypair = managerKeypair;

    // Initialize Ranger Earn SDK
    // In production: import { VaultSdk } from "@voltr/vault-sdk"
    // and initialize with provider
    const provider = new AnchorProvider(
      connection,
      new Wallet(managerKeypair),
      { commitment: "confirmed" }
    );
    this.sdk = this.createSdkStub(provider);
  }

  // -------------------------------------------------------
  // Vault lifecycle
  // -------------------------------------------------------

  async createVault(params: CreateVaultParams): Promise<PublicKey> {
    logger.info("Creating BearShield vault on-chain...");

    const { vaultAddress, tx } = await this.sdk.createVault(params);

    await sendAndConfirmTransaction(this.connection, tx, [this.managerKeypair], {
      commitment: "confirmed",
    });

    this.vaultAddress = vaultAddress;
    logger.info("Vault created", { address: vaultAddress.toBase58() });
    return vaultAddress;
  }

  async addAdaptor(adaptorProgramId: PublicKey): Promise<void> {
    this.requireVault();
    logger.info("Adding adaptor", { adaptor: adaptorProgramId.toBase58() });

    const tx = await this.sdk.addAdaptor({
      vault: this.vaultAddress!,
      adaptorProgramId,
    });

    await sendAndConfirmTransaction(this.connection, tx, [this.managerKeypair], {
      commitment: "confirmed",
    });

    logger.info("Adaptor added", { adaptor: adaptorProgramId.toBase58() });
  }

  async initStrategy(
    adaptor: PublicKey,
    strategyType: string,
    marketConfig: PublicKey
  ): Promise<void> {
    this.requireVault();
    logger.info("Initializing strategy", { adaptor: adaptor.toBase58(), strategyType });

    const tx = await this.sdk.initStrategy({
      vault: this.vaultAddress!,
      adaptor,
      strategyType,
      marketConfig,
    });

    await sendAndConfirmTransaction(this.connection, tx, [this.managerKeypair], {
      commitment: "confirmed",
    });

    logger.info("Strategy initialized", { strategyType });
  }

  // -------------------------------------------------------
  // Strategy operations (called by bot loops)
  // -------------------------------------------------------

  async depositToStrategy(
    adaptor: PublicKey,
    strategy: PublicKey,
    amountUsdc: number
  ): Promise<string> {
    this.requireVault();
    const lamports = BigInt(Math.floor(amountUsdc * 1_000_000)); // USDC has 6 decimals

    const tx = await this.sdk.depositStrategy({
      vault: this.vaultAddress!,
      adaptor,
      strategy,
      amountLamports: lamports,
    });

    const sig = await sendAndConfirmTransaction(
      this.connection,
      tx,
      [this.managerKeypair],
      { commitment: "confirmed" }
    );

    logger.info("Deposited to strategy", {
      adaptor: adaptor.toBase58(),
      amountUsdc,
      sig,
    });

    return sig;
  }

  async withdrawFromStrategy(
    adaptor: PublicKey,
    strategy: PublicKey,
    amountUsdc: number
  ): Promise<string> {
    this.requireVault();
    const lamports = BigInt(Math.floor(amountUsdc * 1_000_000));

    const tx = await this.sdk.withdrawStrategy({
      vault: this.vaultAddress!,
      adaptor,
      strategy,
      amountLamports: lamports,
    });

    const sig = await sendAndConfirmTransaction(
      this.connection,
      tx,
      [this.managerKeypair],
      { commitment: "confirmed" }
    );

    logger.info("Withdrew from strategy", {
      adaptor: adaptor.toBase58(),
      amountUsdc,
      sig,
    });

    return sig;
  }

  async harvestFees(): Promise<string> {
    this.requireVault();

    const tx = await this.sdk.createHarvestFeeIx({ vault: this.vaultAddress! });
    const sig = await sendAndConfirmTransaction(
      this.connection,
      tx,
      [this.managerKeypair],
      { commitment: "confirmed" }
    );

    logger.info("Fees harvested", { sig });
    return sig;
  }

  async getVaultState(): Promise<VaultOnChainState> {
    this.requireVault();
    return this.sdk.getVaultState(this.vaultAddress!);
  }

  setVaultAddress(address: PublicKey): void {
    this.vaultAddress = address;
  }

  getVaultAddress(): PublicKey | null {
    return this.vaultAddress;
  }

  // -------------------------------------------------------
  // Private helpers
  // -------------------------------------------------------

  private requireVault(): void {
    if (!this.vaultAddress) {
      throw new Error(
        "Vault address not set. Create vault first or load from env."
      );
    }
  }

  /**
   * SDK stub — replace the body of this method with the real
   * @voltr/vault-sdk initialization once the package is installed.
   */
  private createSdkStub(_provider: AnchorProvider): VaultSdk {
    return {
      createVault: async () => {
        throw new Error("SDK not implemented — install @voltr/vault-sdk");
      },
      addAdaptor: async () => {
        throw new Error("SDK not implemented — install @voltr/vault-sdk");
      },
      initStrategy: async () => {
        throw new Error("SDK not implemented — install @voltr/vault-sdk");
      },
      depositStrategy: async () => {
        throw new Error("SDK not implemented — install @voltr/vault-sdk");
      },
      withdrawStrategy: async () => {
        throw new Error("SDK not implemented — install @voltr/vault-sdk");
      },
      createHarvestFeeIx: async () => {
        throw new Error("SDK not implemented — install @voltr/vault-sdk");
      },
      getVaultState: async () => {
        throw new Error("SDK not implemented — install @voltr/vault-sdk");
      },
    };
  }
}
