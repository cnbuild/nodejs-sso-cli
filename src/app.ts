import { createAdapter } from "./chains/index.js";
import type { ChainAdapter } from "./chains/types.js";
import { loadSettings, type Settings } from "./config/env.js";
import { findNetwork, NETWORKS, type Network, type NetworkId } from "./config/networks.js";
import { AppError } from "./core/errors.js";
import { getPrices, type PriceBook } from "./core/prices.js";
import { normalizeMnemonic } from "./wallet/mnemonic.js";
import { KeyRing } from "./wallet/derive.js";

/** What every command needs: settings, one adapter per network (kept for the session), and the key ring. */
export class App {
  readonly settings: Settings;
  private readonly adapters = new Map<NetworkId, ChainAdapter>();
  private ring?: KeyRing;

  constructor() {
    this.settings = loadSettings();
  }

  adapter(network: Network): ChainAdapter {
    let adapter = this.adapters.get(network.id);
    if (!adapter) {
      adapter = createAdapter(network, this.settings);
      this.adapters.set(network.id, adapter);
    }
    return adapter;
  }

  /** Validates the recovery phrase on first use. */
  keyring(): KeyRing {
    this.ring ??= KeyRing.fromMnemonic(normalizeMnemonic(this.settings.mnemonic));
    return this.ring;
  }

  /** USD prices: the median of several sources, cached for a minute. Never rejects. */
  prices(): Promise<PriceBook> {
    return getPrices();
  }
}

/** "all" (or nothing) for every network, otherwise a comma-separated list of names or aliases. */
export function resolveNetworks(input: string | undefined): Network[] {
  if (!input || input.trim().toLowerCase() === "all") return [...NETWORKS];
  const names = input.split(",").map((part) => part.trim()).filter(Boolean);
  const networks = names.map((name) => {
    const network = findNetwork(name);
    if (!network) throw new AppError(`Unknown network "${name}"`, `Use one of: ${NETWORKS.map((entry) => entry.id).join(", ")} (or btc, eth, trx, pol, sol, bnb, arb), or "all".`);
    return network;
  });
  return NETWORKS.filter((network) => networks.includes(network));
}

export function resolveCount(input: string | number | undefined, fallback: number): number {
  if (input === undefined) return fallback;
  const count = Number(input);
  if (!Number.isInteger(count) || count < 1 || count > 50) throw new AppError("The account count must be a whole number from 1 to 50");
  return count;
}
