import { hex } from "@scure/base";
import { Address as BtcAddress, NETWORK, selectUTXO, Transaction } from "@scure/btc-signer";
import { p2wpkh } from "@scure/btc-signer";
import type { Settings } from "../config/env.js";
import type { BitcoinApiKind, BitcoinNetwork } from "../config/networks.js";
import { AppError, ChainError, EndpointError, WrongChainError, describeError } from "../core/errors.js";
import { assertHttpOk, httpRequest, mapLimit, sleep } from "../core/http.js";
import { endpointKindFromMessage, postJsonRpc, type JsonRpcError } from "../core/jsonrpc.js";
import { EndpointPool } from "../core/pool.js";
import type { BitcoinAccount, BitcoinChain, DerivedAccount, KeyRing } from "../wallet/derive.js";
import { amountText, buildEndpoints, nativeMaxAmount, poolWarnings, requireBalance, reserveRaw, wrongNetworkHint } from "./common.js";
import type { ChainAdapter, ChainEndpoint, Holding, NetworkHealth, PlanContext, TransferIntent, TransferPlan, TransferResult } from "./types.js";

type Capability = "address" | "utxo" | "fees" | "broadcast" | "tx-status" | "testmempoolaccept";

const CAPABILITIES: Record<BitcoinApiKind, ReadonlySet<Capability>> = {
  esplora: new Set(["address", "utxo", "fees", "broadcast", "tx-status"]),
  core: new Set(["fees", "broadcast", "tx-status", "testmempoolaccept"]),
  blockbook: new Set(["address", "utxo", "broadcast", "tx-status"]),
};

/** Bitcoin's first transfer (block 170). Blockbook reports its confirmations, which gives the tip height. */
const BLOCK_170_TX = "f4184fc596403b9d638783cf57adfe4c75c605f6356fbc91338530e9831e9e16";
const RBF_SEQUENCE = 0xfffffffd;
const MIN_FEE_RATE = 1n; // sat/vB, the default minimum relay fee on most nodes
const HIGH_FEE_RATE = 300n;
const MAX_FEE_RATE = 1_000n;
const DUST = 546n;
const ALREADY_KNOWN = /already in (the )?mempool|txn-already-known|txn-already-in-mempool|already in block ?chain|transaction already exists|-27\b/i;

interface AddressStats {
  txCount: number;
  confirmed: bigint;
  pending: bigint;
}

interface Utxo {
  txid: string;
  vout: number;
  value: bigint;
  confirmed: boolean;
}

interface TxStatus {
  found: boolean;
  confirmed: boolean;
  blockHeight?: number;
}

interface ScannedAddress extends AddressStats {
  chain: BitcoinChain;
  index: number;
  address: string;
}

interface Scan {
  used: ScannedAddress[];
  confirmed: bigint;
  pending: bigint;
  nextReceive: number;
  nextChange: number;
}

function kindOf(endpoint: ChainEndpoint): BitcoinApiKind {
  return endpoint.kind ?? "esplora";
}

function sats(value: unknown): bigint {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === "string" && /^\d+$/.test(value)) return BigInt(value);
  throw new EndpointError("malformed amount in the answer", "bad-response");
}

function signedSats(value: unknown): bigint {
  if (typeof value === "string" && /^-?\d+$/.test(value)) return BigInt(value);
  if (typeof value === "number" && Number.isSafeInteger(value)) return BigInt(value);
  throw new EndpointError("malformed amount in the answer", "bad-response");
}

function txid(value: unknown): string {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value.trim())) throw new EndpointError("malformed transaction id in the answer", "bad-response");
  return value.trim();
}

// ─── Esplora (Blockstream, mempool.space and compatible) ─────────────────────────────────────────

async function esplora(endpoint: ChainEndpoint, path: string, signal: AbortSignal, body?: string) {
  return httpRequest(`${endpoint.url}${path}`, { method: body === undefined ? "GET" : "POST", body, headers: endpoint.headers, timeoutMs: 20_000, signal });
}

