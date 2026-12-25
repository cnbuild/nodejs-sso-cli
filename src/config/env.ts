import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { AppError } from "../core/errors.js";
import type { BitcoinApiKind, NetworkId } from "./networks.js";

export interface CustomEndpoint {
  url: string;
  /** Printable name without the URL's path or query, which may hold an API key. */
  label: string;
  operator: string;
  kind?: BitcoinApiKind;
  headers?: Record<string, string>;
}

export interface Settings {
  envFile?: string;
  /** Raw phrase as written in .env. Validated and normalized by wallet/mnemonic.ts. */
  mnemonic?: string;
  accountCount: number;
  reserveUsd: number;
  preferCustomRpc: boolean;
  custom: Record<NetworkId, CustomEndpoint[]>;
  trongridApiKey?: string;
}

export const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

const RPC_VARIABLES: Record<NetworkId, string> = {
  bitcoin: "BITCOIN_RPC_URLS",
  ethereum: "ETHEREUM_RPC_URLS",
  tron: "TRON_RPC_URLS",
  polygon: "POLYGON_RPC_URLS",
  solana: "SOLANA_RPC_URLS",
  bsc: "BSC_RPC_URLS",
  base: "BASE_RPC_URLS",
  arbitrum: "ARBITRUM_RPC_URLS",
};

const ALCHEMY_HOSTS: Record<NetworkId, string> = {
  bitcoin: "bitcoin-mainnet",
  ethereum: "eth-mainnet",
  tron: "tron-mainnet",
  polygon: "polygon-mainnet",
  solana: "solana-mainnet",
  bsc: "bnb-mainnet",
  base: "base-mainnet",
  arbitrum: "arb-mainnet",
};

function operatorOf(host: string): string {
  if (host.endsWith("alchemy.com")) return "Alchemy";
  if (host.endsWith("infura.io")) return "Infura";
  if (host.endsWith("quiknode.pro") || host.endsWith("quicknode.com")) return "QuickNode";
  if (host.endsWith("drpc.org")) return "dRPC";
  if (host.endsWith("ankr.com")) return "Ankr";
  if (host.endsWith("helius-rpc.com")) return "Helius";
  if (host.endsWith("trongrid.io")) return "TronGrid";
  if (host.endsWith("publicnode.com")) return "PublicNode";
  return host;
}

function parseUrl(raw: string, variable: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new AppError(`${variable} contains something that isn't a URL`, "Separate several URLs with commas.");
  }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
    throw new AppError(`${variable}: only https:// URLs are accepted (plain http only for localhost)`, "Plain http would expose your requests and API key.");
  }
  if (url.username || url.password) throw new AppError(`${variable}: put API keys in the URL path or query, not as user:password`);
  return url;
}

function customFor(network: NetworkId, raw: string | undefined, alchemyKey: string | undefined): CustomEndpoint[] {
  const variable = RPC_VARIABLES[network];
  const list: CustomEndpoint[] = [];
  const add = (endpoint: CustomEndpoint) => {
    if (!list.some((existing) => existing.url === endpoint.url && existing.kind === endpoint.kind)) list.push(endpoint);
  };
  const entries = (raw ?? "")
    .split(/[\s,]+/)
    .map((entry) => entry.trim())
    .filter(Boolean);
  for (const entry of entries) {
    let kind: BitcoinApiKind | undefined;
    let rawUrl = entry;
    const prefixed = /^(esplora|core|blockbook):(https?:\/\/.+)$/i.exec(entry);
    if (prefixed) {
      if (network !== "bitcoin") throw new AppError(`${variable}: the "${prefixed[1]}:" prefix is only for Bitcoin URLs`);
      kind = prefixed[1]!.toLowerCase() as BitcoinApiKind;
      rawUrl = prefixed[2]!;
    }
    const url = parseUrl(rawUrl, variable);
    const href = url.href.replace(/\/+$/, "");
    const host = url.host;
    if (network === "bitcoin" && !kind) {
      if (host.endsWith("alchemy.com")) {
        // Alchemy serves Bitcoin Core JSON-RPC at the URL and a Blockbook REST API under /api/v2.
        add({ url: href, label: `${host} (custom, Core RPC)`, operator: "Alchemy", kind: "core" });
        add({ url: `${href}/api/v2`, label: `${host} (custom, Blockbook)`, operator: "Alchemy", kind: "blockbook" });
        continue;
      }
      kind = /\/api$/.test(url.pathname.replace(/\/+$/, "")) ? "esplora" : "core";
    }
    const suffix = kind ? `, ${kind === "core" ? "Core RPC" : kind === "esplora" ? "Esplora" : "Blockbook"}` : "";
    add({ url: href, label: `${host} (custom${suffix})`, operator: operatorOf(host), kind });
  }
  if (alchemyKey) {
    const href = `https://${ALCHEMY_HOSTS[network]}.g.alchemy.com/v2/${encodeURIComponent(alchemyKey)}`;
    const host = `${ALCHEMY_HOSTS[network]}.g.alchemy.com`;
    if (network === "bitcoin") {
      add({ url: href, label: `${host} (Alchemy, Core RPC)`, operator: "Alchemy", kind: "core" });
      add({ url: `${href}/api/v2`, label: `${host} (Alchemy, Blockbook)`, operator: "Alchemy", kind: "blockbook" });
    } else {
      add({ url: href, label: `${host} (Alchemy)`, operator: "Alchemy" });
    }
  }
  return list;
}

