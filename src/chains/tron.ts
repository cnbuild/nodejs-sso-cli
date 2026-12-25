import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, hexToBytes, type Hex } from "viem";
import type { Settings } from "../config/env.js";
import type { AssetConfig, TronNetwork } from "../config/networks.js";
import { formatAmount } from "../core/amount.js";
import { AppError, ChainError, EndpointError, WrongChainError, describeError } from "../core/errors.js";
import { assertHttpOk, httpRequest, mapLimit, sleep } from "../core/http.js";
import { endpointKindFromMessage } from "../core/jsonrpc.js";
import { EndpointPool, type Attempt } from "../core/pool.js";
import { tronAddressToHex, type DerivedAccount } from "../wallet/derive.js";
import { amountText, buildEndpoints, nativeMaxAmount, poolWarnings, requireBalance, reserveRaw, wrongNetworkHint } from "./common.js";
import type { ChainAdapter, ChainEndpoint, Holding, NetworkHealth, PlanContext, TransferIntent, TransferPlan, TransferResult } from "./types.js";

type Json = Record<string, unknown>;

interface ChainParameters {
  bandwidthPrice: bigint;
  energyPrice: bigint;
  createAccountFee: bigint;
  createAccountInSystemFee: bigint;
  maxFeeLimit: bigint;
}

interface AccountState {
  exists: boolean;
  isContract: boolean;
  balance: bigint;
}

interface Resources {
  freeBandwidth: bigint;
  stakedBandwidth: bigint;
  energy: bigint;
}

interface RefBlock {
  ref_block_bytes: string;
  ref_block_hash: string;
  expiration: number;
  timestamp: number;
}

/** TRON transactions are a few hundred bytes; signature, result field and framing add this much bandwidth. */
const BANDWIDTH_OVERHEAD = 134;
const EXPIRATION_MS = 90_000;
const TRANSFER_SELECTOR = "a9059cbb";
/** Broadcast refusals that come from the node's own state, not the transaction. */
const NODE_TROUBLE = new Set(["SERVER_BUSY", "NO_CONNECTION", "NOT_ENOUGH_EFFECTIVE_CONNECTION", "BLOCK_UNSOLIDIFIED"]);

function int(value: unknown): bigint {
  if (value === undefined || value === null) return 0n;
  if (typeof value === "number" && Number.isSafeInteger(value)) return BigInt(value);
  if (typeof value === "string" && /^\d+$/.test(value)) return BigInt(value);
  throw new EndpointError("malformed number in the answer", "bad-response");
}

/** TRON nodes hex-encode most messages. */
function decodeMessage(value: unknown): string {
  if (typeof value !== "string") return "";
  if (/^([0-9a-fA-F]{2})+$/.test(value)) {
    const text = Buffer.from(value, "hex").toString("utf8");
    if (/^[\x20-\x7e\s]+$/.test(text)) return text;
  }
  return value;
}

/** POSTs to one TRON HTTP API endpoint (`/wallet/...`). */
export async function tronPost(endpoint: ChainEndpoint, path: string, body: unknown, signal: AbortSignal): Promise<Json> {
  const response = await httpRequest(`${endpoint.url}/${path}`, { method: "POST", body: body ?? {}, headers: endpoint.headers, timeoutMs: 30_000, signal });
  assertHttpOk(response);
  const json = response.json;
  if (!json || typeof json !== "object" || Array.isArray(json)) throw new EndpointError("the answer isn't a JSON object", "bad-response");
  const error = (json as Json).Error;
  if (typeof error === "string") throw new EndpointError(error.slice(0, 200), endpointKindFromMessage(error));
  return json as Json;
}

function param(hex41: string): string {
  return hex41.slice(2).padStart(64, "0");
}

export class TronAdapter implements ChainAdapter {
  readonly pool: EndpointPool<ChainEndpoint>;
  private parameters?: Promise<ChainParameters>;