async function esploraJson(endpoint: ChainEndpoint, path: string, signal: AbortSignal): Promise<unknown> {
  const response = await esplora(endpoint, path, signal);
  assertHttpOk(response);
  if (response.json === undefined) throw new EndpointError("the answer isn't JSON", "bad-response");
  return response.json;
}

// ─── Bitcoin Core JSON-RPC ───────────────────────────────────────────────────────────────────────

function classifyCore(error: JsonRpcError): Error {
  const message = typeof error.message === "string" ? error.message : `RPC error ${error.code}`;
  // -28 warming up, -32601 method not offered, -32603 internal error: another node may do better.
  if ([-28, -32601, -32603, -9, -10].includes(Number(error.code))) return new EndpointError(message, Number(error.code) === -32601 ? "unsupported" : "node");
  const kind = endpointKindFromMessage(message);
  if (kind !== "node") return new EndpointError(message, kind);
  return new ChainError(message, error.code, error.data);
}

async function core(endpoint: ChainEndpoint, method: string, params: unknown[], signal: AbortSignal): Promise<unknown> {
  const envelope = await postJsonRpc(endpoint, method, params, signal, { jsonrpc: "1.0" });
  if (envelope.error) throw classifyCore(envelope.error);
  if (!("result" in envelope)) throw new EndpointError("JSON-RPC answer without a result", "bad-response");
  return envelope.result;
}

// ─── Blockbook (Alchemy's UTXO API) ──────────────────────────────────────────────────────────────

async function blockbook(
  endpoint: ChainEndpoint,
  path: string,
  signal: AbortSignal,
  body?: string,
): Promise<{ status: number; json: Record<string, unknown> | unknown[] | undefined }> {
  const response = await httpRequest(`${endpoint.url}${path}`, { method: body === undefined ? "GET" : "POST", body, headers: endpoint.headers, timeoutMs: 20_000, signal });
  const json = response.json as Record<string, unknown> | unknown[] | undefined;
  // Blockbook answers bad requests ("not found", rejected transactions) with 400 and {"error": "..."}.
  if (response.status === 400 && json && !Array.isArray(json) && typeof json.error === "string") return { status: 400, json };
  assertHttpOk(response);
  if (json === undefined) throw new EndpointError("the answer isn't JSON", "bad-response");
  return { status: response.status, json };
}

function blockbookError(json: unknown): string | undefined {
  const error = (json as { error?: unknown } | undefined)?.error;
  return typeof error === "string" ? error : undefined;
}

// ─── One interface over the three APIs ───────────────────────────────────────────────────────────

