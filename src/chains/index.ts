import type { Settings } from "../config/env.js";
import type { Network } from "../config/networks.js";
import { BitcoinAdapter } from "./bitcoin.js";
import { EvmAdapter } from "./evm.js";
import { SolanaAdapter } from "./solana.js";
import { TronAdapter } from "./tron.js";
import type { ChainAdapter } from "./types.js";

export function createAdapter(network: Network, settings: Settings): ChainAdapter {
  switch (network.family) {
    case "evm":
      return new EvmAdapter(network, settings);
    case "tron":
      return new TronAdapter(network, settings);
    case "solana":
      return new SolanaAdapter(network, settings);
    case "bitcoin":
      return new BitcoinAdapter(network, settings);
  }
}