  constructor(
    readonly network: TronNetwork,
    settings: Settings,
  ) {
    this.pool = new EndpointPool<ChainEndpoint>({
      name: network.name,
      endpoints: buildEndpoints(network, settings),
      preferCustom: settings.preferCustomRpc,
      maxLag: network.maxLag,
      maxBlockAgeSec: network.maxBlockAgeSec,
      identify: async (endpoint, signal) => {
        const block = await tronPost(endpoint, "wallet/getblock", { id_or_num: "0", detail: false }, signal);
        const header = (block.block_header as { raw_data?: { number?: unknown } } | undefined)?.raw_data;
        if (typeof block.blockID !== "string" || !header) throw new EndpointError("no genesis block in the answer", "bad-response");
        if (int(header.number) !== 0n) throw new EndpointError("didn't return block 0 when asked for it", "unsupported");
        if (block.blockID !== network.genesisBlockId) throw new WrongChainError(`genesis block ${block.blockID.slice(0, 18)}… isn't TRON mainnet's`);
      },
      probe: async (endpoint, signal) => {
        const block = await tronPost(endpoint, "wallet/getblock", { detail: false }, signal);
        const raw = (block.block_header as { raw_data?: { number?: unknown; timestamp?: unknown } } | undefined)?.raw_data;
        if (!raw) throw new EndpointError("no block header in the answer", "bad-response");
        return { height: Number(int(raw.number)), time: Math.floor(Number(int(raw.timestamp)) / 1000) };
      },
    });
  }

  async health(mode: "quorum" | "all"): Promise<NetworkHealth> {
    await this.pool.refresh(mode);
    const report = this.pool.report();
    return { network: this.network, report, warnings: poolWarnings(report), notes: [] };
  }

  normalizeAddress(input: string): string {
    const text = input.trim();
    if (!/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(text) || !tronAddressToHex(text)) {
      throw new AppError("That isn't a valid TRON address", /^T/.test(text) ? "The checksum doesn't match: check for a typo." : wrongNetworkHint(text, this.network));
    }
    return text;
  }

  private post<T>(path: string, body: unknown, parse: (json: Json) => T, what?: string): Promise<T> {
    return this.pool.run(async (endpoint, signal) => parse(await tronPost(endpoint, path, body, signal)), { op: path, what });
  }

  private account(address: string): Promise<AccountState> {
    return this.post("wallet/getaccount", { address, visible: true }, (json) => ({
      exists: typeof json.address === "string" || json.create_time !== undefined,
      isContract: json.type === "Contract",
      balance: int(json.balance),
    }), "reading the account");
  }

  private resources(address: string): Promise<Resources> {
    return this.post("wallet/getaccountresource", { address, visible: true }, (json) => {
      const positive = (value: bigint) => (value > 0n ? value : 0n);
      return {
        freeBandwidth: positive(int(json.freeNetLimit) - int(json.freeNetUsed)),
        stakedBandwidth: positive(int(json.NetLimit) - int(json.NetUsed)),
        energy: positive(int(json.EnergyLimit) - int(json.EnergyUsed)),
      };
    }, "reading bandwidth and energy");
  }

  private chainParameters(): Promise<ChainParameters> {
    this.parameters ??= this.pool
      .run(
        async (endpoint, signal) => {
          let json: Json;
          try {
            json = await tronPost(endpoint, "wallet/getchainparameters", {}, signal);
          } catch (error) {
            // Some providers only serve this read with GET.
            const response = await httpRequest(`${endpoint.url}/wallet/getchainparameters`, { timeoutMs: 20_000, signal, headers: endpoint.headers });
            assertHttpOk(response);
            if (!response.json || typeof response.json !== "object") throw error;
            json = response.json as Json;
          }
          const list = json.chainParameter;
          if (!Array.isArray(list)) throw new EndpointError("no chain parameters in the answer", "bad-response");
          const value = (key: string, fallback: bigint) => {
            const entry = list.find((item: { key?: unknown }) => item?.key === key) as { value?: unknown } | undefined;
            return entry?.value === undefined ? fallback : int(entry.value);
          };
          return {
            bandwidthPrice: value("getTransactionFee", 1_000n),
            energyPrice: value("getEnergyFee", 100n),
            createAccountFee: value("getCreateAccountFee", 100_000n),
            createAccountInSystemFee: value("getCreateNewAccountFeeInSystemContract", 1_000_000n),
            maxFeeLimit: value("getMaxFeeLimit", 15_000_000_000n),
          };
        },
        { op: "wallet/getchainparameters", what: "reading network fee parameters" },
      )
      .catch((error: unknown) => {
        this.parameters = undefined;
        throw error;
      });
    return this.parameters;
  }