const api = {
  async tipHeight(endpoint: ChainEndpoint, signal: AbortSignal): Promise<number> {
    switch (kindOf(endpoint)) {
      case "esplora": {
        const value = await esploraJson(endpoint, "/blocks/tip/height", signal);
        if (typeof value !== "number" || !Number.isSafeInteger(value)) throw new EndpointError("malformed tip height", "bad-response");
        return value;
      }
      case "core": {
        const value = await core(endpoint, "getblockcount", [], signal);
        if (typeof value !== "number" || !Number.isSafeInteger(value)) throw new EndpointError("malformed block count", "bad-response");
        return value;
      }
      case "blockbook": {
        const { json } = await blockbook(endpoint, `/tx/${BLOCK_170_TX}`, signal);
        const tx = json as { blockHeight?: unknown; confirmations?: unknown };
        if (tx.blockHeight !== 170 || typeof tx.confirmations !== "number") throw new EndpointError("malformed transaction answer", "bad-response");
        return 170 + tx.confirmations - 1;
      }
    }
  },

  async blockHash(endpoint: ChainEndpoint, height: number, signal: AbortSignal): Promise<string | undefined> {
    switch (kindOf(endpoint)) {
      case "esplora": {
        const response = await esplora(endpoint, `/block-height/${height}`, signal);
        if (response.status === 404) return undefined;
        assertHttpOk(response);
        return txid(response.text);
      }
      case "core": {
        try {
          return txid(await core(endpoint, "getblockhash", [height], signal));
        } catch (error) {
          if (error instanceof ChainError) return undefined; // -8: block height out of range
          throw error;
        }
      }
      case "blockbook": {
        const { status, json } = await blockbook(endpoint, `/block-index/${height}`, signal);
        if (status === 400) return undefined;
        return txid((json as { blockHash?: unknown }).blockHash);
      }
    }
  },

  async addressStats(endpoint: ChainEndpoint, address: string, signal: AbortSignal): Promise<AddressStats> {
    if (kindOf(endpoint) === "blockbook") {
      const { status, json } = await blockbook(endpoint, `/address/${address}?details=basic`, signal);
      if (status === 400) throw new EndpointError(blockbookError(json) ?? "address lookup failed", "node");
      const data = json as { balance?: unknown; unconfirmedBalance?: unknown; txs?: unknown; unconfirmedTxs?: unknown };
      return {
        txCount: Number(data.txs ?? 0) + Number(data.unconfirmedTxs ?? 0),
        confirmed: sats(data.balance ?? "0"),
        pending: signedSats(data.unconfirmedBalance ?? "0"),
      };
    }
    const data = (await esploraJson(endpoint, `/address/${address}`, signal)) as {
      chain_stats?: { funded_txo_sum?: unknown; spent_txo_sum?: unknown; tx_count?: unknown };
      mempool_stats?: { funded_txo_sum?: unknown; spent_txo_sum?: unknown; tx_count?: unknown };
    };
    const chain = data.chain_stats;
    const mempool = data.mempool_stats;
    if (!chain || !mempool) throw new EndpointError("malformed address answer", "bad-response");
    return {
      txCount: Number(chain.tx_count ?? 0) + Number(mempool.tx_count ?? 0),
      confirmed: sats(chain.funded_txo_sum) - sats(chain.spent_txo_sum),
      pending: sats(mempool.funded_txo_sum) - sats(mempool.spent_txo_sum),
    };
  },

  async utxos(endpoint: ChainEndpoint, address: string, signal: AbortSignal): Promise<Utxo[]> {
    if (kindOf(endpoint) === "blockbook") {
      const { status, json } = await blockbook(endpoint, `/utxo/${address}?confirmed=false`, signal);
      if (status === 400 || !Array.isArray(json)) throw new EndpointError(blockbookError(json) ?? "malformed UTXO answer", "bad-response");
      return json.map((item) => {
        const entry = item as { txid?: unknown; vout?: unknown; value?: unknown; confirmations?: unknown };
        return { txid: txid(entry.txid), vout: Number(entry.vout), value: sats(entry.value), confirmed: Number(entry.confirmations ?? 0) > 0 };
      });
    }
    const list = await esploraJson(endpoint, `/address/${address}/utxo`, signal);
    if (!Array.isArray(list)) throw new EndpointError("malformed UTXO answer", "bad-response");
    return list.map((entry: { txid?: unknown; vout?: unknown; value?: unknown; status?: { confirmed?: unknown } }) => ({
      txid: txid(entry.txid),
      vout: Number(entry.vout),
      value: sats(entry.value),
      confirmed: entry.status?.confirmed === true,
    }));
  },

  /** sat/vB for confirmation in the next block or two. */
  async feeRate(endpoint: ChainEndpoint, signal: AbortSignal): Promise<number> {
    if (kindOf(endpoint) === "core") {
      const result = (await core(endpoint, "estimatesmartfee", [2], signal)) as { feerate?: unknown };
      if (typeof result?.feerate !== "number" || !(result.feerate > 0)) throw new EndpointError("no fee estimate available", "node");
      return result.feerate * 100_000; // BTC per kvB -> sat per vB
    }
    const estimates = (await esploraJson(endpoint, "/fee-estimates", signal)) as Record<string, unknown>;
    const rate = estimates["1"] ?? estimates["2"] ?? estimates["3"];
    if (typeof rate !== "number" || !(rate > 0)) throw new EndpointError("no fee estimate available", "node");
    return rate;
  },

  async broadcast(endpoint: ChainEndpoint, raw: string, signal: AbortSignal): Promise<string> {
    switch (kindOf(endpoint)) {
      case "esplora": {
        const response = await esplora(endpoint, "/tx", signal, raw);
        if (response.status === 400) throw new ChainError(response.text.replace(/\s+/g, " ").slice(0, 300));
        assertHttpOk(response);
        return txid(response.text);
      }
      case "core":
        return txid(await core(endpoint, "sendrawtransaction", [raw], signal));
      case "blockbook": {
        // POST keeps large transactions out of the URL.
        const { status, json } = await blockbook(endpoint, "/sendtx/", signal, raw);
        if (status === 400) throw new ChainError(blockbookError(json) ?? "rejected");
        return txid((json as { result?: unknown }).result);
      }
    }
  },

  async txStatus(endpoint: ChainEndpoint, id: string, signal: AbortSignal): Promise<TxStatus> {
    switch (kindOf(endpoint)) {
      case "esplora": {
        const response = await esplora(endpoint, `/tx/${id}/status`, signal);
        if (response.status === 404) return { found: false, confirmed: false };
        assertHttpOk(response);
        const status = response.json as { confirmed?: unknown; block_height?: unknown };
        return { found: true, confirmed: status?.confirmed === true, blockHeight: typeof status?.block_height === "number" ? status.block_height : undefined };
      }
      case "core": {
        try {
          const tx = (await core(endpoint, "getrawtransaction", [id, true], signal)) as { confirmations?: unknown };
          const confirmations = typeof tx?.confirmations === "number" ? tx.confirmations : 0;
          return { found: true, confirmed: confirmations > 0 };
        } catch (error) {
          if (error instanceof ChainError) return { found: false, confirmed: false }; // -5: no such transaction
          throw error;
        }
      }
      case "blockbook": {
        const { status, json } = await blockbook(endpoint, `/tx/${id}`, signal);
        if (status === 400) return { found: false, confirmed: false };
        const tx = json as { confirmations?: unknown; blockHeight?: unknown };
        const confirmations = typeof tx.confirmations === "number" ? tx.confirmations : 0;
        return { found: true, confirmed: confirmations > 0, blockHeight: typeof tx.blockHeight === "number" && tx.blockHeight > 0 ? tx.blockHeight : undefined };
      }
    }
  },
};

