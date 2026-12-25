import type { Settings } from "../config/env.js";
import type { AssetConfig, Network } from "../config/networks.js";
import { formatAmount, formatUsd, usdToRaw } from "../core/amount.js";
import { AppError } from "../core/errors.js";
import { hostOf } from "../core/http.js";
import type { PoolReport } from "../core/pool.js";
import type { ChainEndpoint, PlanContext } from "./types.js";

/** The user's endpoints first (they're ranked first too while healthy, unless PREFER_CUSTOM_RPC=false), then the built-in ones. */
export function buildEndpoints(network: Network, settings: Settings): ChainEndpoint[] {
  const custom: ChainEndpoint[] = settings.custom[network.id].map((entry) => ({
    url: entry.url,
    label: entry.label,
    operator: entry.operator,
    custom: true,
    kind: entry.kind,
    headers: entry.headers,
  }));
  const builtin: ChainEndpoint[] = network.endpoints.map((spec) => ({
    url: spec.url,
    label: hostOf(spec.url),
    operator: spec.operator,
    custom: false,
    tracking: spec.tracking,
    kind: spec.kind,
    headers: hostOf(spec.url) === "api.trongrid.io" && settings.trongridApiKey ? { "TRON-PRO-API-KEY": settings.trongridApiKey } : undefined,
  }));
  return [...custom, ...builtin.filter((endpoint) => !custom.some((entry) => entry.url === endpoint.url && entry.kind === endpoint.kind))];
}

export function amountText(raw: bigint, asset: AssetConfig): string {
  return `${formatAmount(raw, asset.decimals)} ${asset.symbol}`;
}

/** Native coin worth `ctx.reserveUsd`, kept back by a "max" send. */
export function reserveRaw(asset: AssetConfig, ctx: PlanContext): bigint {
  if (ctx.reserveUsd === 0) return 0n;
  const price = ctx.prices.usd(asset.price);
  if (!price) {
    throw new AppError(
      `"max" keeps $${ctx.reserveUsd} worth of ${asset.symbol} in the account, but no ${asset.symbol} price is available right now`,
      "Try again in a minute, or enter an exact amount instead of max.",
    );
  }
  return usdToRaw(ctx.reserveUsd, price, asset.decimals);
}

/** Balance minus the most the fee can be, minus the reserve. Throws a clear message when nothing is left. */
export function nativeMaxAmount(balance: bigint, fee: bigint, reserve: bigint, asset: AssetConfig, ctx: PlanContext): bigint {
  const amount = balance - fee - reserve;
  if (amount <= 0n) {
    const price = ctx.prices.usd(asset.price);
    const usd = (raw: bigint) => (price ? ` (${formatUsd((Number(raw) / 10 ** asset.decimals) * price)})` : "");
    throw new AppError(
      `Nothing left to send with "max": the balance is ${amountText(balance, asset)}${usd(balance)}, the network fee can be up to ` +
        `${amountText(fee, asset)}${usd(fee)} and the reserve is ${amountText(reserve, asset)}${usd(reserve)}`,
    );
  }
  return amount;
}

export function requireBalance(balance: bigint, needed: bigint, asset: AssetConfig, what: string): void {
  if (balance < needed) {
    throw new AppError(`Not enough ${asset.symbol} ${what}: needs ${amountText(needed, asset)}, the account has ${amountText(balance, asset)}`);
  }
}

/** Recognizes addresses of the other networks, for a helpful message when one is pasted on the wrong network. */
export function guessAddressNetwork(input: string): string | undefined {
  const text = input.trim();
  if (/^0x[0-9a-fA-F]{40}$/.test(text)) return "an EVM network (Ethereum, BNB Smart Chain, Polygon, Base, Arbitrum)";
  if (/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(text)) return "TRON";
  if (/^(bc1|[13])[a-zA-HJ-NP-Z0-9]{25,62}$/.test(text)) return "Bitcoin";
  if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(text)) return "Solana";
  return undefined;
}

export function wrongNetworkHint(input: string, network: Network): string {
  const guess = guessAddressNetwork(input);
  return guess ? `It looks like an address for ${guess}, not ${network.name}.` : `Paste a ${network.name} address.`;
}

/** Warnings that apply to every network's health report. */
export function poolWarnings(report: PoolReport<ChainEndpoint>): string[] {
  const warnings: string[] = [];
  const custom = report.endpoints.filter((entry) => entry.endpoint.custom);
  const badCustom = custom.filter((entry) => entry.status !== "healthy");
  for (const entry of badCustom) {
    warnings.push(`Your endpoint ${entry.endpoint.label} is ${entry.status}${entry.detail ? `: ${entry.detail}` : ""}`);
  }
  if (report.healthy === 1) warnings.push("Only one healthy endpoint: no failover if it goes down");
  else if (report.healthy > 1 && report.healthyOperators === 1) warnings.push("All healthy endpoints belong to one operator");
  if (report.clockSuspect) warnings.push("Every endpoint looked stale by this computer's clock: check the system time");
  const wrong = report.endpoints.filter((entry) => entry.status === "wrong-chain" || entry.status === "ahead");
  if (wrong.length) warnings.push(`${wrong.length} endpoint${wrong.length > 1 ? "s" : ""} excluded for serving a different chain or fork`);
  return warnings;
}
