import { describeError } from "./errors.js";
import { assertHttpOk, httpRequest } from "./http.js";

export const PRICE_SYMBOLS = ["BTC", "ETH", "BNB", "POL", "TRX", "SOL", "USDT", "USDC"] as const;
export type PriceSymbol = (typeof PRICE_SYMBOLS)[number];

export interface PriceBook {
  /** Median USD price, or undefined when no source had it. */
  usd(symbol: PriceSymbol): number | undefined;
  /** Number of sources behind each price. */
  sources(symbol: PriceSymbol): number;
  /** True when a stablecoin price is the $1 fallback rather than a quote. */
  isFallback(symbol: PriceSymbol): boolean;
  ok: string[];
  failed: Array<{ source: string; reason: string }>;
}

type Quotes = Partial<Record<PriceSymbol, number>>;

interface Source {
  name: string;
  fetch(signal: AbortSignal): Promise<Quotes>;
}

const TIMEOUT_MS = 7_000;
const CACHE_MS = 60_000;
const STABLECOINS: readonly PriceSymbol[] = ["USDT", "USDC"];

async function getJson(url: string, signal: AbortSignal): Promise<unknown> {
  const response = await httpRequest(url, { timeoutMs: TIMEOUT_MS, signal, maxBytes: 4 * 1024 * 1024 });
  assertHttpOk(response);
  if (response.json === undefined) throw new Error("not JSON");
  return response.json;
}

function positive(value: unknown): number | undefined {
  const number = typeof value === "string" ? Number(value) : typeof value === "number" ? value : NaN;
  return Number.isFinite(number) && number > 0 ? number : undefined;
}

const COINGECKO_IDS: Record<PriceSymbol, string> = {
  BTC: "bitcoin",
  ETH: "ethereum",
  BNB: "binancecoin",
  POL: "polygon-ecosystem-token",
  TRX: "tron",
  SOL: "solana",
  USDT: "tether",
  USDC: "usd-coin",
};

const KRAKEN_PAIRS: Record<PriceSymbol, string> = {
  BTC: "XBTUSD",
  ETH: "ETHUSD",
  BNB: "BNBUSD",
  POL: "POLUSD",
  TRX: "TRXUSD",
  SOL: "SOLUSD",
  USDT: "USDTUSD",
  USDC: "USDCUSD",
};

/** Five independent public price sources. The median is used, so one wrong source can't move a price. */
const SOURCES: Source[] = [
  {
    name: "CoinGecko",
    async fetch(signal) {
      const ids = Object.values(COINGECKO_IDS).join(",");
      const data = (await getJson(`https://api.coingecko.com/api/v3/simple/price?ids=${ids}&vs_currencies=usd`, signal)) as Record<string, { usd?: unknown }>;
      const quotes: Quotes = {};
      for (const symbol of PRICE_SYMBOLS) quotes[symbol] = positive(data[COINGECKO_IDS[symbol]]?.usd);
      return quotes;
    },
  },
  {
    name: "Coinbase",
    async fetch(signal) {
      const quotes: Quotes = {};
      await Promise.all(
        PRICE_SYMBOLS.map(async (symbol) => {
          try {
            const data = (await getJson(`https://api.coinbase.com/v2/prices/${symbol}-USD/spot`, signal)) as { data?: { amount?: unknown } };
            quotes[symbol] = positive(data.data?.amount);
          } catch {
            // Coinbase doesn't list every asset; the others still count.
          }
        }),
      );
      if (!Object.values(quotes).some(Boolean)) throw new Error("no prices returned");
      return quotes;
    },
  },
  {
    name: "Kraken",
    async fetch(signal) {
      const pairs = Object.values(KRAKEN_PAIRS).join(",");
      const data = (await getJson(`https://api.kraken.com/0/public/Ticker?pair=${pairs}`, signal)) as {
        error?: unknown[];
        result?: Record<string, { c?: unknown[] }>;
      };
      if (!data.result) throw new Error(String(data.error?.[0] ?? "no result"));
      const quotes: Quotes = {};
      for (const [key, ticker] of Object.entries(data.result)) {
        // Kraken renames some pairs in its answer (XBTUSD -> XXBTZUSD, USDTUSD -> USDTZUSD).
        const symbol = PRICE_SYMBOLS.find((candidate) => {
          const base = KRAKEN_PAIRS[candidate].replace(/USD$/, "");
          return key === `${base}USD` || key === `X${base}ZUSD` || key === `${base}ZUSD`;
        });
        if (symbol) quotes[symbol] = positive(ticker.c?.[0]);
      }
      return quotes;
    },
  },
  {
    name: "Binance",
    async fetch(signal) {
      const symbols = PRICE_SYMBOLS.filter((symbol) => symbol !== "USDT").map((symbol) => `"${symbol}USDT"`);
      const data = (await getJson(`https://data-api.binance.vision/api/v3/ticker/price?symbols=[${symbols.join(",")}]`, signal)) as Array<{
        symbol?: string;
        price?: unknown;
      }>;
      if (!Array.isArray(data)) throw new Error("unexpected answer");
      const quotes: Quotes = {};
      for (const entry of data) {
        const symbol = PRICE_SYMBOLS.find((candidate) => `${candidate}USDT` === entry.symbol);
        if (symbol) quotes[symbol] = positive(entry.price);
      }
      return quotes;
    },
  },
  {
    name: "OKX",
    async fetch(signal) {
      const data = (await getJson("https://www.okx.com/api/v5/market/tickers?instType=SPOT", signal)) as { data?: Array<{ instId?: string; last?: unknown }> };
      if (!Array.isArray(data.data)) throw new Error("unexpected answer");
      const quotes: Quotes = {};
      for (const entry of data.data) {
        const symbol = PRICE_SYMBOLS.find((candidate) => candidate !== "USDT" && `${candidate}-USDT` === entry.instId);
        if (symbol) quotes[symbol] = positive(entry.last);
      }
      return quotes;
    },
  },
];

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

let cached: { at: number; book: Promise<PriceBook> } | undefined;

/** USD prices from five public sources, median per asset, cached for a minute. */
export function getPrices(): Promise<PriceBook> {
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.book;
  const book = loadPrices();
  cached = { at: Date.now(), book };
  book.catch(() => {
    cached = undefined;
  });
  return book;
}

async function loadPrices(): Promise<PriceBook> {
  const signal = AbortSignal.timeout(TIMEOUT_MS + 1_000);
  const results = await Promise.all(
    SOURCES.map(async (source) => {
      try {
        return { source: source.name, quotes: await source.fetch(signal) };
      } catch (error) {
        return { source: source.name, error: describeError(error) };
      }
    }),
  );
  const collected = new Map<PriceSymbol, number[]>();
  const ok: string[] = [];
  const failed: PriceBook["failed"] = [];
  for (const result of results) {
    if ("error" in result) {
      failed.push({ source: result.source, reason: result.error ?? "failed" });
      continue;
    }
    ok.push(result.source);
    for (const symbol of PRICE_SYMBOLS) {
      const price = result.quotes[symbol];
      if (price !== undefined) collected.set(symbol, [...(collected.get(symbol) ?? []), price]);
    }
  }
  const prices = new Map<PriceSymbol, number>();
  for (const [symbol, values] of collected) prices.set(symbol, median(values));
  return {
    usd: (symbol) => prices.get(symbol) ?? (STABLECOINS.includes(symbol) ? 1 : undefined),
    sources: (symbol) => collected.get(symbol)?.length ?? 0,
    isFallback: (symbol) => !prices.has(symbol) && STABLECOINS.includes(symbol),
    ok,
    failed,
  };
}
