import type { BitcoinApiKind, AssetConfig, Network } from "../config/networks.js";
import type { PriceBook } from "../core/prices.js";
import type { Endpoint, PoolReport } from "../core/pool.js";
import type { DerivedAccount, KeyRing } from "../wallet/derive.js";

export interface ChainEndpoint extends Endpoint {
  /** Bitcoin only. */
  kind?: BitcoinApiKind;
}

export interface Holding {
  account: DerivedAccount;
  asset: AssetConfig;
  /** Balance in the asset's smallest unit. */
  raw: bigint;
  /** Bitcoin: net unconfirmed change, already included in `raw`. */
  pending?: bigint;
  /** Something the user must know about this balance (for example, it can't be moved). */
  note?: string;
}

export interface NetworkHealth {
  network: Network;
  report: PoolReport<ChainEndpoint>;
  warnings: string[];
  notes: string[];
}

export interface TransferIntent {
  account: DerivedAccount;
  asset: AssetConfig;
  to: string;
  amount: bigint | "max";
}

export interface PlanContext {
  prices: PriceBook;
  reserveUsd: number;
  keyring: KeyRing;
}

export interface ReviewLine {
  label: string;
  value: string;
}

export interface TransferResult {
  hash: string;
  explorerUrl: string;
  status: "confirmed" | "pending" | "failed" | "expired";
  detail?: string;
  /** Fee actually paid, in the native coin's smallest unit, when known. */
  feePaid?: bigint;
}

export interface TransferPlan {
  network: Network;
  asset: AssetConfig;
  from: DerivedAccount;
  to: string;
  /** Exact amount that will arrive, in the asset's smallest unit. */
  amount: bigint;
  isMax: boolean;
  /** Most the network fee can be, in the native coin's smallest unit. */
  fee: bigint;
  /** "up to" when the actual fee is usually lower than `fee`. */
  feeIsUpperBound: boolean;
  /** For a max send of the native coin: what stays in the account (the USD reserve). */
  reserve?: bigint;
  nativeBalance: bigint;
  /** Balance of the asset being sent (same as nativeBalance for the native coin). */
  assetBalance: bigint;
  details: ReviewLine[];
  warnings: string[];
  /** Signs, broadcasts and follows the transaction. Re-checks account state first. */
  send(progress: (message: string) => void): Promise<TransferResult>;
}

export interface ChainAdapter {
  readonly network: Network;
  health(mode: "quorum" | "all"): Promise<NetworkHealth>;
  balances(accounts: DerivedAccount[]): Promise<Holding[]>;
  /** Validates a recipient for this network and returns its canonical form. Throws AppError. */
  normalizeAddress(input: string): string;
  plan(intent: TransferIntent, context: PlanContext): Promise<TransferPlan>;
}