function addressOf(output: { amount: bigint } & ({ address: string } | { script: Uint8Array })): string {
  if ("address" in output && output.address) return output.address;
  throw new Error("Unexpected output without an address");
}

export function isBitcoinAccount(account: DerivedAccount): account is BitcoinAccount {
  return typeof (account as BitcoinAccount).addressAt === "function";
}

export class BitcoinAdapter implements ChainAdapter {
  readonly pool: EndpointPool<ChainEndpoint>;
  private agreement?: Promise<string[]>;

  constructor(
    readonly network: BitcoinNetwork,
    settings: Settings,
  ) {
    const genesis = network.checkpoints[0]!;
    const latest = network.checkpoints[network.checkpoints.length - 1]!;
    this.pool = new EndpointPool<ChainEndpoint>({
      name: network.name,
      endpoints: buildEndpoints(network, settings),
      preferCustom: settings.preferCustomRpc,
      maxLag: network.maxLag,
      maxLead: network.maxLead,
      supports: (endpoint, capability) => CAPABILITIES[kindOf(endpoint)].has(capability as Capability),
      identify: async (endpoint, signal) => {
        // The genesis block proves the network; the newest checkpoint proves the endpoint follows today's chain and
        // not a fork that split off later (one public server does exactly that).
        for (const [height, expected] of [genesis, latest]) {
          const actual = await api.blockHash(endpoint, height, signal);
          if (actual === undefined) throw new WrongChainError(`has no block ${height.toLocaleString("en-US")} of Bitcoin mainnet`);
          if (actual !== expected) {
            throw new WrongChainError(height === 0 ? "its genesis block isn't Bitcoin mainnet's" : `its block ${height.toLocaleString("en-US")} differs from Bitcoin mainnet (another chain or fork)`);
          }
        }
      },
      probe: async (endpoint, signal) => ({ height: await api.tipHeight(endpoint, signal) }),
      requestTimeoutMs: 20_000,
    });
  }

