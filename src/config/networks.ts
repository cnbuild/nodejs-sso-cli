import { arbitrum, base, bsc, mainnet, polygon, type Chain } from "viem/chains";
import type { PriceSymbol } from "../core/prices.js";

export type NetworkId = "bitcoin" | "ethereum" | "tron" | "polygon" | "solana" | "bsc" | "base" | "arbitrum";
export type ChainFamily = "bitcoin" | "evm" | "tron" | "solana";
export type BitcoinApiKind = "esplora" | "core" | "blockbook";

export interface AssetConfig {
  symbol: string;
  name: string;
  decimals: number;
  price: PriceSymbol;
  /** Token contract or mint. Absent for the network's native coin. */
  address?: string;
}

export interface EndpointSpec {
  url: string;
  operator: string;
  tracking?: "none" | "limited" | "yes";
  /** Bitcoin only: which API the URL speaks. */
  kind?: BitcoinApiKind;
}

interface NetworkBase {
  id: NetworkId;
  name: string;
  family: ChainFamily;
  aliases: readonly string[];
  native: AssetConfig;
  tokens: readonly AssetConfig[];
  /** Derivation path of Account N (index = N - 1), as MetaMask uses it. */
  derivationPath(index: number): string;
  explorerTx(hash: string): string;
  explorerAddress(address: string): string;
  endpoints: readonly EndpointSpec[];
  /** Blocks an endpoint may trail the best one. */
  maxLag: number;
  /** Blocks one endpoint may lead every other one before it's distrusted. */
  maxLead?: number;
  /** Seconds the newest block may be old (networks whose probe reports block times). */
  maxBlockAgeSec?: number;
  /** How long to wait for the first confirmation before reporting the transfer as pending. */
  confirmTimeoutSec: number;
}

export interface EvmFeePolicy {
  /** BNB Smart Chain prices gas with a plain gas price; the others use EIP-1559. */
  type: "eip1559" | "legacy";
  minPriorityFee: bigint;
  maxPriorityFee: bigint;
  /** A max fee per gas (or gas price) above this is treated as a broken quote and refused. */
  maxFeePerGasCap: bigint;
  /** Legacy networks: lowest gas price to use. */
  minGasPrice?: bigint;
}

export interface EvmNetwork extends NetworkBase {
  family: "evm";
  chainId: number;
  chain: Chain;
  fees: EvmFeePolicy;
  /** Gas of a plain native transfer to an account without code. Arbitrum has none: its gas includes L1 costs. */
  nativeTransferGas?: bigint;
  /** OP Stack chains charge an L1 data fee on top of gas (Base). */
  opStack?: boolean;
}

export interface TronNetwork extends NetworkBase {
  family: "tron";
  genesisBlockId: string;
}

export interface SolanaNetwork extends NetworkBase {
  family: "solana";
  genesisHash: string;
}

export interface BitcoinNetwork extends NetworkBase {
  family: "bitcoin";
  /** Block hashes every honest Bitcoin node agrees on. A server that disagrees is on another chain or fork. */
  checkpoints: ReadonlyArray<readonly [number, string]>;
  /** Consecutive unused addresses that end an address scan, as in MetaMask (BDK stop gap). */
  gapLimit: number;
}

export type Network = EvmNetwork | TronNetwork | SolanaNetwork | BitcoinNetwork;

const gwei = (value: number) => BigInt(Math.round(value * 1e9));

const evmPath = (index: number) => `m/44'/60'/0'/0/${index}`;

export const BITCOIN: BitcoinNetwork = {
  id: "bitcoin",
  name: "Bitcoin",
  family: "bitcoin",
  aliases: ["btc"],
  native: { symbol: "BTC", name: "Bitcoin", decimals: 8, price: "BTC" },
  tokens: [],
  derivationPath: (index) => `m/84'/0'/${index}'`,
  explorerTx: (hash) => `https://mempool.space/tx/${hash}`,
  explorerAddress: (address) => `https://mempool.space/address/${address}`,
  endpoints: [
    { url: "https://blockstream.info/api", operator: "Blockstream", kind: "esplora" },
    { url: "https://mempool.space/api", operator: "mempool.space", kind: "esplora" },
    { url: "https://mempool.bitaroo.net/api", operator: "Bitaroo", kind: "esplora" },
    { url: "https://btcscan.org/api", operator: "BTCScan", kind: "esplora" },
    { url: "https://mempool.emzy.de/api", operator: "Emzy", kind: "esplora" },
    { url: "https://bitcoin-rpc.publicnode.com", operator: "PublicNode", kind: "core", tracking: "none" },
  ],
  maxLag: 2,
  maxLead: 3,
  confirmTimeoutSec: 0,
  gapLimit: 5,
  checkpoints: [
    [0, "000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f"],
    [478_559, "00000000000000000019f112ec0a9982926f1258cdcc558dd7c3b7e5dc7fa148"],
    [900_000, "000000000000000000010538edbfd2d5b809a33dd83f284aeea41c6d0d96968a"],
    [980_000, "0000000000000000000102ac66fc08d668ae3b06923e150b0644afb05d4af923"],
  ],
};