function readNumber(value: string | undefined, name: string, fallback: number, min: number, max: number, integer: boolean): number {
  if (value === undefined || value.trim() === "") return fallback;
  const number = Number(value.trim());
  if (!Number.isFinite(number) || number < min || number > max || (integer && !Number.isInteger(number))) {
    throw new AppError(`${name} must be ${integer ? "a whole number" : "a number"} from ${min} to ${max} (it is "${value.trim()}")`);
  }
  return number;
}

function readBoolean(value: string | undefined, name: string, fallback: boolean): boolean {
  if (value === undefined || value.trim() === "") return fallback;
  const normalized = value.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  throw new AppError(`${name} must be true or false (it is "${value.trim()}")`);
}

let loaded: Settings | undefined;

/**
 * Reads .env from the project folder. The file is parsed without copying it into process.env, so the recovery phrase
 * doesn't end up in the environment of anything this process might start. Variables already set in the environment
 * take precedence, except MNEMONIC, which is read from .env first.
 */
export function loadSettings(): Settings {
  if (loaded) return loaded;
  const envFile = resolve(PROJECT_ROOT, ".env");
  let fileVars: Record<string, string> = {};
  if (existsSync(envFile)) {
    try {
      fileVars = parseEnv(readFileSync(envFile, "utf8")) as Record<string, string>;
    } catch {
      throw new AppError(".env couldn't be parsed", 'Check its syntax against .env.example: one NAME=value per line, the phrase in double quotes.');
    }
  }
  const get = (name: string): string | undefined => process.env[name] ?? fileVars[name];
  const alchemyKey = get("ALCHEMY_API_KEY")?.trim() || undefined;
  if (alchemyKey && !/^[A-Za-z0-9_-]{8,128}$/.test(alchemyKey)) {
    throw new AppError("ALCHEMY_API_KEY doesn't look like an Alchemy API key", "Paste only the key, not the whole URL.");
  }
  const custom = {} as Record<NetworkId, CustomEndpoint[]>;
  for (const network of Object.keys(RPC_VARIABLES) as NetworkId[]) custom[network] = customFor(network, get(RPC_VARIABLES[network]), alchemyKey);

  const trongridApiKey = get("TRONGRID_API_KEY")?.trim() || undefined;
  if (trongridApiKey) {
    for (const endpoint of custom.tron) {
      if (new URL(endpoint.url).hostname === "api.trongrid.io") endpoint.headers = { "TRON-PRO-API-KEY": trongridApiKey };
    }
  }

  loaded = {
    envFile: existsSync(envFile) ? envFile : undefined,
    mnemonic: fileVars.MNEMONIC ?? process.env.MNEMONIC,
    accountCount: readNumber(get("ACCOUNT_COUNT"), "ACCOUNT_COUNT", 5, 1, 50, true),
    reserveUsd: readNumber(get("MAX_NATIVE_RESERVE_USD"), "MAX_NATIVE_RESERVE_USD", 0.5, 0, 1_000, false),
    preferCustomRpc: readBoolean(get("PREFER_CUSTOM_RPC"), "PREFER_CUSTOM_RPC", true),
    custom,
    trongridApiKey,
  };
  return loaded;
}