  private tokenBalance(token: AssetConfig, owner: string): Promise<bigint> {
    const ownerHex = tronAddressToHex(owner)!;
    return this.post(
      "wallet/triggerconstantcontract",
      { owner_address: owner, contract_address: token.address, function_selector: "balanceOf(address)", parameter: param(ownerHex), visible: true },
      (json) => {
        const result = (json.constant_result as unknown[] | undefined)?.[0];
        if (typeof result !== "string" || !/^[0-9a-fA-F]{64}$/.test(result)) throw new EndpointError("malformed balanceOf answer", "bad-response");
        return BigInt(`0x${result}`);
      },
      "reading the token balance",
    );
  }

  async balances(accounts: DerivedAccount[]): Promise<Holding[]> {
    const rows = await mapLimit(accounts, 4, async (account) => {
      const [state, ...tokens] = await Promise.all([this.account(account.address), ...this.network.tokens.map((token) => this.tokenBalance(token, account.address))]);
      return [
        { account, asset: this.network.native, raw: state.balance },
        ...this.network.tokens.map((token, index) => ({ account, asset: token, raw: tokens[index]! })),
      ];
    });
    return rows.flat();
  }

  /** Dry-runs a token transfer on a node. Returns the energy it used; throws if it would revert. */
  private simulate(from: string, token: AssetConfig, data: string, symbol: string): Promise<bigint> {
    return this.post(
      "wallet/triggerconstantcontract",
      { owner_address: from, contract_address: token.address, function_selector: "transfer(address,uint256)", parameter: data, visible: true },
      (json) => {
        const result = json.result as { result?: boolean; message?: unknown } | undefined;
        const ret = ((json.transaction as { ret?: Array<{ ret?: string }> } | undefined)?.ret ?? [])[0]?.ret;
        if (!result) throw new EndpointError("no simulation result in the answer", "bad-response");
        const message = decodeMessage(result.message);
        if (result.result !== true || ret === "FAILED" || ret === "REVERT" || message) {
          // A node-side problem reads differently from a contract revert.
          if (/REVERT|revert/.test(message) || ret === "FAILED" || ret === "REVERT") {
            throw new ChainError(`The ${symbol} contract would reject this transfer${message && !/^REVERT opcode executed$/.test(message) ? `: ${message}` : ""}`);
          }
          throw new EndpointError(message || "simulation failed", endpointKindFromMessage(message));
        }
        // TRON's USDT returns false from transfer() even when it works, so the return value isn't checked.
        return int(json.energy_used);
      },
      "simulating the transfer",
    );
  }

  private refBlock(): Promise<RefBlock> {
    return this.post("wallet/getblock", { detail: false }, (json) => {
      const raw = (json.block_header as { raw_data?: { number?: unknown; timestamp?: unknown } } | undefined)?.raw_data;
      if (typeof json.blockID !== "string" || !/^[0-9a-f]{64}$/.test(json.blockID) || !raw) throw new EndpointError("malformed block", "bad-response");
      const number = Number(int(raw.number));
      const timestamp = Number(int(raw.timestamp));
      return {
        ref_block_bytes: number.toString(16).slice(-4).padStart(4, "0"),
        ref_block_hash: json.blockID.slice(16, 32),
        expiration: timestamp + EXPIRATION_MS,
        timestamp: Date.now(),
      };
    }, "reading the latest block");
  }

  /** Builds an unsigned transaction offline. TronWeb only encodes here: the reference block is supplied, so it never contacts its host. */
  private async build(
    request: { token?: AssetConfig; from: string; to: string; amount: bigint; feeLimit: bigint },
    reference: RefBlock,
  ): Promise<BuiltTransaction> {
    const { TronWeb } = await import("tronweb");
    const tronWeb = new TronWeb({ fullHost: "http://127.0.0.1:9" });
    if (request.token) {
      const wrapper = await tronWeb.transactionBuilder.triggerSmartContract(
        request.token.address!,
        "transfer(address,uint256)",
        { feeLimit: Number(request.feeLimit), callValue: 0, txLocal: true, blockHeader: reference } as never,
        [
          { type: "address", value: request.to },
          { type: "uint256", value: request.amount.toString() },
        ],
        request.from,
      );
      return wrapper.transaction as unknown as BuiltTransaction;
    }
    if (!Number.isSafeInteger(Number(request.amount))) throw new AppError("The amount is too large for a TRX transfer");
    return (await tronWeb.transactionBuilder.sendTrx(request.to, Number(request.amount), request.from, { blockHeader: reference } as never)) as unknown as BuiltTransaction;
  }