  async health(mode: "quorum" | "all"): Promise<NetworkHealth> {
    await this.pool.refresh(mode);
    const consensus = await this.consensus(true);
    const report = this.pool.report();
    const warnings = [...poolWarnings(report), ...consensus];
    const can = (capability: Capability) => report.endpoints.some((entry) => entry.status === "healthy" && CAPABILITIES[kindOf(entry.endpoint)].has(capability));
    if (!can("address")) warnings.push("No healthy endpoint can look up addresses: balances are unavailable");
    const notes = can("testmempoolaccept") ? ["Transactions are test-validated by a Bitcoin Core node before broadcast"] : [];
    return { network: this.network, report, warnings, notes };
  }

  normalizeAddress(input: string): string {
    const text = input.trim();
    let normalized = text;
    try {
      const decoded = BtcAddress(NETWORK).decode(text);
      if (!["pkh", "sh", "wpkh", "wsh", "tr"].includes(decoded.type)) throw new Error("unsupported type");
      normalized = /^bc1/i.test(text) ? text.toLowerCase() : text;
    } catch {
      if (/^(tb1|bcrt1|[mn2])/i.test(text)) throw new AppError("That's a Bitcoin testnet address, not a mainnet one");
      throw new AppError("That isn't a valid Bitcoin address", wrongNetworkHint(text, this.network));
    }
    return normalized;
  }

  /**
   * Compares the hash of a recent block across all healthy endpoints. Endpoints outvoted by other operators are on a
   * fork and are excluded. Returns warnings; throws when there's no majority (then nothing can be trusted for sending).
   */
  private consensus(refresh = false): Promise<string[]> {
    if (this.agreement && !refresh) return this.agreement;
    this.agreement = (async () => {
      const reference = this.pool.referenceHeight;
      if (reference === undefined) return [];
      const height = reference - 3;
      const healthy = this.pool.report().endpoints.filter((entry) => entry.status === "healthy").map((entry) => entry.endpoint);
      const answers = await Promise.all(
        healthy.map((endpoint) =>
          this.pool.attempt(endpoint, (e, signal) => api.blockHash(e, height, signal), { op: "blockhash" }).then(
            (hash) => ({ endpoint, hash }),
            () => undefined,
          ),
        ),
      );
      const votes = new Map<string, Set<string>>();
      for (const answer of answers) {
        if (!answer?.hash) continue;
        votes.set(answer.hash, (votes.get(answer.hash) ?? new Set()).add(answer.endpoint.operator));
      }
      const ranked = [...votes.entries()].sort((a, b) => b[1].size - a[1].size);
      if (ranked.length <= 1) return [];
      const [winner, winners] = ranked[0]!;
      if (ranked[1]![1].size === winners.size) {
        this.agreement = undefined;
        throw new AppError(`Bitcoin endpoints disagree about block ${height.toLocaleString("en-US")} and there is no majority`, "Try again in a few minutes.");
      }
      const warnings: string[] = [];
      for (const answer of answers) {
        if (answer?.hash && answer.hash !== winner) {
          this.pool.markWrongChain(answer.endpoint, `disagrees with ${winners.size} other providers about block ${height.toLocaleString("en-US")}`);
          warnings.push(`${answer.endpoint.label} is on a different fork and was excluded`);
        }
      }
      return warnings;
    })();
    return this.agreement;
  }

  private run<T>(capability: Capability, fn: (endpoint: ChainEndpoint, signal: AbortSignal) => Promise<T>, what: string): Promise<T> {
    return this.pool.run(fn, { capability, op: capability, what });
  }

