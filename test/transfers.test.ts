// End-to-end transfer tests against local mock chains: plan → sign → broadcast → follow, then the mock checks the
// signed bytes (signer, recipient, amount, chain) the way a real node would. No real network is contacted.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { sha256 } from "@noble/hashes/sha2.js";
import { hex } from "@scure/base";
import { Address, NETWORK, OutScript, p2wpkh, Transaction } from "@scure/btc-signer";
import { AccountState, findAssociatedTokenPda, getTokenEncoder, TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import {
  address,
  getBase58Decoder,
  getCompiledTransactionMessageDecoder,
  getPublicKeyFromAddress,
  getTransactionDecoder,
  none,
  verifySignature,
} from "@solana/kit";
import {
  bytesToHex,
  decodeFunctionData,
  encodeAbiParameters,
  encodeErrorResult,
  encodeFunctionResult,
  erc20Abi,
  getAddress,
  hexToBytes,
  keccak256,
  parseEther,
  parseGwei,
  parseTransaction,
  recoverAddress,
  recoverTransactionAddress,
  toHex,
  type Hex,
} from "viem";
import { BitcoinAdapter } from "../src/chains/bitcoin.js";
import { EvmAdapter } from "../src/chains/evm.js";
import { SolanaAdapter } from "../src/chains/solana.js";
import { TronAdapter } from "../src/chains/tron.js";
import type { PlanContext } from "../src/chains/types.js";
import { NETWORKS, type BitcoinNetwork, type EvmNetwork, type Network, type NetworkId, type SolanaNetwork, type TronNetwork } from "../src/config/networks.js";
import type { App } from "../src/app.js";
import { runTransfer } from "../src/commands/transfer.js";
import { shutdown } from "../src/core/http.js";
import { output } from "../src/core/ui.js";
import { KeyRing, tronAddressFromEvm, tronAddressToHex } from "../src/wallet/derive.js";
import { fixedPrices, jsonRpc, mockSettings, Reply, RpcFailure, startServer, type MockRequest, type MockServer } from "./support/mock.js";

const keyring = KeyRing.fromMnemonic("abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about");
const offline = <T extends Network>(id: NetworkId): T => ({ ...NETWORKS.find((network) => network.id === id)!, endpoints: [] }) as unknown as T;
const context = (prices: Record<string, number>): PlanContext => ({ prices: fixedPrices(prices), reserveUsd: 0.5, keyring });
const progress = () => undefined;
const lower = (value: string) => value.toLowerCase();

/** Runs a command and returns what it printed, without colors. */
async function capture(run: () => Promise<void>): Promise<string> {
  const original = output.write;
  let text = "";
  output.write = (chunk: string) => {
    text += chunk;
  };
  try {
    await run();
  } finally {
    output.write = original;
  }
  return text.replace(/\u001b\[[0-9;]*m/g, "");
}

async function withServer<T>(handler: (request: MockRequest) => unknown, run: (server: MockServer) => Promise<T>): Promise<T> {
  const server = await startServer(handler);
  try {
    return await run(server);
  } finally {
    await server.close();
  }
}

// ─── EVM ─────────────────────────────────────────────────────────────────────────────────────────

const MULTICALL3 = "0xca11bde05977b3631167028862be2a173976ca11";
const GAS_PRICE_ORACLE = "0x420000000000000000000000000000000000000f";
const multicallAbi = [
  {
    type: "function",
    name: "aggregate3",
    stateMutability: "payable",
    inputs: [{ name: "calls", type: "tuple[]", components: [{ name: "target", type: "address" }, { name: "allowFailure", type: "bool" }, { name: "callData", type: "bytes" }] }],
    outputs: [{ name: "returnData", type: "tuple[]", components: [{ name: "success", type: "bool" }, { name: "returnData", type: "bytes" }] }],
  },
  { type: "function", name: "getEthBalance", stateMutability: "view", inputs: [{ name: "addr", type: "address" }], outputs: [{ name: "balance", type: "uint256" }] },
] as const;
const oracleAbi = [
  { type: "function", name: "getL1Fee", stateMutability: "view", inputs: [{ name: "_data", type: "bytes" }], outputs: [{ name: "", type: "uint256" }] },
  { type: "function", name: "getOperatorFee", stateMutability: "view", inputs: [{ name: "_gasUsed", type: "uint256" }], outputs: [{ name: "", type: "uint256" }] },
] as const;
const errorAbi = [{ type: "error", name: "Error", inputs: [{ name: "message", type: "string" }] }] as const;
const uint = (value: bigint) => encodeAbiParameters([{ type: "uint256" }], [value]);

class EvmChain {
  readonly native = new Map<string, bigint>();
  readonly tokens = new Map<string, Map<string, bigint>>();
  readonly blacklisted = new Set<string>();
  readonly sent: Array<{ hash: Hex; from: string; tx: ReturnType<typeof parseTransaction> }> = [];
  private readonly seen = new Set<string>();
  l1Fee = 0n;

  constructor(
    readonly chainId: number,
    readonly fees: { baseFee: bigint; tip: bigint; gasPrice: bigint },
  ) {}

  setToken(token: string, holder: string, amount: bigint) {
    const balances = this.tokens.get(lower(token)) ?? new Map<string, bigint>();
    balances.set(lower(holder), amount);
    this.tokens.set(lower(token), balances);
  }

  private read(target: string, data: Hex, from?: string): Hex {
    if (lower(target) === MULTICALL3) {
      const call = decodeFunctionData({ abi: multicallAbi, data });
      if (call.functionName !== "getEthBalance") throw new Error("nested aggregate3");
      return uint(this.native.get(lower(call.args[0])) ?? 0n);
    }
    const balance = (holder: string) => this.tokens.get(lower(target))?.get(lower(holder)) ?? 0n;
    const call = decodeFunctionData({ abi: erc20Abi, data });
    if (call.functionName === "balanceOf") return uint(balance(call.args[0]));
    if (call.functionName === "transfer") {
      const [to, amount] = call.args;
      if (this.blacklisted.has(lower(to))) {
        throw new RpcFailure(3, "execution reverted: Blacklistable: account is blacklisted", encodeErrorResult({ abi: errorAbi, errorName: "Error", args: ["Blacklistable: account is blacklisted"] }));
      }
      if (balance(from!) < amount) throw new RpcFailure(3, "execution reverted: transfer amount exceeds balance");
      return encodeAbiParameters([{ type: "bool" }], [true]);
    }
    throw new Error(`unexpected call ${call.functionName}`);
  }

  handler() {
    const latest = 20_000_000;
    return jsonRpc({
      eth_chainId: () => toHex(this.chainId),
      eth_getBlockByNumber: () => ({ number: toHex(latest), timestamp: toHex(Math.floor(Date.now() / 1000)) }),
      eth_getBalance: ([owner]) => toHex(this.native.get(lower(owner)) ?? 0n),
      eth_getCode: () => "0x",
      eth_getTransactionCount: ([owner]) => toHex(this.sent.filter((entry) => entry.from === lower(owner)).length),
      eth_gasPrice: () => toHex(this.fees.gasPrice),
      eth_feeHistory: () => ({
        oldestBlock: toHex(latest - 9),
        baseFeePerGas: Array(11).fill(toHex(this.fees.baseFee)),
        gasUsedRatio: Array(10).fill(0.5),
        reward: Array(10).fill([toHex(this.fees.tip)]),
      }),
      eth_estimateGas: ([tx]) => toHex(tx.data ? 51_000 : 21_000),
      eth_call: ([tx]) => {
        if (lower(tx.to) === GAS_PRICE_ORACLE) {
          const call = decodeFunctionData({ abi: oracleAbi, data: tx.data });
          return uint(call.functionName === "getL1Fee" ? this.l1Fee : 0n);
        }
        if (lower(tx.to) === MULTICALL3) {
          const call = decodeFunctionData({ abi: multicallAbi, data: tx.data });
          if (call.functionName === "aggregate3") {
            const results = call.args[0].map((item) => ({ success: true, returnData: this.read(item.target, item.callData) }));
            return encodeFunctionResult({ abi: multicallAbi, functionName: "aggregate3", result: results });
          }
        }
        return this.read(tx.to, tx.data, tx.from);
      },
      eth_sendRawTransaction: async ([raw]) => {
        const hash = keccak256(raw);
        // Checked and recorded before any await, like a node's mempool: the same bytes arrive from several endpoints at once.
        if (this.seen.has(hash)) throw new RpcFailure(-32000, "already known");
        this.seen.add(hash);
        const from = lower(await recoverTransactionAddress({ serializedTransaction: raw }));
        this.sent.push({ hash, from, tx: parseTransaction(raw) });
        return hash;
      },
      eth_getTransactionReceipt: ([hash]) => {
        const entry = this.sent.find((item) => item.hash === hash);
        if (!entry) return null;
        return { status: "0x1", blockNumber: toHex(latest + 1), gasUsed: toHex(entry.tx.gas ?? 0n), effectiveGasPrice: toHex(this.fees.baseFee + this.fees.tip + this.fees.gasPrice) };
      },
    });
  }
}

describe("EVM transfers (mock chain)", () => {
  it("sends max ETH on Ethereum: balance - max network fee - $0.50, signed for chain 1", async () => {
    const network = offline<EvmNetwork>("ethereum");
    const chain = new EvmChain(1, { baseFee: parseGwei("1"), tip: parseGwei("0.5"), gasPrice: 0n });
    const from = await keyring.account(network, 0);
    const to = (await keyring.account(network, 1)).address;
    chain.native.set(lower(from.address), parseEther("1"));
    await withServer(chain.handler(), async (server) => {
      const adapter = new EvmAdapter(network, mockSettings("ethereum", [{ url: `${server.url}/a` }, { url: `${server.url}/b` }]));
      const plan = await adapter.plan({ account: from, asset: network.native, to, amount: "max" }, context({ ETH: 2000 }));
      const maxFee = 21_000n * parseGwei("2.5"); // 2 × base fee + tip
      assert.equal(plan.fee, maxFee);
      assert.equal(plan.reserve, parseEther("0.00025")); // $0.50 at $2,000
      assert.equal(plan.amount, parseEther("1") - maxFee - parseEther("0.00025"));

      const result = await plan.send(progress);
      assert.equal(result.status, "confirmed");
      assert.equal(chain.sent.length, 1, "sent through both endpoints, accepted once");
      const { tx, from: signer } = chain.sent[0]!;
      assert.equal(signer, lower(from.address));
      assert.equal(tx.chainId, 1);
      assert.equal(tx.type, "eip1559");
      assert.equal(getAddress(tx.to!), to);
      assert.equal(tx.value, plan.amount);
      assert.equal(tx.gas, 21_000n);
      assert.equal(tx.maxFeePerGas, parseGwei("2.5"));
      assert.equal(tx.nonce, 0);
      // What stays behind after the real fee is at least the $0.50 reserve.
      assert.ok(parseEther("1") - plan.amount - result.feePaid! >= plan.reserve!);
    });
  });

  it("sends max USDT on BNB Smart Chain: the whole 18-decimal balance, after a simulated transfer", async () => {
    const network = offline<EvmNetwork>("bsc");
    const usdt = network.tokens.find((token) => token.symbol === "USDT")!;
    const chain = new EvmChain(56, { baseFee: 0n, tip: 0n, gasPrice: parseGwei("0.1") });
    const from = await keyring.account(network, 0);
    const to = (await keyring.account(network, 1)).address;
    const balance = 123_456_789_012_345_678_901n;
    chain.native.set(lower(from.address), parseEther("0.01"));
    chain.setToken(usdt.address!, from.address, balance);
    await withServer(chain.handler(), async (server) => {
      const adapter = new EvmAdapter(network, mockSettings("bsc", [{ url: `${server.url}/a` }, { url: `${server.url}/b` }]));
      const holdings = await adapter.balances([from]);
      assert.equal(holdings.find((holding) => holding.asset.symbol === "USDT")?.raw, balance);
      assert.equal(holdings.find((holding) => holding.asset.symbol === "BNB")?.raw, parseEther("0.01"));

      const plan = await adapter.plan({ account: from, asset: usdt, to, amount: "max" }, context({ BNB: 600, USDT: 1 }));
      assert.equal(plan.amount, balance);
      assert.equal(plan.fee, 63_750n * parseGwei("0.1")); // 51,000 gas estimate + 25 %
      const result = await plan.send(progress);
      assert.equal(result.status, "confirmed");
      const { tx, from: signer } = chain.sent[0]!;
      assert.equal(signer, lower(from.address));
      assert.equal(tx.chainId, 56);
      assert.equal(tx.type, "legacy");
      assert.equal(getAddress(tx.to!), getAddress(usdt.address!));
      assert.equal(tx.value ?? 0n, 0n);
      assert.equal(tx.gasPrice, parseGwei("0.1"));
      const call = decodeFunctionData({ abi: erc20Abi, data: tx.data! });
      assert.equal(call.functionName, "transfer");
      assert.deepEqual(call.args, [to, balance]);
    });
  });

  it("refuses before signing when the token contract would reject the transfer", async () => {
    const network = offline<EvmNetwork>("bsc");
    const usdt = network.tokens.find((token) => token.symbol === "USDT")!;
    const chain = new EvmChain(56, { baseFee: 0n, tip: 0n, gasPrice: parseGwei("0.1") });
    const from = await keyring.account(network, 0);
    const to = (await keyring.account(network, 1)).address;
    chain.native.set(lower(from.address), parseEther("0.01"));
    chain.setToken(usdt.address!, from.address, parseEther("10"));
    chain.blacklisted.add(lower(to));
    await withServer(chain.handler(), async (server) => {
      const adapter = new EvmAdapter(network, mockSettings("bsc", [{ url: `${server.url}/a` }]));
      await assert.rejects(
        adapter.plan({ account: from, asset: usdt, to, amount: parseEther("1") }, context({ BNB: 600, USDT: 1 })),
        /USDT contract would reject this transfer: Blacklistable: account is blacklisted/,
      );
      assert.equal(chain.sent.length, 0);
    });
  });

  it("includes Base's L1 data fee in the fee shown before sending", async () => {
    const network = offline<EvmNetwork>("base");
    const chain = new EvmChain(8453, { baseFee: parseGwei("0.01"), tip: parseGwei("0.001"), gasPrice: 0n });
    chain.l1Fee = 2_000_000_000_000n;
    const from = await keyring.account(network, 0);
    const to = (await keyring.account(network, 1)).address;
    chain.native.set(lower(from.address), parseEther("0.5"));
    await withServer(chain.handler(), async (server) => {
      const adapter = new EvmAdapter(network, mockSettings("base", [{ url: `${server.url}/a` }]));
      const plan = await adapter.plan({ account: from, asset: network.native, to, amount: parseEther("0.1") }, context({ ETH: 2000 }));
      assert.equal(plan.fee, 21_000n * parseGwei("0.021") + 3_000_000_000_000n); // gas + L1 fee with 50 % headroom
      const result = await plan.send(progress);
      assert.equal(result.status, "confirmed");
      const { tx } = chain.sent[0]!;
      assert.equal(tx.chainId, 8453);
      assert.equal(tx.value, parseEther("0.1"));
    });
  });
});

// ─── TRON ────────────────────────────────────────────────────────────────────────────────────────

class TronChain {
  readonly trx = new Map<string, bigint>();
  readonly usdt = new Map<string, bigint>();
  readonly sent: Array<{ tx: any; signer: string }> = [];
  private readonly seen = new Set<string>();
  readonly height = 70_000_000;
  readonly blockId = this.height.toString(16).padStart(16, "0") + "ab".repeat(24);

  constructor(readonly network: TronNetwork) {}

  handler() {
    return async (request: MockRequest) => {
      const path = request.path.replace(/^.*?\/wallet\//, "");
      const body = request.json ?? {};
      switch (path) {
        case "getblock":
          if (body.id_or_num === "0") return { blockID: this.network.genesisBlockId, block_header: { raw_data: { timestamp: 1_529_891_469_000 } } };
          return { blockID: this.blockId, block_header: { raw_data: { number: this.height, timestamp: Date.now() - 1_000 } } };
        case "getaccount": {
          const balance = this.trx.get(body.address);
          return balance === undefined ? {} : { address: body.address, balance, create_time: 1_600_000_000_000 };
        }
        case "getaccountresource":
          return { freeNetLimit: 600, freeNetUsed: 600 }; // today's free bandwidth already used: bandwidth is burned
        case "getchainparameters":
          return {
            chainParameter: [
              { key: "getTransactionFee", value: 1_000 },
              { key: "getEnergyFee", value: 100 },
              { key: "getCreateAccountFee", value: 100_000 },
              { key: "getCreateNewAccountFeeInSystemContract", value: 1_000_000 },
              { key: "getMaxFeeLimit", value: 15_000_000_000 },
            ],
          };
        case "triggerconstantcontract":
          if (body.function_selector === "balanceOf(address)") {
            return { result: { result: true }, constant_result: [(this.usdt.get(body.owner_address) ?? 0n).toString(16).padStart(64, "0")] };
          }
          return { result: { result: true }, energy_used: 64_285, constant_result: ["0".repeat(64)], transaction: { ret: [{}] } };
        case "broadcasttransaction": {
          if (bytesToHex(sha256(hexToBytes(`0x${body.raw_data_hex}`))).slice(2) !== body.txID) return { code: "SIGERROR", message: "bad txID" };
          if (this.seen.has(body.txID)) return { code: "DUP_TRANSACTION_ERROR", message: "dup" };
          this.seen.add(body.txID);
          const signer = tronAddressFromEvm(await recoverAddress({ hash: `0x${body.txID}`, signature: `0x${body.signature[0]}` }));
          this.sent.push({ tx: body, signer });
          return { result: true, txid: body.txID };
        }
        case "gettransactioninfobyid":
          return this.sent.some((entry) => entry.tx.txID === body.value) ? { id: body.value, blockNumber: this.height + 1, fee: 345_000, receipt: { result: "SUCCESS" } } : {};
        default:
          return new Reply(404, "not found");
      }
    };
  }
}

describe("TRON transfers (mock chain)", () => {
  it("sends max TRX: balance - burned bandwidth - $0.50, signed by the account's key", async () => {
    const network = offline<TronNetwork>("tron");
    const chain = new TronChain(network);
    const from = await keyring.account(network, 0);
    const to = (await keyring.account(network, 1)).address;
    chain.trx.set(from.address, 100_000_000n);
    chain.trx.set(to, 1_000_000n);
    await withServer(chain.handler(), async (server) => {
      const adapter = new TronAdapter(network, mockSettings("tron", [{ url: `${server.url}/a` }, { url: `${server.url}/b` }]));
      const plan = await adapter.plan({ account: from, asset: network.native, to, amount: "max" }, context({ TRX: 0.25 }));
      assert.equal(plan.reserve, 2_000_000n); // $0.50 at $0.25
      assert.equal(plan.fee % 1_000n, 0n, "bandwidth is burned at 1,000 sun per byte");
      assert.ok(plan.fee >= 200_000n && plan.fee <= 350_000n, `bandwidth fee ${plan.fee}`);
      assert.equal(plan.amount, 100_000_000n - plan.fee - 2_000_000n);

      const result = await plan.send(progress);
      assert.equal(result.status, "confirmed");
      assert.equal(chain.sent.length, 1);
      const { tx, signer } = chain.sent[0]!;
      assert.equal(signer, from.address);
      const contract = tx.raw_data.contract[0];
      assert.equal(contract.type, "TransferContract");
      assert.equal(BigInt(contract.parameter.value.amount), plan.amount);
      assert.equal(lower(contract.parameter.value.to_address), tronAddressToHex(to));
      assert.equal(lower(contract.parameter.value.owner_address), tronAddressToHex(from.address));
    });
  });

  it("sends max USDT on TRON with energy priced from a simulation", async () => {
    const network = offline<TronNetwork>("tron");
    const usdt = network.tokens.find((token) => token.symbol === "USDT")!;
    const chain = new TronChain(network);
    const from = await keyring.account(network, 0);
    const to = (await keyring.account(network, 1)).address;
    chain.trx.set(from.address, 20_000_000n);
    chain.usdt.set(from.address, 55_500_000n);
    await withServer(chain.handler(), async (server) => {
      const adapter = new TronAdapter(network, mockSettings("tron", [{ url: `${server.url}/a` }]));
      const holdings = await adapter.balances([from]);
      assert.equal(holdings.find((holding) => holding.asset.symbol === "USDT")?.raw, 55_500_000n);

      const plan = await adapter.plan({ account: from, asset: usdt, to, amount: "max" }, context({ TRX: 0.25, USDT: 1 }));
      assert.equal(plan.amount, 55_500_000n);
      const energyFee = 70_714n * 100n; // 64,285 energy + 10 %, at 100 sun
      assert.ok(plan.fee > energyFee && plan.fee - energyFee < 400_000n, `fee ${plan.fee}`);

      const result = await plan.send(progress);
      assert.equal(result.status, "confirmed");
      const { tx, signer } = chain.sent[0]!;
      assert.equal(signer, from.address);
      const contract = tx.raw_data.contract[0];
      assert.equal(contract.type, "TriggerSmartContract");
      assert.equal(lower(contract.parameter.value.contract_address), tronAddressToHex(usdt.address!));
      const recipient = tronAddressToHex(to)!.slice(2).padStart(64, "0");
      assert.equal(lower(contract.parameter.value.data), `a9059cbb${recipient}${(55_500_000).toString(16).padStart(64, "0")}`);
      assert.equal(tx.raw_data.fee_limit, 30_000_000);
    });
  });
});

// ─── Bitcoin ─────────────────────────────────────────────────────────────────────────────────────

interface Coin {
  txid: string;
  vout: number;
  value: number;
  confirmed: boolean;
}

class BitcoinChain {
  readonly coins = new Map<string, Coin[]>();
  /** Addresses that were used and emptied. */
  readonly emptied = new Set<string>();
  readonly sent: Transaction[] = [];
  readonly tip = 980_500;

  constructor(readonly network: BitcoinNetwork) {}

  handler() {
    const checkpoints = new Map(this.network.checkpoints.map(([height, hash]) => [height, hash] as const));
    return (request: MockRequest) => {
      const path = request.path.replace(/^\/e\d/, "");
      let match: RegExpExecArray | null;
      if ((match = /^\/block-height\/(\d+)$/.exec(path))) {
        const height = Number(match[1]);
        return checkpoints.get(height) ?? (height <= this.tip ? `0000000000000000000${height.toString(16).padStart(45, "0")}` : new Reply(404, "Block not found"));
      }
      if (path === "/blocks/tip/height") return this.tip;
      if ((match = /^\/address\/([a-z0-9]+)$/.exec(path))) {
        const coins = this.coins.get(match[1]!) ?? [];
        const sum = (list: Coin[]) => list.reduce((total, coin) => total + coin.value, 0);
        const confirmed = coins.filter((coin) => coin.confirmed);
        const pending = coins.filter((coin) => !coin.confirmed);
        const emptied = this.emptied.has(match[1]!) ? 10_000 : 0;
        return {
          address: match[1],
          chain_stats: { funded_txo_sum: sum(confirmed) + emptied, spent_txo_sum: emptied, tx_count: confirmed.length + (emptied ? 2 : 0) },
          mempool_stats: { funded_txo_sum: sum(pending), spent_txo_sum: 0, tx_count: pending.length },
        };
      }
      if ((match = /^\/address\/([a-z0-9]+)\/utxo$/.exec(path))) {
        return (this.coins.get(match[1]!) ?? []).map((coin) => ({ txid: coin.txid, vout: coin.vout, value: coin.value, status: { confirmed: coin.confirmed } }));
      }
      if (path === "/fee-estimates") return { "1": 4.2, "2": 3.5, "6": 2 };
      if (path === "/tx" && request.method === "POST") {
        const tx = Transaction.fromRaw(hex.decode(request.body));
        if (this.sent.some((entry) => entry.id === tx.id)) return new Reply(400, 'sendrawtransaction RPC error: {"code":-26,"message":"txn-already-in-mempool"}');
        for (let index = 0; index < tx.inputsLength; index++) {
          const input = tx.getInput(index);
          const outpoint = `${hex.encode(input.txid!)}:${input.index}`;
          const owner = [...this.coins].find(([, list]) => list.some((coin) => `${coin.txid}:${coin.vout}` === outpoint))?.[0];
          const pubkey = input.finalScriptWitness?.[1];
          if (!owner || !pubkey || p2wpkh(pubkey).address !== owner) return new Reply(400, "sendrawtransaction RPC error: mandatory-script-verify-flag-failed");
        }
        this.sent.push(tx);
        return tx.id;
      }
      if ((match = /^\/tx\/([0-9a-f]{64})\/status$/.exec(path))) {
        return this.sent.some((entry) => entry.id === match![1]) ? { confirmed: false } : new Reply(404, "Transaction not found");
      }
      return new Reply(404, "not found");
    };
  }
}

describe("Bitcoin transfers (mock Esplora servers)", () => {
  const setup = async () => {
    const network = offline<BitcoinNetwork>("bitcoin");
    const chain = new BitcoinChain(network);
    const account = keyring.bitcoin(0);
    const fake = (n: number) => n.toString(16).padStart(64, "a");
    chain.coins.set(account.addressAt(0, 0), [
      { txid: fake(1), vout: 0, value: 60_000, confirmed: true },
      { txid: fake(2), vout: 1, value: 40_000, confirmed: true },
    ]);
    chain.emptied.add(account.addressAt(0, 1));
    chain.coins.set(account.addressAt(0, 2), [{ txid: fake(3), vout: 0, value: 15_000, confirmed: false }]); // incoming, unconfirmed
    chain.coins.set(account.addressAt(1, 0), [{ txid: fake(4), vout: 1, value: 25_000, confirmed: false }]); // own change, unconfirmed
    const to = (await keyring.account(network, 1)).address;
    return { network, chain, account, to };
  };

  /** Checks the fee from the coins actually spent, and returns the outputs by address. */
  const inspect = (chain: BitcoinChain, tx: Transaction, fee: bigint) => {
    const coins = [...chain.coins.values()].flat();
    let spent = 0n;
    for (let index = 0; index < tx.inputsLength; index++) {
      const input = tx.getInput(index);
      spent += BigInt(coins.find((coin) => `${coin.txid}:${coin.vout}` === `${hex.encode(input.txid!)}:${input.index}`)!.value);
    }
    const outputs = Array.from({ length: tx.outputsLength }, (_, index) => tx.getOutput(index)).map((output) => ({
      address: Address(NETWORK).encode(OutScript.decode(output.script!)),
      amount: output.amount!,
    }));
    assert.equal(spent - outputs.reduce((sum, output) => sum + output.amount, 0n), fee, "inputs - outputs = the fee shown");
    assert.equal(fee, BigInt(tx.vsize) * 5n, "5 sat/vB: the higher of the two estimates (4.2), rounded up");
    return (address: string) => outputs.find((output) => output.address === address)?.amount;
  };

  it("finds every coin with a gap-limit scan and reports the balance", async () => {
    const { network, chain, account } = await setup();
    await withServer(chain.handler(), async (server) => {
      const adapter = new BitcoinAdapter(network, mockSettings("bitcoin", [{ url: `${server.url}/e1`, kind: "esplora" }, { url: `${server.url}/e2`, kind: "esplora" }]));
      const scan = await adapter.scan(account);
      assert.deepEqual(scan.used.map((entry) => `${entry.chain}/${entry.index}`), ["0/0", "0/1", "0/2", "1/0"]);
      assert.equal(scan.confirmed, 100_000n);
      assert.equal(scan.pending, 40_000n);
      assert.equal(scan.nextChange, 1);
    });
  });

  it("sends max: every spendable coin in, the $0.50 reserve back as change, the rest to the recipient", async () => {
    const { network, chain, account, to } = await setup();
    await withServer(chain.handler(), async (server) => {
      const adapter = new BitcoinAdapter(network, mockSettings("bitcoin", [{ url: `${server.url}/e1`, kind: "esplora" }, { url: `${server.url}/e2`, kind: "esplora" }]));
      const from = await keyring.account(network, 0);
      const plan = await adapter.plan({ account: from, asset: network.native, to, amount: "max" }, context({ BTC: 50_000 }));
      assert.equal(plan.reserve, 1_000n); // $0.50 at $50,000
      assert.equal(plan.amount + plan.fee + 1_000n, 125_000n, "60,000 + 40,000 confirmed + 25,000 own change; the unconfirmed incoming coin waits");
      assert.ok(plan.warnings.some((warning) => /still unconfirmed/.test(warning)));

      const result = await plan.send(progress);
      assert.equal(result.status, "pending");
      assert.equal(chain.sent.length, 1);
      const tx = chain.sent[0]!;
      assert.equal(tx.inputsLength, 3);
      assert.equal(tx.outputsLength, 2);
      const paid = inspect(chain, tx, plan.fee);
      assert.equal(paid(to), plan.amount);
      assert.equal(paid(account.addressAt(1, 1)), 1_000n, "the reserve goes to the next unused change address");
      assert.equal(tx.getInput(0).sequence, 0xfffffffd, "replaceable (RBF)");
    });
  });

  it("transfer command: the review shows the max breakdown, a dry run sends nothing, --yes sends", async () => {
    const { network, chain, to } = await setup();
    await withServer(chain.handler(), async (server) => {
      const adapter = new BitcoinAdapter(network, mockSettings("bitcoin", [{ url: `${server.url}/e1`, kind: "esplora" }]));
      const app = { settings: mockSettings("bitcoin", []), keyring: () => keyring, adapter: () => adapter, prices: async () => fixedPrices({ BTC: 50_000 }) } as unknown as App;
      const options = { network: "btc", asset: "BTC", from: "1", to, amount: "max" };

      const review = await capture(() => runTransfer(app, { ...options, dryRun: true }));
      assert.match(review, /Amount\s+0\.00\d+ BTC\s+≈ \$\d+\.\d\d/);
      assert.match(review, /Kept in account\s+0\.00001 BTC\s+≈ \$0\.50/);
      // Unconfirmed incoming coins aren't spendable yet, so the breakdown starts from the spendable amount.
      assert.match(review, /Max\s+spendable 0\.00125 − fee 0\.0000\d+ − reserve 0\.00001 = 0\.00\d+ BTC/);
      assert.match(review, /Dry run: everything was checked, nothing was signed or sent/);
      assert.equal(chain.sent.length, 0);

      const sent = await capture(() => runTransfer(app, { ...options, yes: true }));
      assert.match(sent, /✔ Sent — In the mempool/);
      assert.match(sent, new RegExp(`Explorer\\s+https://mempool\\.space/tx/${chain.sent[0]!.id}`));
      assert.equal(chain.sent.length, 1);
    });
  });

  it("sends an exact amount with change back to the wallet", async () => {
    const { network, chain, account, to } = await setup();
    await withServer(chain.handler(), async (server) => {
      const adapter = new BitcoinAdapter(network, mockSettings("bitcoin", [{ url: `${server.url}/e1`, kind: "esplora" }]));
      const from = await keyring.account(network, 0);
      const plan = await adapter.plan({ account: from, asset: network.native, to, amount: 50_000n }, context({ BTC: 50_000 }));
      assert.equal(plan.amount, 50_000n);
      await plan.send(progress);
      const tx = chain.sent[0]!;
      const paid = inspect(chain, tx, plan.fee);
      assert.equal(paid(to), 50_000n);
      assert.ok((paid(account.addressAt(1, 1)) ?? 0n) > 546n, "change goes back to the next unused change address");
    });
  });
});

// ─── Solana ──────────────────────────────────────────────────────────────────────────────────────

const SYSTEM_PROGRAM = "11111111111111111111111111111111";
const COMPUTE_BUDGET = "ComputeBudget111111111111111111111111111111";
const ATA_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";

function u64(data: Uint8Array, offset: number): bigint {
  return new DataView(data.buffer, data.byteOffset).getBigUint64(offset, true);
}

function u32(data: Uint8Array, offset: number): number {
  return new DataView(data.buffer, data.byteOffset).getUint32(offset, true);
}

function decodeWire(wire: string) {
  const tx = getTransactionDecoder().decode(Buffer.from(wire, "base64"));
  const message = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
  if (!("instructions" in message)) throw new Error(`unexpected transaction message version ${message.version}`);
  const instructions = message.instructions.map((instruction) => ({
    program: message.staticAccounts[instruction.programAddressIndex]!,
    accounts: (instruction.accountIndices ?? []).map((index) => message.staticAccounts[index]!),
    data: new Uint8Array(instruction.data ?? []),
  }));
  return { tx, message, instructions };
}

class SolanaChain {
  readonly wallets = new Map<string, bigint>();
  /** Wallet addresses whose key signed them over to another program. */
  readonly reassigned = new Map<string, string>();
  readonly tokenAccounts = new Map<string, { mint: string; owner: string; amount: bigint }>();
  readonly sent = new Map<string, ReturnType<typeof decodeWire>>();
  readonly blockhash = getBase58Decoder().decode(new Uint8Array(32).fill(7));

  constructor(readonly network: SolanaNetwork) {}

  private info(key: string) {
    const token = this.tokenAccounts.get(key);
    if (token) {
      const data = getTokenEncoder().encode({
        mint: address(token.mint),
        owner: address(token.owner),
        amount: token.amount,
        delegate: none(),
        state: AccountState.Initialized,
        isNative: none(),
        delegatedAmount: 0n,
        closeAuthority: none(),
      });
      return { lamports: 2_039_280, owner: TOKEN_PROGRAM_ADDRESS, executable: false, rentEpoch: 0, space: 165, data: [Buffer.from(data).toString("base64"), "base64"] };
    }
    const lamports = this.wallets.get(key);
    const owner = this.reassigned.get(key) ?? SYSTEM_PROGRAM;
    return lamports === undefined ? null : { lamports, owner, executable: false, rentEpoch: 0, space: 0, data: ["", "base64"] };
  }

  handler() {
    const slot = 380_000_000;
    return jsonRpc({
      getGenesisHash: () => this.network.genesisHash,
      getSlot: () => slot,
      getHealth: () => "ok",
      getBalance: ([key]) => ({ context: { slot }, value: this.wallets.get(key) ?? 0n }),
      getMultipleAccounts: ([keys]) => ({ context: { slot }, value: keys.map((key: string) => this.info(key)) }),
      getMinimumBalanceForRentExemption: ([size]) => (Number(size) === 165 ? 2_039_280 : 890_880),
      getRecentPrioritizationFees: () => [0, 5_000, 20_000, 40_000].map((fee, index) => ({ slot: slot - index, prioritizationFee: fee })),
      getLatestBlockhash: () => ({ context: { slot }, value: { blockhash: this.blockhash, lastValidBlockHeight: 300_000_150 } }),
      simulateTransaction: ([wire]) => {
        const { instructions } = decodeWire(wire);
        const usesToken = instructions.some((instruction) => instruction.program === TOKEN_PROGRAM_ADDRESS);
        return { context: { slot }, value: { err: null, logs: [], unitsConsumed: usesToken ? 30_000 : 150 } };
      },
      sendTransaction: async ([wire]) => {
        const decoded = decodeWire(wire);
        const payer = decoded.message.staticAccounts[0]!;
        const signature = decoded.tx.signatures[payer];
        if (!signature || !(await verifySignature(await getPublicKeyFromAddress(payer), signature, decoded.tx.messageBytes))) {
          throw new RpcFailure(-32003, "Transaction signature verification failure");
        }
        const id = getBase58Decoder().decode(signature);
        this.sent.set(id, decoded);
        return id;
      },
      getSignatureStatuses: ([signatures]) => ({
        context: { slot: slot + 1 },
        value: signatures.map((id: string) => (this.sent.has(id) ? { slot: slot + 1, confirmations: 1, err: null, confirmationStatus: "confirmed" } : null)),
      }),
      getBlockHeight: () => 300_000_000,
    });
  }
}

describe("Solana transfers (mock RPC)", () => {
  it("sends max SOL: balance - fee - $0.50 (at least rent-exempt), with the simulated compute budget", async () => {
    const network = offline<SolanaNetwork>("solana");
    const chain = new SolanaChain(network);
    const from = await keyring.account(network, 0);
    const to = (await keyring.account(network, 1)).address;
    chain.wallets.set(from.address, 1_000_000_000n);
    chain.wallets.set(to, 1_000_000n);
    await withServer(chain.handler(), async (server) => {
      const adapter = new SolanaAdapter(network, mockSettings("solana", [{ url: `${server.url}/a` }, { url: `${server.url}/b` }]));
      const plan = await adapter.plan({ account: from, asset: network.native, to, amount: "max" }, context({ SOL: 100 }));
      // 450 units (minimum) × 40,000 micro-lamports (75th percentile) = 18 lamports, plus 5,000 per signature.
      assert.equal(plan.fee, 5_018n);
      assert.equal(plan.reserve, 5_000_000n); // $0.50 at $100
      assert.equal(plan.amount, 1_000_000_000n - 5_018n - 5_000_000n);

      const result = await plan.send(progress);
      assert.equal(result.status, "confirmed");
      const [signature, decoded] = [...chain.sent][0]!;
      assert.equal(result.hash, signature);
      assert.equal(decoded.message.staticAccounts[0], from.address, "fee payer and signer");
      const budget = decoded.instructions.filter((instruction) => instruction.program === COMPUTE_BUDGET);
      assert.equal(u32(budget.find((instruction) => instruction.data[0] === 2)!.data, 1), 450);
      assert.equal(u64(budget.find((instruction) => instruction.data[0] === 3)!.data, 1), 40_000n);
      const transfer = decoded.instructions.find((instruction) => instruction.program === SYSTEM_PROGRAM)!;
      assert.equal(u32(transfer.data, 0), 2, "System Program transfer");
      assert.equal(u64(transfer.data, 4), plan.amount);
      assert.deepEqual(transfer.accounts, [from.address, to]);
    });
  });

  it("refuses to send from an account its key has signed over to a program, and flags it in balances", async () => {
    const network = offline<SolanaNetwork>("solana");
    const chain = new SolanaChain(network);
    const from = await keyring.account(network, 0);
    const to = (await keyring.account(network, 1)).address;
    chain.wallets.set(from.address, 2_596_467_189n);
    chain.reassigned.set(from.address, "9G4pPipvCwQkf2X3CtFFJgK88vdN43EoKn7Kf8wxjKa");
    await withServer(chain.handler(), async (server) => {
      const adapter = new SolanaAdapter(network, mockSettings("solana", [{ url: `${server.url}/a` }]));
      const [sol] = await adapter.balances([from]);
      assert.match(sol!.note ?? "", /owned by the program 9G4pP.*recovery phrase as leaked/);
      await assert.rejects(
        adapter.plan({ account: from, asset: network.native, to, amount: "max" }, context({ SOL: 100 })),
        /Account 1 can't send on Solana: this address is owned by the program 9G4pP/,
      );
      assert.equal(chain.sent.size, 0);
    });
  });

  it("sends max USDC to a new wallet, creating its token account", async () => {
    const network = offline<SolanaNetwork>("solana");
    const usdc = network.tokens.find((token) => token.symbol === "USDC")!;
    const chain = new SolanaChain(network);
    const from = await keyring.account(network, 0);
    const to = (await keyring.account(network, 2)).address; // has never been used
    const [sourceAta] = await findAssociatedTokenPda({ owner: address(from.address), mint: address(usdc.address!), tokenProgram: TOKEN_PROGRAM_ADDRESS });
    const [destinationAta] = await findAssociatedTokenPda({ owner: address(to), mint: address(usdc.address!), tokenProgram: TOKEN_PROGRAM_ADDRESS });
    chain.wallets.set(from.address, 10_000_000n);
    chain.tokenAccounts.set(sourceAta, { mint: usdc.address!, owner: from.address, amount: 12_345_678n });
    await withServer(chain.handler(), async (server) => {
      const adapter = new SolanaAdapter(network, mockSettings("solana", [{ url: `${server.url}/a` }]));
      const holdings = await adapter.balances([from]);
      assert.equal(holdings.find((holding) => holding.asset.symbol === "USDC")?.raw, 12_345_678n);
      assert.equal(holdings.find((holding) => holding.asset.symbol === "USDT")?.raw, 0n);

      const plan = await adapter.plan({ account: from, asset: usdc, to, amount: "max" }, context({ SOL: 100, USDC: 1 }));
      assert.equal(plan.amount, 12_345_678n);
      // 30,000 units simulated + 25 % = 37,500 × 40,000 micro-lamports = 1,500 lamports; plus the new account's rent.
      assert.equal(plan.fee, 5_000n + 1_500n + 2_039_280n);
      assert.ok(plan.warnings.some((warning) => /creating it costs/.test(warning)));

      const result = await plan.send(progress);
      assert.equal(result.status, "confirmed");
      const decoded = [...chain.sent.values()][0]!;
      const create = decoded.instructions.find((instruction) => instruction.program === ATA_PROGRAM)!;
      assert.equal(create.data[0], 1, "CreateIdempotent");
      assert.equal(create.accounts[1], destinationAta);
      const transfer = decoded.instructions.find((instruction) => instruction.program === TOKEN_PROGRAM_ADDRESS)!;
      assert.equal(transfer.data[0], 12, "TransferChecked");
      assert.equal(u64(transfer.data, 1), 12_345_678n);
      assert.equal(transfer.data[9], 6, "decimals");
      assert.deepEqual(transfer.accounts, [sourceAta, usdc.address, destinationAta, from.address]);
    });
  });
});

// Background health probes may still be in flight when the last test ends.
process.on("beforeExit", () => shutdown.abort());
