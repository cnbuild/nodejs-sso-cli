import { formatUnits, parseUnits } from "viem";
import { AppError } from "./errors.js";

const AMOUNT_PATTERN = /^(\d+)?(\.\d+)?$/;

/**
 * Turns a decimal string such as "12.5" into the asset's smallest unit (amount × 10^decimals).
 * Commas are refused because "1,5" means 1.5 in some countries and 15 in others.
 */
export function parseAmount(input: string, decimals: number, symbol: string): bigint {
  const text = input.trim().replace(/_/g, "");
  if (text.includes(",")) throw new AppError(`Use a dot for decimals and no thousands separators, for example 1250.75`);
  if (!text || text === "." || !AMOUNT_PATTERN.test(text) || text.length > 80) {
    throw new AppError(`"${input.slice(0, 40)}" isn't a valid amount. Use digits with an optional decimal point, or "max"`);
  }
  const fraction = text.split(".")[1] ?? "";
  if (fraction.length > decimals) {
    throw new AppError(`${symbol} has ${decimals} decimal places, but the amount has ${fraction.length}`);
  }
  const raw = parseUnits(text.startsWith(".") ? `0${text}` : text, decimals);
  if (raw <= 0n) throw new AppError("The amount must be greater than 0");
  return raw;
}

/** Exact decimal string of raw / 10^decimals, without trailing zeros. */
export function formatAmount(raw: bigint, decimals: number): string {
  return formatUnits(raw, decimals);
}

/** Groups the integer part for readability while keeping every decimal digit: 1234567.891 -> 1,234,567.891 */
export function formatAmountGrouped(raw: bigint, decimals: number): string {
  const [whole = "0", fraction] = formatUnits(raw, decimals).split(".");
  const negative = whole.startsWith("-");
  const digits = negative ? whole.slice(1) : whole;
  const grouped = digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${negative ? "-" : ""}${grouped}${fraction ? `.${fraction}` : ""}`;
}

/** USD value of a raw amount. Precise enough for display and for the small reserve maths. */
export function rawToUsd(raw: bigint, decimals: number, usdPrice: number): number {
  return Number(formatUnits(raw, decimals)) * usdPrice;
}

/** Smallest raw amount worth at least `usd` dollars at `usdPrice`, rounded up so a reserve is never short. */
export function usdToRaw(usd: number, usdPrice: number, decimals: number): bigint {
  if (!(usdPrice > 0) || !(usd >= 0)) throw new AppError("A valid USD price is needed for this calculation");
  // Both values become integers in units of 1e-9 first, so 18-decimal assets don't suffer floating point drift.
  const usdNano = BigInt(Math.ceil(usd * 1e9));
  const priceNano = BigInt(Math.floor(usdPrice * 1e9));
  if (priceNano === 0n) throw new AppError("The USD price is too small to use");
  const numerator = usdNano * 10n ** BigInt(decimals);
  return (numerator + priceNano - 1n) / priceNano;
}

export function formatUsd(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  if (value > 0 && value < 0.01) return "<$0.01";
  return value.toLocaleString("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export function formatUsdPrice(value: number): string {
  const digits = value >= 100 ? 2 : value >= 1 ? 4 : 6;
  return value.toLocaleString("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: digits });
}