  /** Walks the receive (/0) and change (/1) chains until `gapLimit` unused addresses in a row, like MetaMask's wallet. */
  async scan(account: BitcoinAccount): Promise<Scan> {
    const gap = this.network.gapLimit;
    const used: ScannedAddress[] = [];
    const next: [number, number] = [0, 0];
    await Promise.all(
      ([0, 1] as const).map(async (chain) => {
        let start = 0;
        let lastUsed = -1;
        for (;;) {
          const end = lastUsed + 1 + gap;
          if (start >= end) break;
          const indexes = Array.from({ length: end - start }, (_, offset) => start + offset);
          const stats = await Promise.all(
            indexes.map(async (index) => {
              const address = account.addressAt(chain, index);
              return { chain, index, address, ...(await this.run("address", (endpoint, signal) => api.addressStats(endpoint, address, signal), "reading addresses")) };
            }),
          );
          for (const entry of stats) {
            if (entry.txCount > 0) {
              used.push(entry);
              lastUsed = Math.max(lastUsed, entry.index);
            }
          }
          start = end;
        }
        next[chain] = lastUsed + 1;
      }),
    );
    used.sort((a, b) => a.chain - b.chain || a.index - b.index);
    return {
      used,
      confirmed: used.reduce((sum, entry) => sum + entry.confirmed, 0n),
      pending: used.reduce((sum, entry) => sum + entry.pending, 0n),
      nextReceive: next[0],
      nextChange: next[1],
    };
  }

  async balances(accounts: DerivedAccount[]): Promise<Holding[]> {
    const rows = await mapLimit(accounts, 2, async (account) => {
      if (!isBitcoinAccount(account)) throw new Error("Not a Bitcoin account");
      const scan = await this.scan(account);
      return { account, asset: this.network.native, raw: scan.confirmed + scan.pending, pending: scan.pending };
    });
    return rows;
  }

  private async feeRate(): Promise<bigint> {
    const results = await this.pool.runMany((endpoint, signal) => api.feeRate(endpoint, signal), { count: 2, capability: "fees", op: "fees", what: "reading fee rates" });
    const rates = results.flatMap((result) => (result.ok ? [result.value] : []));
    if (!rates.length) {
      const error = results.find((result) => !result.ok);
      throw new AppError(`Couldn't get a Bitcoin fee estimate${error && !error.ok ? `: ${describeError(error.error)}` : ""}`, "Try again in a minute.");
    }
    // The higher of two independent estimates, rounded up to whole sat/vB.
    const rate = BigInt(Math.ceil(Math.max(...rates)));
    return rate < MIN_FEE_RATE ? MIN_FEE_RATE : rate;
  }