  async plan(intent: TransferIntent, ctx: PlanContext): Promise<TransferPlan> {
    const network = this.network;
    const native = network.native;
    const asset = intent.asset;
    const token = asset.address ? asset : undefined;
    const from = intent.account.address;
    const to = this.normalizeAddress(intent.to);
    const fromHex = tronAddressToHex(from)!;
    const toHex = tronAddressToHex(to)!;
    const isMax = intent.amount === "max";
    const warnings: string[] = [];
    if (token && to === token.address) throw new AppError(`That's the ${asset.symbol} contract itself: tokens sent to it are lost`);
    if (to === from) {
      if (!token) throw new AppError("TRON doesn't allow sending TRX to the same account");
      warnings.push("The recipient is the sending account itself");
    }

    const [sender, recipient, resources, parameters, tokenBalance, reference] = await Promise.all([
      this.account(from),
      this.account(to),
      this.resources(from),
      this.chainParameters(),
      token ? this.tokenBalance(token, from) : Promise.resolve(undefined),
      this.refBlock(),
    ]);
    const nativeBalance = sender.balance;
    const assetBalance = tokenBalance ?? nativeBalance;
    if (!sender.exists) throw new AppError(`Account ${intent.account.id} isn't activated on TRON yet`, "A TRON account exists once it has received TRX.");

    // Bandwidth comes from staking or from the daily free allowance, never both: if neither covers the whole
    // transaction, every byte is paid in TRX.
    const bandwidthFee = (bytes: bigint) => (resources.stakedBandwidth >= bytes || resources.freeBandwidth >= bytes ? 0n : bytes * parameters.bandwidthPrice);
    // The signature, result field and framing add this to the raw transaction; 2 bytes spare for a fresher reference block.
    const bytesOf = (tx: BuiltTransaction) => BigInt(tx.raw_data_hex.length / 2 + BANDWIDTH_OVERHEAD + 2);

    let amount: bigint;
    let fee: bigint;
    let reserve: bigint | undefined;
    let feeLimit = 0n;
    const details: Array<{ label: string; value: string }> = [];

    if (token) {
      if (recipient.isContract) warnings.push(`The recipient is a smart contract: make sure it is meant to receive ${asset.symbol}`);
      else if (!recipient.exists) warnings.push(`The recipient account isn't activated yet: it can receive ${asset.symbol}, but needs TRX before it can move it`);
      amount = isMax ? assetBalance : (intent.amount as bigint);
      if (amount <= 0n) throw new AppError(`Account ${intent.account.id} has no ${asset.symbol} on TRON`);
      requireBalance(assetBalance, amount, asset, "to send");
      const energyUsed = await this.simulate(from, token, param(toHex) + amount.toString(16).padStart(64, "0"), asset.symbol);
      // 10 % margin: the energy price of a busy contract like USDT can move between now and execution.
      const energyNeeded = (energyUsed * 110n + 99n) / 100n;
      const energyBurn = energyNeeded > resources.energy ? (energyNeeded - resources.energy) * parameters.energyPrice : 0n;
      // fee_limit caps the energy of the whole call, staked energy included, in sun. Only what's used is charged.
      feeLimit = energyNeeded * parameters.energyPrice * 2n;
      if (feeLimit < 30_000_000n) feeLimit = 30_000_000n;
      if (feeLimit > parameters.maxFeeLimit) feeLimit = parameters.maxFeeLimit;
      const bytes = bytesOf(await this.build({ token, from, to, amount, feeLimit }, reference));
      const bandwidth = bandwidthFee(bytes);
      fee = energyBurn + bandwidth;
      requireBalance(nativeBalance, fee, native, "on TRON for the network fee (energy and bandwidth)");
      details.push(
        { label: "Energy", value: `${energyNeeded.toLocaleString("en-US")} (staked energy available: ${resources.energy.toLocaleString("en-US")})` },
        { label: "Energy fee", value: amountText(energyBurn, native) },
        { label: "Bandwidth", value: `${bytes} bytes, fee ${amountText(bandwidth, native)}` },
        { label: "Fee limit", value: `${formatAmount(feeLimit, native.decimals)} TRX (cap on energy cost; only what's used is charged)` },
      );
    } else {
      if (recipient.isContract) throw new AppError("The recipient is a smart contract; TRON contracts can't receive TRX through a plain transfer");
      if (nativeBalance === 0n) throw new AppError(`Account ${intent.account.id} has no TRX`);
      // Priced on the largest possible encoding (the amount can only shrink).
      const bytes = bytesOf(await this.build({ from, to, amount: isMax ? nativeBalance : (intent.amount as bigint), feeLimit: 0n }, reference));
      if (recipient.exists) {
        fee = bandwidthFee(bytes);
      } else {
        // Activating a new account costs 1 TRX, plus 0.1 TRX unless staked bandwidth covers it (free bandwidth can't).
        fee = parameters.createAccountInSystemFee + (resources.stakedBandwidth >= bytes ? 0n : parameters.createAccountFee);
        warnings.push(`The recipient account isn't activated yet: activating it is part of the fee (${amountText(fee, native)})`);
      }
      if (isMax) {
        reserve = reserveRaw(native, ctx);
        amount = nativeMaxAmount(nativeBalance, fee, reserve, native, ctx);
      } else {
        amount = intent.amount as bigint;
        requireBalance(nativeBalance, amount + fee, native, "for the amount plus the network fee");
      }
      details.push({
        label: "Bandwidth",
        value: `${bytes} bytes; free ${resources.freeBandwidth.toLocaleString("en-US")}, staked ${resources.stakedBandwidth.toLocaleString("en-US")}`,
      });
    }

    return {
      network,
      asset,
      from: intent.account,
      to,
      amount,
      isMax,
      fee,
      feeIsUpperBound: true,
      reserve,
      nativeBalance,
      assetBalance,
      details,
      warnings,
      send: async (progress) => {
        progress("Building the transaction…");
        const fresh = await this.refBlock();
        const unsigned = await this.build({ token, from, to, amount, feeLimit }, fresh);
        verifyBuilt(unsigned, {
          type: token ? "TriggerSmartContract" : "TransferContract",
          owner: fromHex,
          to: toHex,
          amount,
          contract: token ? tronAddressToHex(token.address!) : undefined,
          feeLimit,
          reference: fresh,
        });
        const { TronWeb } = await import("tronweb");
        const signer = new TronWeb({ fullHost: "http://127.0.0.1:9" });
        const signed = (await signer.trx.sign(unsigned as never, ctx.keyring.tronPrivateKeyHex(intent.account.index).slice(2))) as unknown as BuiltTransaction;
        if (signed.txID !== unsigned.txID || !signed.signature?.length) throw new Error("Signing changed the transaction or produced no signature");
        progress("Broadcasting…");
        await this.broadcast(signed);
        progress(`Broadcast ${signed.txID}. Waiting for it to be included…`);
        return this.follow(signed.txID, signed, fresh.expiration);
      },
    };
  }

