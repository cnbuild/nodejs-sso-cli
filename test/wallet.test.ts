import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { hmac } from "@noble/hashes/hmac.js";
import { sha512 } from "@noble/hashes/sha2.js";
import { mnemonicToSeedSync } from "@scure/bip39";
import { p2wpkh } from "@scure/btc-signer";
import { pubECDSA } from "@scure/btc-signer/utils.js";
import { createKeyPairFromPrivateKeyBytes, getAddressFromPublicKey } from "@solana/kit";
import { TronWeb } from "tronweb";
import { mnemonicToAccount } from "viem/accounts";
import { NETWORKS, type Network, type NetworkId } from "../src/config/networks.js";
import { KeyRing, derivationSelfTest, tronAddressFromEvm, tronAddressToHex } from "../src/wallet/derive.js";
import { normalizeMnemonic, wordCount } from "../src/wallet/mnemonic.js";

const PHRASE = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const network = (id: NetworkId): Network => NETWORKS.find((entry) => entry.id === id)!;

/** SLIP-10 ed25519 written out from the spec, to check @metamask/key-tree against. */
function slip10Ed25519(seed: Uint8Array, path: number[]): Uint8Array {
  let digest = hmac(sha512, new TextEncoder().encode("ed25519 seed"), seed);
  for (const index of path) {
    const data = new Uint8Array(37);
    data.set(digest.slice(0, 32), 1);
    new DataView(data.buffer).setUint32(33, (index | 0x80000000) >>> 0);
    digest = hmac(sha512, digest.slice(32), data);
  }
  return digest.slice(0, 32);
}