  async plan(intent: TransferIntent, ctx: PlanContext): Promise<TransferPlan> {
    const network = this.network;
    const native = network.native;
    const account = ctx.keyring.bitcoin(intent.account.index);
    if (account.address !== intent.account.address) throw new Error("Account mismatch");
    const to = this.normalizeAddress(intent.to);
    const isMax = intent.amount === "max";
    const warnings: string[] = [];

    await this.pool.ready();
    await this.consensus();
    const [scan, feeRate] = await Promise.all([this.scan(account), this.feeRate()]);
    if (feeRate > MAX_FEE_RATE) throw new AppError(`Bitcoin fee estimates are abnormally high (${feeRate} sat/vB); nothing was sent`, "Try again later.");
    if (feeRate > HIGH_FEE_RATE) warnings.push(`Bitcoin fees are very high right now (${feeRate} sat/vB)`);
    if (scan.used.some((entry) => entry.address === to)) warnings.push("The recipient is one of this account's own addresses");

    // Spendable: confirmed coins, plus unconfirmed change from this wallet's own transactions.
    const owned = new Map<string, { chain: BitcoinChain; index: number }>();
    const lists = await mapLimit(
      scan.used.filter((entry) => entry.confirmed + entry.pending > 0n),
      4,
      async (entry) => (await this.run("utxo", (endpoint, signal) => api.utxos(endpoint, entry.address, signal), "reading coins")).map((utxo) => ({ ...utxo, entry })),
    );
    const coins = lists.flat().filter((utxo) => utxo.confirmed || utxo.entry.chain === 1);
    const unconfirmedIncoming = lists.flat().filter((utxo) => !utxo.confirmed && utxo.entry.chain === 0);
    if (unconfirmedIncoming.length) warnings.push("Incoming coins that are still unconfirmed aren't included until they confirm");
    const inputs = coins.map((utxo) => {
      owned.set(`${utxo.txid}:${utxo.vout}`, { chain: utxo.entry.chain, index: utxo.entry.index });
      return {
        txid: hex.decode(utxo.txid),
        index: utxo.vout,
        sequence: RBF_SEQUENCE,
        witnessUtxo: { script: p2wpkh(account.publicKeyAt(utxo.entry.chain, utxo.entry.index)).script, amount: utxo.value },
      };
    });
    const spendable = coins.reduce((sum, utxo) => sum + utxo.value, 0n);
    if (spendable === 0n) throw new AppError(`Account ${intent.account.id} has no spendable bitcoin`, unconfirmedIncoming.length ? "Wait for the incoming transaction to confirm." : undefined);

    const changeAddress = account.addressAt(1, scan.nextChange);
    const options = { feePerByte: feeRate, changeAddress, network: NETWORK, bip69: true, createTx: true } as const;
    let amount: bigint;
    let fee: bigint;
    let reserve: bigint | undefined;
    let outputs: Array<{ address: string; amount: bigint }>;
    let selected: typeof inputs;

    if (isMax) {
      // Every coin in; the reserve goes back to this wallet as change; everything else, minus the fee, goes out.
      reserve = reserveRaw(native, ctx);
      if (reserve < DUST) reserve = DUST;
      const result = selectUTXO(inputs, [{ address: changeAddress, amount: reserve }], "all", { ...options, changeAddress: to });
      const sent = result?.outputs.find((output) => addressOf(output) === to);
      if (!result || !result.change || !sent || result.fee === undefined) {
        const roughFee = BigInt(inputs.length * 68 + 74) * feeRate;
        nativeMaxAmount(spendable, roughFee, reserve, native, ctx); // throws with the full breakdown
        throw new AppError("Nothing left to send after the fee and the reserve");
      }
      amount = sent.amount;
      fee = result.fee;
      outputs = result.outputs.map((output) => ({ address: addressOf(output), amount: output.amount }));
      selected = result.inputs as typeof inputs;
    } else {
      amount = intent.amount as bigint;
      if (amount < DUST) throw new AppError(`Bitcoin outputs below ${amountText(DUST, native)} are dust and won't be relayed`);
      requireBalance(spendable, amount, native, "to send");
      const result = selectUTXO(inputs, [{ address: to, amount }], "default", options);
      if (!result || result.fee === undefined) {
        const roughFee = BigInt(inputs.length * 68 + 74) * feeRate;
        requireBalance(spendable, amount + roughFee, native, "for the amount plus the network fee");
        throw new AppError("These coins can't cover the amount plus the fee");
      }
      fee = result.fee;
      outputs = result.outputs.map((output) => ({ address: addressOf(output), amount: output.amount }));
      selected = result.inputs as typeof inputs;
      if (!result.change) warnings.push("No change output: the leftover below the dust limit goes to the miners as part of the fee");
    }

    const changeOut = outputs.find((output) => output.address === changeAddress);
    const details = [
      { label: "Fee rate", value: `${feeRate} sat/vB` },
      { label: "Inputs", value: `${selected.length} coin${selected.length === 1 ? "" : "s"} (${amountText(selected.reduce((sum, input) => sum + input.witnessUtxo.amount, 0n), native)})` },
      ...(changeOut ? [{ label: "Change", value: `${amountText(changeOut.amount, native)} back to ${changeAddress} (m/84'/0'/${account.index}'/1/${scan.nextChange})` }] : []),
      { label: "Replaceable", value: "yes (RBF), so the fee can be raised later if needed" },
    ];

    return {
      network,
      asset: native,
      from: intent.account,
      to,
      amount,
      isMax,
      fee,
      feeIsUpperBound: false,
      reserve,
      nativeBalance: scan.confirmed + scan.pending,
      assetBalance: spendable,
      details,
      warnings,
      send: (progress) => this.sign(account, selected, outputs, fee, owned, progress, ctx.keyring),
    };
  }