  private broadcastTo(signed: BuiltTransaction) {
    return async (endpoint: ChainEndpoint, signal: AbortSignal) => {
      const json = await tronPost(endpoint, "wallet/broadcasttransaction", signed, signal);
      if (json.result === true) return "accepted" as const;
      const code = String(json.code ?? "");
      if (code === "DUP_TRANSACTION_ERROR") return "accepted" as const;
      const message = decodeMessage(json.message);
      if (!code || NODE_TROUBLE.has(code)) throw new EndpointError(`${code || "broadcast failed"}${message ? `: ${message}` : ""}`, "node");
      throw new ChainError(`${code}${message ? `: ${message}` : ""}`, code);
    };
  }

  private async broadcast(signed: BuiltTransaction): Promise<void> {
    const options = { op: "wallet/broadcasttransaction", timeoutMs: 20_000, what: "broadcasting" };
    const verdict = (results: Attempt<"accepted", ChainEndpoint>[]) => ({
      accepted: results.some((result) => result.ok),
      refusal: results.find((result) => !result.ok && result.error instanceof ChainError),
    });
    const first = await this.pool.runMany(this.broadcastTo(signed), { ...options, count: 3 });
    let { accepted, refusal } = verdict(first);
    if (!accepted && !refusal) {
      const tried = new Set(first.map((result) => result.endpoint));
      for (const endpoint of this.pool.usable(undefined, options.op)) {
        if (tried.has(endpoint)) continue;
        try {
          await this.pool.attempt(endpoint, this.broadcastTo(signed), options);
          accepted = true;
        } catch (error) {
          if (error instanceof ChainError) refusal = { endpoint, ok: false, error };
        }
        if (accepted || refusal) break;
      }
    }
    if (accepted) return;
    if (refusal && !refusal.ok) throw new AppError(`TRON refused the transaction: ${describeError(refusal.error)}`, "Nothing was sent.");
    throw new AppError(
      `No endpoint confirmed receiving the transaction ${signed.txID}`,
      `It may or may not have reached the network. Check ${this.network.explorerTx(signed.txID)} before trying again (it expires within ${EXPIRATION_MS / 1000}s).`,
    );
  }

