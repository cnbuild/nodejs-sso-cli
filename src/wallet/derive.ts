import { SLIP10Node } from "@metamask/key-tree";
import { sha256 } from "@noble/hashes/sha2.js";
import { createBase58check, base58 } from "@scure/base";
import { HDKey } from "@scure/bip32";
import { mnemonicToSeedSync } from "@scure/bip39";
import { p2wpkh } from "@scure/btc-signer";
import { bytesToHex, hexToBytes, type Hex } from "viem";
import { privateKeyToAddress } from "viem/accounts";
import type { Network } from "../config/networks.js";

/** One account of one network. `id` is MetaMask's "Account N" (index N - 1). */
export interface DerivedAccount {
  id: number;
  index: number;
  address: string;
  path: string;
}

export type BitcoinChain = 0 | 1; // 0 = receive, 1 = change

export interface BitcoinAccount extends DerivedAccount {
  /** BIP84 account path m/84'/0'/i'. Addresses are below it at /chain/index. */
  accountPath: string;
  addressAt(chain: BitcoinChain, index: number): string;
  publicKeyAt(chain: BitcoinChain, index: number): Uint8Array;
  privateKeyAt(chain: BitcoinChain, index: number): Uint8Array;
}

const base58check = createBase58check(sha256);

/** TRON addresses are the Ethereum address bytes behind a 0x41 prefix, in Base58Check. */
export function tronAddressFromEvm(evmAddress: string): string {
  const body = hexToBytes(evmAddress as Hex);
  const bytes = new Uint8Array(21);
  bytes[0] = 0x41;
  bytes.set(body, 1);
  return base58check.encode(bytes);
}

/** 21-byte hex (41…) of a TRON Base58 address, or undefined when the checksum or prefix is wrong. */
export function tronAddressToHex(address: string): string | undefined {
  try {
    const bytes = base58check.decode(address);
    if (bytes.length !== 21 || bytes[0] !== 0x41) return undefined;
    return bytesToHex(bytes).slice(2);
  } catch {
    return undefined;
  }
}

function requireKey(key: Uint8Array | null | undefined, path: string): Uint8Array {
  if (!key) throw new Error(`No key at ${path}`);
  return key;
}

/**
 * Derives every account from the recovery phrase with the same paths MetaMask uses:
 * - Ethereum and every EVM network: BIP44 m/44'/60'/0'/0/i (one address for all EVM networks)
 * - TRON: m/44'/195'/0'/0/i
 * - Solana: SLIP-10 ed25519 m/44'/501'/i'/0'
 * - Bitcoin: BIP84 native SegWit account m/84'/0'/i', receive address /0/0
 * Private keys are derived only when signing.
 */
export class KeyRing {
  private readonly root: HDKey;
  private solanaParent?: Promise<SLIP10Node>;
  private readonly cache = new Map<string, DerivedAccount>();

  private constructor(private seed: Uint8Array) {
    this.root = HDKey.fromMasterSeed(seed);
  }

  static fromMnemonic(phrase: string): KeyRing {
    return new KeyRing(mnemonicToSeedSync(phrase, ""));
  }

  async accounts(network: Network, count: number, start = 0): Promise<DerivedAccount[]> {
    const indexes = Array.from({ length: count }, (_, offset) => start + offset);
    return Promise.all(indexes.map((index) => this.account(network, index)));
  }

  async account(network: Network, index: number): Promise<DerivedAccount> {
    const key = `${network.family}:${index}`;
    const hit = this.cache.get(key);
    if (hit) return hit;
    let account: DerivedAccount;
    switch (network.family) {
      case "evm":
        account = { id: index + 1, index, path: network.derivationPath(index), address: privateKeyToAddress(this.evmPrivateKey(index)) };
        break;
      case "tron":
        account = { id: index + 1, index, path: network.derivationPath(index), address: tronAddressFromEvm(privateKeyToAddress(this.tronPrivateKeyHex(index))) };
        break;
      case "solana":
        account = { id: index + 1, index, path: network.derivationPath(index), address: base58.encode(await this.solanaPublicKey(index)) };
        break;
      case "bitcoin":
        account = this.bitcoin(index);
        break;
    }
    this.cache.set(key, account);
    return account;
  }

  evmPrivateKey(index: number): Hex {
    const path = `m/44'/60'/0'/0/${index}`;
    return bytesToHex(requireKey(this.root.derive(path).privateKey, path));
  }

  /** Hex with 0x, as viem wants it. TronWeb takes it without the prefix. */
  tronPrivateKeyHex(index: number): Hex {
    const path = `m/44'/195'/0'/0/${index}`;
    return bytesToHex(requireKey(this.root.derive(path).privateKey, path));
  }