  private async sign(
    account: BitcoinAccount,
    inputs: Array<{ txid: Uint8Array; index: number; sequence: number; witnessUtxo: { script: Uint8Array; amount: bigint } }>,
    outputs: Array<{ address: string; amount: bigint }>,
    fee: bigint,
    owned: Map<string, { chain: BitcoinChain; index: number }>,
    progress: (message: string) => void,
    _keyring: KeyRing,
  ): Promise<TransferResult> {
    progress("Signing…");
    const tx = new Transaction();
    for (const input of inputs) tx.addInput(input);
    for (const output of outputs) tx.addOutputAddress(output.address, output.amount, NETWORK);
    for (let index = 0; index < tx.inputsLength; index++) {
      const input = tx.getInput(index);
      const key = `${hex.encode(input.txid!)}:${input.index}`;
      const source = owned.get(key);
      if (!source) throw new Error("Input not owned by this account");
      tx.signIdx(account.privateKeyAt(source.chain, source.index), index);
    }
    tx.finalize();
    if (tx.fee !== fee) throw new Error(`Fee mismatch after signing (${tx.fee} vs ${fee}); nothing was sent`);
    const raw = tx.hex;
    const id = tx.id;

    // A Bitcoin Core node checks the exact transaction first, when one is available. A refusal here sends nothing.
    const checker = this.pool.usable("testmempoolaccept", "testmempoolaccept")[0];
    if (checker) {
      progress("Validating with a Bitcoin node…");
      const verdict = await this.pool
        .attempt(checker, (endpoint, signal) => core(endpoint, "testmempoolaccept", [[raw]], signal), { op: "testmempoolaccept" })
        .then((value) => (Array.isArray(value) ? (value[0] as { allowed?: boolean; "reject-reason"?: string }) : undefined))
        .catch(() => undefined);
      if (verdict && verdict.allowed === false && !ALREADY_KNOWN.test(verdict["reject-reason"] ?? "")) {
        throw new AppError(`A Bitcoin node rejected the transaction: ${verdict["reject-reason"] ?? "unknown reason"}`, "Nothing was sent.");
      }
    }

    progress("Broadcasting…");
    const results = await this.pool.runMany((endpoint, signal) => api.broadcast(endpoint, raw, signal), { count: 3, capability: "broadcast", op: "broadcast", what: "broadcasting" });
    const accepted = results.some((result) => (result.ok && result.value === id) || (!result.ok && ALREADY_KNOWN.test(describeError(result.error))));
    const refusal = results.find((result) => !result.ok && result.error instanceof ChainError && !ALREADY_KNOWN.test(describeError(result.error)));
    const explorerUrl = this.network.explorerTx(id);
    if (!accepted) {
      if (refusal && !refusal.ok) throw new AppError(`The Bitcoin network refused the transaction: ${describeError(refusal.error)}`, "Nothing was sent.");
      throw new AppError(`No endpoint confirmed receiving the transaction ${id}`, `It may or may not have reached the network. Check ${explorerUrl} before trying again.`);
    }

    progress("Checking that the network sees it…");
    for (let attempt = 0; attempt < 8; attempt++) {
      await sleep(2_500);
      const status = await this.run("tx-status", (endpoint, signal) => api.txStatus(endpoint, id, signal), "checking the transaction").catch(() => undefined);
      if (status?.found) {
        return {
          hash: id,
          explorerUrl,
          status: status.confirmed ? "confirmed" : "pending",
          detail: status.confirmed ? `Confirmed in block ${status.blockHeight?.toLocaleString("en-US") ?? "?"}` : "In the mempool. The first confirmation usually takes 10–30 minutes.",
          feePaid: fee,
        };
      }
    }
    return { hash: id, explorerUrl, status: "pending", detail: "Broadcast. It can take a moment to show up in explorers.", feePaid: fee };
  }
}