export const ETHEREUM: EvmNetwork = {
  id: "ethereum",
  name: "Ethereum",
  family: "evm",
  aliases: ["eth", "mainnet"],
  chainId: 1,
  chain: mainnet,
  native: { symbol: "ETH", name: "Ether", decimals: 18, price: "ETH" },
  tokens: [
    { symbol: "USDT", name: "Tether USD", decimals: 6, price: "USDT", address: "0xdAC17F958D2ee523a2206206994597C13D831ec7" },
    { symbol: "USDC", name: "USD Coin", decimals: 6, price: "USDC", address: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" },
  ],
  derivationPath: evmPath,
  explorerTx: (hash) => `https://etherscan.io/tx/${hash}`,
  explorerAddress: (address) => `https://etherscan.io/address/${address}`,
  endpoints: [
    { url: "https://ethereum-rpc.publicnode.com", operator: "PublicNode", tracking: "none" },
    { url: "https://ethereum-public.nodies.app", operator: "Nodies", tracking: "limited" },
    { url: "https://eth.drpc.org", operator: "dRPC", tracking: "none" },
    { url: "https://eth.blockrazor.xyz", operator: "BlockRazor", tracking: "none" },
    { url: "https://rpc.mevblocker.io", operator: "MEV Blocker", tracking: "none" },
    { url: "https://eth.api.pocket.network", operator: "Pocket Network", tracking: "none" },
    { url: "https://mainnet.gateway.tenderly.co", operator: "Tenderly", tracking: "yes" },
    { url: "https://ethereum.public.blockpi.network/v1/rpc/public", operator: "BlockPI", tracking: "limited" },
  ],
  maxLag: 5,
  maxBlockAgeSec: 180,
  confirmTimeoutSec: 240,
  nativeTransferGas: 21_000n,
  fees: { type: "eip1559", minPriorityFee: gwei(0.05), maxPriorityFee: gwei(3), maxFeePerGasCap: gwei(300) },
};

export const TRON: TronNetwork = {
  id: "tron",
  name: "TRON",
  family: "tron",
  aliases: ["trx"],
  native: { symbol: "TRX", name: "TRON", decimals: 6, price: "TRX" },
  tokens: [{ symbol: "USDT", name: "Tether USD (TRC-20)", decimals: 6, price: "USDT", address: "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t" }],
  derivationPath: (index) => `m/44'/195'/0'/0/${index}`,
  explorerTx: (hash) => `https://tronscan.org/#/transaction/${hash}`,
  explorerAddress: (address) => `https://tronscan.org/#/address/${address}`,
  endpoints: [
    { url: "https://tron-rpc.publicnode.com", operator: "PublicNode", tracking: "none" },
    { url: "https://api.trongrid.io", operator: "TronGrid", tracking: "limited" },
    { url: "https://api.tronstack.io", operator: "TronStack" },
  ],
  maxLag: 20,
  maxBlockAgeSec: 120,
  confirmTimeoutSec: 90,
  genesisBlockId: "00000000000000001ebf88508a03865c71d452e25f4d51194196a1d22b6653dc",
};

export const POLYGON: EvmNetwork = {
  id: "polygon",
  name: "Polygon",
  family: "evm",
  aliases: ["pol", "matic", "polygon-pos"],
  chainId: 137,
  chain: polygon,
  native: { symbol: "POL", name: "Polygon Ecosystem Token", decimals: 18, price: "POL" },
  tokens: [
    { symbol: "USDT", name: "USDT0 (Tether)", decimals: 6, price: "USDT", address: "0xc2132D05D31c914a87C6611C10748AEb04B58e8F" },
    { symbol: "USDC", name: "USD Coin", decimals: 6, price: "USDC", address: "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359" },
  ],
  derivationPath: evmPath,
  explorerTx: (hash) => `https://polygonscan.com/tx/${hash}`,
  explorerAddress: (address) => `https://polygonscan.com/address/${address}`,
  endpoints: [
    { url: "https://polygon-bor-rpc.publicnode.com", operator: "PublicNode", tracking: "none" },
    { url: "https://polygon.drpc.org", operator: "dRPC", tracking: "none" },
    { url: "https://rpc-mainnet.matic.quiknode.pro", operator: "QuickNode", tracking: "limited" },
    { url: "https://poly.api.pocket.network", operator: "Pocket Network", tracking: "none" },
    { url: "https://137.rpc.thirdweb.com", operator: "thirdweb", tracking: "limited" },
    { url: "https://polygon.gateway.tenderly.co", operator: "Tenderly", tracking: "yes" },
    { url: "https://matic.rpc.sentio.xyz", operator: "Sentio" },
  ],
  maxLag: 30,
  maxBlockAgeSec: 120,
  confirmTimeoutSec: 120,
  nativeTransferGas: 21_000n,
  // Polygon PoS validators require a priority fee of at least 25 gwei.
  fees: { type: "eip1559", minPriorityFee: gwei(30), maxPriorityFee: gwei(1_000), maxFeePerGasCap: gwei(10_000) },
};

export const SOLANA: SolanaNetwork = {
  id: "solana",
  name: "Solana",
  family: "solana",
  aliases: ["sol"],
  native: { symbol: "SOL", name: "Solana", decimals: 9, price: "SOL" },
  tokens: [
    { symbol: "USDT", name: "Tether USD", decimals: 6, price: "USDT", address: "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB" },
    { symbol: "USDC", name: "USD Coin", decimals: 6, price: "USDC", address: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" },
  ],
  derivationPath: (index) => `m/44'/501'/${index}'/0'`,
  explorerTx: (hash) => `https://solscan.io/tx/${hash}`,
  explorerAddress: (address) => `https://solscan.io/account/${address}`,
  endpoints: [
    { url: "https://api.mainnet-beta.solana.com", operator: "Solana Foundation", tracking: "none" },
    { url: "https://solana-rpc.publicnode.com", operator: "PublicNode", tracking: "none" },
    { url: "https://solana.api.pocket.network", operator: "Pocket Network", tracking: "none" },
    { url: "https://api.mainnet.solana.com", operator: "Solana Foundation", tracking: "none" },
  ],
  maxLag: 150,
  confirmTimeoutSec: 90,
  genesisHash: "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d",
};

export const BSC: EvmNetwork = {
  id: "bsc",
  name: "BNB Smart Chain",
  family: "evm",
  aliases: ["bnb", "binance", "bnb-smart-chain", "bsc-mainnet"],
  chainId: 56,
  chain: bsc,
  native: { symbol: "BNB", name: "BNB", decimals: 18, price: "BNB" },
  tokens: [
    { symbol: "USDT", name: "Tether USD (BEP-20)", decimals: 18, price: "USDT", address: "0x55d398326f99059fF775485246999027B3197955" },
    { symbol: "USDC", name: "USD Coin (BEP-20)", decimals: 18, price: "USDC", address: "0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d" },
  ],
  derivationPath: evmPath,
  explorerTx: (hash) => `https://bscscan.com/tx/${hash}`,
  explorerAddress: (address) => `https://bscscan.com/address/${address}`,
  endpoints: [
    { url: "https://bsc-dataseed.bnbchain.org", operator: "BNB Chain", tracking: "none" },
    { url: "https://bsc-dataseed2.bnbchain.org", operator: "BNB Chain", tracking: "none" },
    { url: "https://bsc-rpc.publicnode.com", operator: "PublicNode", tracking: "none" },
    { url: "https://bsc.blockrazor.xyz", operator: "BlockRazor", tracking: "none" },
    { url: "https://rpc-bsc.48.club", operator: "48 Club", tracking: "none" },
    { url: "https://bsc.drpc.org", operator: "dRPC", tracking: "none" },
    { url: "https://bsc-dataseed1.defibit.io", operator: "Defibit", tracking: "none" },
    { url: "https://bsc-dataseed1.ninicoin.io", operator: "Ninicoin", tracking: "none" },
    { url: "https://bsc.api.pocket.network", operator: "Pocket Network", tracking: "none" },
  ],
  maxLag: 80,
  maxBlockAgeSec: 120,
  confirmTimeoutSec: 90,
  nativeTransferGas: 21_000n,
  fees: { type: "legacy", minPriorityFee: 0n, maxPriorityFee: 0n, minGasPrice: gwei(0.05), maxFeePerGasCap: gwei(20) },
};

export const BASE: EvmNetwork = {
  id: "base",
  name: "Base",
  family: "evm",
  aliases: ["base-mainnet"],
  chainId: 8453,
  chain: base,
  opStack: true,
  native: { symbol: "ETH", name: "Ether", decimals: 18, price: "ETH" },
  tokens: [
    { symbol: "USDT", name: "Tether USD (bridged)", decimals: 6, price: "USDT", address: "0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2" },
    { symbol: "USDC", name: "USD Coin", decimals: 6, price: "USDC", address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" },
  ],
  derivationPath: evmPath,
  explorerTx: (hash) => `https://basescan.org/tx/${hash}`,
  explorerAddress: (address) => `https://basescan.org/address/${address}`,
  endpoints: [
    { url: "https://mainnet.base.org", operator: "Base", tracking: "limited" },
    { url: "https://base-rpc.publicnode.com", operator: "PublicNode", tracking: "none" },
    { url: "https://base.drpc.org", operator: "dRPC", tracking: "none" },
    { url: "https://base-public.nodies.app", operator: "Nodies", tracking: "limited" },
    { url: "https://base.api.pocket.network", operator: "Pocket Network", tracking: "none" },
    { url: "https://8453.rpc.thirdweb.com", operator: "thirdweb", tracking: "limited" },
    { url: "https://base.gateway.tenderly.co", operator: "Tenderly", tracking: "yes" },
    { url: "https://base.public.blockpi.network/v1/rpc/public", operator: "BlockPI", tracking: "limited" },
  ],
  maxLag: 300,
  maxBlockAgeSec: 120,
  confirmTimeoutSec: 90,
  nativeTransferGas: 21_000n,
  fees: { type: "eip1559", minPriorityFee: gwei(0.001), maxPriorityFee: gwei(0.5), maxFeePerGasCap: gwei(20) },
};

export const ARBITRUM: EvmNetwork = {
  id: "arbitrum",
  name: "Arbitrum One",
  family: "evm",
  aliases: ["arb", "arbitrum-one", "arb1"],
  chainId: 42_161,
  chain: arbitrum,
  native: { symbol: "ETH", name: "Ether", decimals: 18, price: "ETH" },
  tokens: [
    { symbol: "USDT", name: "USD₮0 (Tether)", decimals: 6, price: "USDT", address: "0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9" },
    { symbol: "USDC", name: "USD Coin", decimals: 6, price: "USDC", address: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831" },
  ],
  derivationPath: evmPath,
  explorerTx: (hash) => `https://arbiscan.io/tx/${hash}`,
  explorerAddress: (address) => `https://arbiscan.io/address/${address}`,
  endpoints: [
    { url: "https://arb1.arbitrum.io/rpc", operator: "Offchain Labs", tracking: "none" },
    { url: "https://arbitrum-one-rpc.publicnode.com", operator: "PublicNode", tracking: "none" },
    { url: "https://arbitrum.drpc.org", operator: "dRPC", tracking: "none" },
    { url: "https://arbitrum-one-public.nodies.app", operator: "Nodies", tracking: "limited" },
    { url: "https://arb-one.api.pocket.network", operator: "Pocket Network", tracking: "none" },
    { url: "https://42161.rpc.thirdweb.com", operator: "thirdweb", tracking: "limited" },
    { url: "https://arbitrum.gateway.tenderly.co", operator: "Tenderly", tracking: "yes" },
  ],
  maxLag: 600,
  maxBlockAgeSec: 180,
  confirmTimeoutSec: 90,
  // Arbitrum gas includes the L1 data cost, so even a plain transfer needs an estimate.
  fees: { type: "eip1559", minPriorityFee: 0n, maxPriorityFee: 0n, maxFeePerGasCap: gwei(20) },
};

/** In the order the user listed them. */
export const NETWORKS: readonly Network[] = [BITCOIN, ETHEREUM, TRON, POLYGON, SOLANA, BSC, BASE, ARBITRUM];

export const NETWORK_IDS = NETWORKS.map((network) => network.id);

export function findNetwork(input: string): Network | undefined {
  const key = input.trim().toLowerCase();
  return NETWORKS.find((network) => network.id === key || network.aliases.includes(key) || network.name.toLowerCase() === key);
}

export function assetsOf(network: Network): AssetConfig[] {
  return [network.native, ...network.tokens];
}

export function findAsset(network: Network, input: string): AssetConfig | undefined {
  const key = input.trim().toUpperCase();
  return assetsOf(network).find((asset) => asset.symbol.toUpperCase() === key || asset.address?.toUpperCase() === key);
}