describe("account derivation (MetaMask paths)", () => {
  const ring = KeyRing.fromMnemonic(PHRASE);

  it("passes the built-in self-test against published vectors", async () => {
    assert.deepEqual(await derivationSelfTest(), []);
  });

  it("gives every network the documented test-vector address for Account 1", async () => {
    const expected: Record<NetworkId, string> = {
      bitcoin: "bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu",
      ethereum: "0x9858EfFD232B4033E47d90003D41EC34EcaEda94",
      tron: "TUEZSdKsoDHQMeZwihtdoBiN46zxhGWYdH",
      polygon: "0x9858EfFD232B4033E47d90003D41EC34EcaEda94",
      solana: "HAgk14JpMQLgt6rVgv7cBQFJWFto5Dqxi472uT3DKpqk",
      bsc: "0x9858EfFD232B4033E47d90003D41EC34EcaEda94",
      base: "0x9858EfFD232B4033E47d90003D41EC34EcaEda94",
      arbitrum: "0x9858EfFD232B4033E47d90003D41EC34EcaEda94",
    };
    for (const entry of NETWORKS) {
      const account = await ring.account(entry, 0);
      assert.equal(account.address, expected[entry.id], entry.name);
      assert.equal(account.id, 1);
    }
  });

  it("numbers accounts like MetaMask (ID = index + 1) with the standard paths", async () => {
    const accounts = await ring.accounts(network("ethereum"), 3);
    assert.deepEqual(accounts.map((account) => account.id), [1, 2, 3]);
    assert.equal(accounts[2]!.path, "m/44'/60'/0'/0/2");
    assert.equal((await ring.account(network("tron"), 2)).path, "m/44'/195'/0'/0/2");
    assert.equal((await ring.account(network("solana"), 2)).path, "m/44'/501'/2'/0'");
    assert.equal((await ring.account(network("bitcoin"), 2)).path, "m/84'/0'/2'/0/0");
  });

  it("matches viem's independent BIP-44 derivation for EVM accounts 1-5", async () => {
    for (let index = 0; index < 5; index++) {
      const reference = mnemonicToAccount(PHRASE, { addressIndex: index }).address;
      assert.equal((await ring.account(network("ethereum"), index)).address, reference);
      assert.equal((await ring.account(network("base"), index)).address, reference, "same address on every EVM network");
    }
  });

  it("matches TronWeb's own derivation for TRON accounts 1-5, and its signing key gives that address", async () => {
    for (let index = 0; index < 5; index++) {
      const reference = TronWeb.fromMnemonic(PHRASE, `m/44'/195'/0'/0/${index}`);
      if (reference instanceof Error) throw reference;
      const account = await ring.account(network("tron"), index);
      assert.equal(account.address, reference.address);
      assert.equal(TronWeb.address.fromPrivateKey(ring.tronPrivateKeyHex(index).slice(2)), account.address);
    }
  });

  it("matches a from-the-spec SLIP-10 derivation for Solana accounts 1-5, and the signing key gives that address", async () => {
    const seed = mnemonicToSeedSync(PHRASE);
    for (let index = 0; index < 5; index++) {
      const key = slip10Ed25519(seed, [44, 501, index, 0]);
      const pair = await createKeyPairFromPrivateKeyBytes(key);
      const expected = await getAddressFromPublicKey(pair.publicKey);
      assert.equal((await ring.account(network("solana"), index)).address, expected);
      assert.deepEqual(await ring.solanaPrivateKey(index), key);
    }
  });

  it("derives Bitcoin keys that match their addresses on both the receive and change chains", () => {
    const account = ring.bitcoin(1);
    for (const chain of [0, 1] as const) {
      for (const child of [0, 1, 7]) {
        const publicKey = pubECDSA(account.privateKeyAt(chain, child), true);
        assert.equal(p2wpkh(publicKey).address, account.addressAt(chain, child));
        assert.match(account.addressAt(chain, child), /^bc1q[02-9ac-hj-np-z]{38}$/);
      }
    }
  });

  it("converts between the hex and Base58 forms of TRON addresses like TronWeb does", () => {
    const tron = "TUEZSdKsoDHQMeZwihtdoBiN46zxhGWYdH";
    const hex = tronAddressToHex(tron)!;
    assert.match(hex, /^41[0-9a-f]{40}$/);
    assert.equal(hex, TronWeb.address.toHex(tron).toLowerCase());
    assert.equal(tronAddressFromEvm(`0x${hex.slice(2)}`), tron);
    assert.equal(tronAddressToHex("TUEZSdKsoDHQMeZwihtdoBiN46zxhGWYdJ"), undefined, "bad checksum");
    assert.equal(tronAddressToHex("1BoatSLRHtKNngkdXEeobR76b53LETtpyT"), undefined, "Bitcoin address");
  });
});

describe("recovery phrase checks", () => {
  it("accepts a valid phrase and normalizes spacing and case", () => {
    const phrase = normalizeMnemonic(`  ${PHRASE.toUpperCase().replaceAll(" ", "   ")}\n`);
    assert.equal(phrase, PHRASE);
    assert.equal(wordCount(phrase), 12);
  });

  it("explains a missing phrase", () => {
    assert.throws(() => normalizeMnemonic(undefined), /MNEMONIC isn't set/);
    assert.throws(() => normalizeMnemonic("   "), /MNEMONIC isn't set/);
  });

  it("recognizes the .env.example placeholder", () => {
    assert.throws(() => normalizeMnemonic("word1 word2 word3 word4 word5 word6 word7 word8 word9 word10 word11 word12"), /placeholder/);
  });

  it("rejects the wrong number of words", () => {
    assert.throws(() => normalizeMnemonic(PHRASE.split(" ").slice(0, 11).join(" ")), /has 11 words/);
  });

  it("names misspelled words by position only, never the word", () => {
    const words = PHRASE.split(" ");
    words[2] = "abandn";
    assert.throws(
      () => normalizeMnemonic(words.join(" ")),
      (error: Error) => /#3 of MNEMONIC/.test(error.message) && !error.message.includes("abandn"),
    );
  });

  it("detects a checksum failure (wrong word or order)", () => {
    assert.throws(() => normalizeMnemonic(Array(12).fill("abandon").join(" ")), /checksum/);
  });
});