  private async follow(txId: string, signed: BuiltTransaction, expiration: number): Promise<TransferResult> {
    const explorerUrl = this.network.explorerTx(txId);
    const deadline = Math.max(Date.now() + this.network.confirmTimeoutSec * 1000, expiration + 20_000);
    let lastBroadcast = Date.now();
    while (Date.now() < deadline) {
      await sleep(3_000);
      const info = await this.post("wallet/gettransactioninfobyid", { value: txId }, (json) => json, "checking the transaction").catch(() => undefined);
      if (info && info.id === txId && info.blockNumber !== undefined) {
        const receipt = (info.receipt ?? {}) as { result?: string };
        const failed = info.result === "FAILED" || (receipt.result !== undefined && receipt.result !== "SUCCESS");
        const block = `block ${Number(int(info.blockNumber)).toLocaleString("en-US")}`;
        const feePaid = int(info.fee);
        if (failed) {
          const reason = decodeMessage(info.resMessage) || receipt.result || "failed";
          return { hash: txId, explorerUrl, status: "failed", detail: `Included in ${block} but failed (${reason}): nothing was transferred`, feePaid };
        }
        return { hash: txId, explorerUrl, status: "confirmed", detail: `Included in ${block}`, feePaid };
      }
      if (Date.now() > expiration + 15_000) {
        // Past its expiration and nowhere to be found: it can no longer execute.
        const known = await this.post("wallet/gettransactionbyid", { value: txId }, (json) => json.txID === txId, "checking the transaction").catch(() => true);
        if (!known) return { hash: txId, explorerUrl, status: "expired", detail: "The transaction expired without being included: nothing was sent, it's safe to try again" };
      } else if (Date.now() - lastBroadcast > 20_000) {
        lastBroadcast = Date.now();
        await this.pool.runMany(this.broadcastTo(signed), { count: 2, op: "wallet/broadcasttransaction" }).catch(() => undefined);
      }
    }
    return { hash: txId, explorerUrl, status: "pending", detail: "Broadcast, not yet included: follow it in the explorer" };
  }
}

interface BuiltTransaction {
  txID: string;
  raw_data_hex: string;
  raw_data: {
    contract: Array<{ type: string; parameter: { value: Record<string, unknown> } }>;
    ref_block_bytes: string;
    ref_block_hash: string;
    expiration: number;
    fee_limit?: number;
  };
  signature?: string[];
}

/** Checks the transaction TronWeb built against what was asked, before anything is signed. */
function verifyBuilt(
  tx: BuiltTransaction,
  expected: { type: string; owner: string; to: string; amount: bigint; contract?: string; feeLimit: bigint; reference: RefBlock },
): void {
  const fail = (what: string) => {
    throw new Error(`The built TRON transaction doesn't match the request (${what}); nothing was signed`);
  };
  if (bytesToHex(sha256(hexToBytes(`0x${tx.raw_data_hex}` as Hex))).slice(2) !== tx.txID) fail("transaction ID");
  const contract = tx.raw_data.contract;
  if (contract.length !== 1 || contract[0]!.type !== expected.type) fail("contract type");
  const value = contract[0]!.parameter.value;
  if (String(value.owner_address).toLowerCase() !== expected.owner) fail("sender");
  if (tx.raw_data.ref_block_bytes !== expected.reference.ref_block_bytes || tx.raw_data.ref_block_hash !== expected.reference.ref_block_hash) fail("reference block");
  if (tx.raw_data.expiration !== expected.reference.expiration) fail("expiration");
  if (expected.type === "TransferContract") {
    if (String(value.to_address).toLowerCase() !== expected.to) fail("recipient");
    if (BigInt(String(value.amount)) !== expected.amount) fail("amount");
  } else {
    if (String(value.contract_address).toLowerCase() !== expected.contract) fail("token contract");
    const data = `${TRANSFER_SELECTOR}${param(expected.to)}${expected.amount.toString(16).padStart(64, "0")}`;
    if (String(value.data).toLowerCase() !== data) fail("call data");
    if (BigInt(tx.raw_data.fee_limit ?? 0) !== expected.feeLimit) fail("fee limit");
    if (value.call_value !== undefined && BigInt(String(value.call_value)) !== 0n) fail("call value");
  }
}