  /** The 32-byte ed25519 private key (seed) of Solana account `index`. */
  async solanaPrivateKey(index: number): Promise<Uint8Array> {
    const node = await (await this.solanaRoot()).derive([`slip10:${index}'`, "slip10:0'"]);
    return requireKey(node.privateKeyBytes, `m/44'/501'/${index}'/0'`);
  }

  async solanaPublicKey(index: number): Promise<Uint8Array> {
    const node = await (await this.solanaRoot()).derive([`slip10:${index}'`, "slip10:0'"]);
    const publicKey = node.publicKeyBytes;
    // key-tree prefixes ed25519 public keys with a zero byte.
    return publicKey.length === 33 && publicKey[0] === 0 ? publicKey.slice(1) : publicKey;
  }

  bitcoin(index: number): BitcoinAccount {
    const accountPath = `m/84'/0'/${index}'`;
    const accountKey = this.root.derive(accountPath);
    const chains = [accountKey.deriveChild(0), accountKey.deriveChild(1)] as const;
    const node = (chain: BitcoinChain, child: number) => chains[chain].deriveChild(child);
    const publicKeyAt = (chain: BitcoinChain, child: number) => requireKey(node(chain, child).publicKey, `${accountPath}/${chain}/${child}`);
    const addressAt = (chain: BitcoinChain, child: number) => {
      const address = p2wpkh(publicKeyAt(chain, child)).address;
      if (!address) throw new Error("Couldn't encode a Bitcoin address");
      return address;
    };
    return {
      id: index + 1,
      index,
      accountPath,
      path: `${accountPath}/0/0`,
      address: addressAt(0, 0),
      addressAt,
      publicKeyAt,
      privateKeyAt: (chain, child) => requireKey(node(chain, child).privateKey, `${accountPath}/${chain}/${child}`),
    };
  }

  private solanaRoot(): Promise<SLIP10Node> {
    this.solanaParent ??= SLIP10Node.fromSeed({
      derivationPath: [Uint8Array.from(this.seed), "slip10:44'", "slip10:501'"],
      curve: "ed25519",
    }).then((node) => {
      this.seed = new Uint8Array(0); // Not needed any more: every other key comes from `root`.
      return node;
    });
    return this.solanaParent;
  }
}

/** Standard BIP39 test phrase and the addresses every compliant wallet derives from it. */
const TEST_PHRASE = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const TEST_VECTORS = {
  evm: "0x9858EfFD232B4033E47d90003D41EC34EcaEda94",
  tron: "TUEZSdKsoDHQMeZwihtdoBiN46zxhGWYdH",
  solana0: "HAgk14JpMQLgt6rVgv7cBQFJWFto5Dqxi472uT3DKpqk",
  solana1: "Hh8QwFUA6MtVu1qAoq12ucvFHNwCcVTV7hpWjeY1Hztb",
  bitcoinReceive0: "bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu",
  bitcoinReceive1: "bc1qnjg0jd8228aq7egyzacy8cys3knf9xvrerkf9g",
  bitcoinChange0: "bc1q8c6fshw2dlwun7ekn9qwf37cu2rn755upcp6el",
};

/** Derives the test phrase and compares with published vectors (BIP84 spec, MetaMask/Phantom). Returns mismatches. */
export async function derivationSelfTest(): Promise<string[]> {
  const ring = KeyRing.fromMnemonic(TEST_PHRASE);
  const btc = ring.bitcoin(0);
  const evm = privateKeyToAddress(ring.evmPrivateKey(0));
  const checks: Array<[string, string, string]> = [
    ["EVM m/44'/60'/0'/0/0", evm, TEST_VECTORS.evm],
    ["TRON m/44'/195'/0'/0/0", tronAddressFromEvm(privateKeyToAddress(ring.tronPrivateKeyHex(0))), TEST_VECTORS.tron],
    ["Solana m/44'/501'/0'/0'", base58.encode(await ring.solanaPublicKey(0)), TEST_VECTORS.solana0],
    ["Solana m/44'/501'/1'/0'", base58.encode(await ring.solanaPublicKey(1)), TEST_VECTORS.solana1],
    ["Bitcoin m/84'/0'/0'/0/0", btc.addressAt(0, 0), TEST_VECTORS.bitcoinReceive0],
    ["Bitcoin m/84'/0'/0'/0/1", btc.addressAt(0, 1), TEST_VECTORS.bitcoinReceive1],
    ["Bitcoin m/84'/0'/0'/1/0", btc.addressAt(1, 0), TEST_VECTORS.bitcoinChange0],
  ];
  return checks.filter(([, actual, expected]) => actual !== expected).map(([name]) => name);
}
