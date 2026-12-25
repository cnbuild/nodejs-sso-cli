import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { nativeMaxAmount } from "../src/chains/common.js";
import type { PlanContext } from "../src/chains/types.js";
import type { AssetConfig } from "../src/config/networks.js";
import { formatAmount, formatAmountGrouped, parseAmount, rawToUsd, usdToRaw } from "../src/core/amount.js";
import { AppError, describeError, redact } from "../src/core/errors.js";
import type { PriceBook } from "../src/core/prices.js";

describe("amounts", () => {
  it("parses decimal amounts into the smallest unit", () => {
    assert.equal(parseAmount("1.5", 6, "USDT"), 1_500_000n);
    assert.equal(parseAmount(".5", 18, "ETH"), 500_000_000_000_000_000n);
    assert.equal(parseAmount("0.00000001", 8, "BTC"), 1n);
    assert.equal(parseAmount(" 1_000 ", 6, "USDC"), 1_000_000_000n);
  });

  it("refuses ambiguous, malformed, zero and over-precise amounts", () => {
    assert.throws(() => parseAmount("1,5", 6, "USDT"), /dot for decimals/);
    assert.throws(() => parseAmount("1e5", 6, "USDT"), /isn't a valid amount/);
    assert.throws(() => parseAmount("-1", 6, "USDT"), /isn't a valid amount/);
    assert.throws(() => parseAmount("0", 6, "USDT"), /greater than 0/);
    assert.throws(() => parseAmount("0.0000001", 6, "USDT"), /USDT has 6 decimal places, but the amount has 7/);
    assert.throws(() => parseAmount(".", 6, "USDT"), /isn't a valid amount/);
  });

  it("formats raw amounts exactly as amount / 10^decimals", () => {
    assert.equal(formatAmount(1_500_000n, 6), "1.5");
    assert.equal(formatAmount(1n, 18), "0.000000000000000001");
    assert.equal(formatAmountGrouped(1_234_567_891_000n, 6), "1,234,567.891");
    assert.equal(formatAmountGrouped(1_234_567_891_000_000n, 6), "1,234,567,891");
    assert.equal(formatAmountGrouped(999n, 0), "999");
    assert.equal(rawToUsd(2_500_000n, 6, 1), 2.5);
  });

  it("converts a USD reserve to raw units, rounding up so the reserve is never short", () => {
    assert.equal(usdToRaw(0.5, 2000, 18), 250_000_000_000_000n); // exactly 0.00025 ETH
    assert.equal(usdToRaw(0.5, 3, 6), 166_667n); // 0.1666666… rounded up
    assert.equal(usdToRaw(0.5, 43_506.1, 8), 1_150n); // 1149.26 sat rounded up
    assert.equal(usdToRaw(0, 100, 9), 0n);
    assert.throws(() => usdToRaw(0.5, 0, 18), AppError);
  });
});

describe("max for native coins", () => {
  const eth: AssetConfig = { symbol: "ETH", name: "Ether", decimals: 18, price: "ETH", native: true } as AssetConfig;
  const prices = { usd: () => 2000, sources: () => [], isFallback: () => false, ok: ["test"], failed: [] } as unknown as PriceBook;
  const ctx = { prices, reserveUsd: 0.5 } as PlanContext;

  it("is balance - fee - reserve", () => {
    assert.equal(nativeMaxAmount(1_000_000_000_000_000_000n, 21_000n * 2_000_000_000n, 250_000_000_000_000n, eth, ctx), 999_708_000_000_000_000n);
  });

  it("explains, with USD values, why nothing is left", () => {
    assert.throws(
      () => nativeMaxAmount(300_000_000_000_000n, 100_000_000_000_000n, 250_000_000_000_000n, eth, ctx),
      (error: Error) => error instanceof AppError && /balance is 0\.0003 ETH \(\$0\.60\)/.test(error.message) && /reserve is 0\.00025 ETH \(\$0\.50\)/.test(error.message),
    );
  });
});

describe("error text", () => {
  it("never prints RPC URLs or keys", () => {
    assert.equal(redact("POST https://eth-mainnet.g.alchemy.com/v2/abcdefSECRET123 failed"), "POST eth-mainnet.g.alchemy.com failed");
    assert.equal(redact("request ?apikey=SECRET&x=1"), "request ?apikey=[redacted]&x=1");
    const error = new Error("fetch failed for https://solana-mainnet.g.alchemy.com/v2/SECRET\nstack line");
    assert.equal(describeError(error), "fetch failed for solana-mainnet.g.alchemy.com");
  });

  it("prefers the user-facing AppError in a cause chain", () => {
    const error = new Error("outer", { cause: new AppError("Not enough ETH") });
    assert.equal(describeError(error), "Not enough ETH");
  });
});
