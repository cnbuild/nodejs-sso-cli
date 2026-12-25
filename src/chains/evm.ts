import {
  decodeErrorResult,
  decodeFunctionResult,
  encodeFunctionData,
  erc20Abi,
  formatGwei,
  getAddress,
  hexToBigInt,
  isAddress,
  keccak256,
  serializeTransaction,
  toHex,
  zeroAddress,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { Settings } from "../config/env.js";
import type { AssetConfig, EvmNetwork } from "../config/networks.js";
import { AppError, ChainError, EndpointError, WrongChainError, describeError } from "../core/errors.js";
import { sleep } from "../core/http.js";
import { endpointKindFromMessage, postJsonRpc, type JsonRpcError } from "../core/jsonrpc.js";
import { EndpointPool, type Attempt } from "../core/pool.js";
import type { DerivedAccount } from "../wallet/derive.js";
import { amountText, buildEndpoints, nativeMaxAmount, poolWarnings, requireBalance, reserveRaw, wrongNetworkHint } from "./common.js";
import type { ChainAdapter, ChainEndpoint, Holding, NetworkHealth, PlanContext, TransferIntent, TransferPlan, TransferResult } from "./types.js";

const MULTICALL3: Address = "0xcA11bde05977b3631167028862bE2a173976CA11";
/** OP Stack predeploy that prices the L1 data fee. */
const GAS_PRICE_ORACLE: Address = "0x420000000000000000000000000000000000000F";

const multicallAbi = [
  {
    type: "function",
    name: "aggregate3",
    stateMutability: "payable",
    inputs: [
      {
        name: "calls",
        type: "tuple[]",
        components: [
          { name: "target", type: "address" },
          { name: "allowFailure", type: "bool" },
          { name: "callData", type: "bytes" },
        ],
      },
    ],
    outputs: [
      {
        name: "returnData",
        type: "tuple[]",
        components: [
          { name: "success", type: "bool" },
          { name: "returnData", type: "bytes" },
        ],
      },
    ],
  },
  { type: "function", name: "getEthBalance", stateMutability: "view", inputs: [{ name: "addr", type: "address" }], outputs: [{ name: "balance", type: "uint256" }] },
] as const;

const gasPriceOracleAbi = [
  { type: "function", name: "getL1Fee", stateMutability: "view", inputs: [{ name: "_data", type: "bytes" }], outputs: [{ name: "", type: "uint256" }] },
  { type: "function", name: "getOperatorFee", stateMutability: "view", inputs: [{ name: "_gasUsed", type: "uint256" }], outputs: [{ name: "", type: "uint256" }] },
] as const;

/** Errors every honest node gives for the same request: retrying elsewhere would not help. */
const DETERMINISTIC =
  /revert|insufficient funds|insufficient balance|nonce too (low|high)|already known|known transaction|already imported|replacement transaction|underpriced|intrinsic gas|gas required exceeds|exceeds block gas limit|max fee per gas less than|max priority fee per gas higher|tip above fee cap|fee cap|invalid sender|invalid signature|invalid chain ?id|out of gas|invalid opcode|transfer amount exceeds|blacklist|exceeds the configured cap|nonce has already been used|tx already exists/i;
const ALREADY_KNOWN = /already known|known transaction|already imported|already exists|already in (the )?mempool|tx already exists/i;
const HEX_RESULT_METHODS = new Set([
  "eth_chainId",
  "eth_blockNumber",
  "eth_getBalance",
  "eth_call",
  "eth_estimateGas",
  "eth_gasPrice",
  "eth_getTransactionCount",
  "eth_getCode",
  "eth_sendRawTransaction",
]);

type FeeQuote = { type: "eip1559"; baseFee: bigint; maxPriorityFeePerGas: bigint; maxFeePerGas: bigint } | { type: "legacy"; gasPrice: bigint };

interface Receipt {
  status?: Hex;
  blockNumber?: Hex;
  gasUsed?: Hex;
  effectiveGasPrice?: Hex;
  l1Fee?: Hex;
}

function classifyRpcError(error: JsonRpcError): Error {
  const message = typeof error.message === "string" && error.message ? error.message : `JSON-RPC error ${error.code}`;
  if (error.code === 3 || DETERMINISTIC.test(message)) return new ChainError(message, error.code, error.data);
  return new EndpointError(message, endpointKindFromMessage(message));
}

/** One JSON-RPC call to one EVM endpoint, with the result checked for the expected shape. */
export async function evmCall(endpoint: ChainEndpoint, method: string, params: unknown[], signal: AbortSignal): Promise<unknown> {
  const envelope = await postJsonRpc(endpoint, method, params, signal);
  if (envelope.error) throw classifyRpcError(envelope.error);
  if (!("result" in envelope)) throw new EndpointError("JSON-RPC answer without a result", "bad-response");
  const { result } = envelope;
  if (HEX_RESULT_METHODS.has(method) && (typeof result !== "string" || !/^0x[0-9a-fA-F]*$/.test(result))) {
    throw new EndpointError(`malformed ${method} result`, "bad-response");
  }
  return result;
}

function quantity(value: unknown): bigint {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]+$/.test(value)) throw new EndpointError("malformed number in the answer", "bad-response");
  return hexToBigInt(value as Hex);
}

function uint256(value: unknown): bigint {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(value)) throw new EndpointError("malformed uint256 in the answer", "bad-response");
  return hexToBigInt(value as Hex);
}

function minOf(values: bigint[]): bigint {
  return values.reduce((a, b) => (a < b ? a : b));
}

export function revertReason(error: unknown): string | undefined {
  if (!(error instanceof ChainError)) return undefined;
  const raw = typeof error.data === "string" ? error.data : (error.data as { data?: unknown } | undefined)?.data;
  if (typeof raw === "string" && /^0x[0-9a-fA-F]{8,}$/.test(raw)) {
    try {
      const decoded = decodeErrorResult({ abi: erc20Abi, data: raw as Hex });
      const reason = decoded.args?.[0];
      if (reason !== undefined) return String(reason);
      return decoded.errorName;
    } catch {
      // Unknown custom error: fall back to the node's message.
    }
  }
  const match = /execution reverted:?\s*(.*)/i.exec(error.message);
  return match?.[1]?.trim() || undefined;
}

/** Turns a node refusal into a sentence a person can act on. */
function explain(error: unknown, network: EvmNetwork, asset: AssetConfig): unknown {
  if (!(error instanceof ChainError)) return error;
  const message = error.message;
  if (/insufficient funds|insufficient balance/i.test(message)) {
    return new AppError(`Not enough ${network.native.symbol} on ${network.name} to pay for this transaction and its gas`);
  }
  if (/revert|transfer amount exceeds|blacklist/i.test(message) || error.code === 3) {
    const reason = revertReason(error);
    return new AppError(`The ${asset.symbol} contract would reject this transfer${reason ? `: ${reason}` : ""}`, "Nothing was sent.");
  }
  if (/nonce too low|nonce has already been used/i.test(message)) {
    return new AppError("The account sent another transaction in the meantime", "Run the transfer again to use fresh account data.");
  }
  if (/underpriced|fee cap|max fee per gas less than/i.test(message)) {
    return new AppError(`The network wants a higher fee right now (${message})`, "Run the transfer again to get a fresh fee quote.");
  }
  return new AppError(`${network.name} refused the transaction: ${message}`);
}

export class EvmAdapter implements ChainAdapter {
  readonly pool: EndpointPool<ChainEndpoint>;

  constructor(
    readonly network: EvmNetwork,
    settings: Settings,
  ) {
    this.pool = new EndpointPool<ChainEndpoint>({
      name: network.name,
      endpoints: buildEndpoints(network, settings),
      preferCustom: settings.preferCustomRpc,
      maxLag: network.maxLag,
      maxBlockAgeSec: network.maxBlockAgeSec,
      identify: async (endpoint, signal) => {
        const chainId = Number(quantity(await evmCall(endpoint, "eth_chainId", [], signal)));
        if (chainId !== network.chainId) throw new WrongChainError(`serves chain ID ${chainId}, not ${network.name} (${network.chainId})`);
      },
      probe: async (endpoint, signal) => {
        const block = (await evmCall(endpoint, "eth_getBlockByNumber", ["latest", false], signal)) as { number?: unknown; timestamp?: unknown } | null;
        if (!block) throw new EndpointError("no latest block", "bad-response");
        return { height: Number(quantity(block.number)), time: Number(quantity(block.timestamp)) };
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
    if (!/^0x[0-9a-fA-F]{40}$/.test(text)) throw new AppError(`That isn't a valid ${this.network.name} address`, wrongNetworkHint(text, this.network));
    const body = text.slice(2);
    if (/[a-f]/.test(body) && /[A-F]/.test(body) && !isAddress(text, { strict: true })) {
      throw new AppError("The address checksum doesn't match, so it probably has a typo", "Copy the address again from where you got it.");
    }
    const address = getAddress(text);
    if (address === zeroAddress) throw new AppError("That's the zero address: anything sent there is destroyed");
    return address;
  }

  /** One read with failover. `parse` runs inside the pool, so a malformed answer moves on to the next endpoint. */
  private call<T>(method: string, params: unknown[], parse: (value: unknown) => T, what?: string): Promise<T> {
    return this.pool.run(async (endpoint, signal) => parse(await evmCall(endpoint, method, params, signal)), { op: method, what });
  }

  /** Reads a value from two independent endpoints and keeps the lower one, so a stale or wrong answer can't inflate it. */
  private async crossCheckedMin(method: string, params: unknown[], parse: (value: unknown) => bigint, what: string): Promise<bigint> {
    const results = await this.pool.runMany(async (endpoint, signal) => parse(await evmCall(endpoint, method, params, signal)), { count: 2, op: method, what });
    const values = results.flatMap((result) => (result.ok ? [result.value] : []));
    const refusal = results.find((result) => !result.ok && result.error instanceof ChainError);
    if (refusal && !refusal.ok) throw refusal.error;
    return values.length ? minOf(values) : this.call(method, params, parse, what);
  }

  async balances(accounts: DerivedAccount[]): Promise<Holding[]> {
    const entries: Array<{ account: DerivedAccount; asset: AssetConfig; target: Address; callData: Hex }> = [];
    for (const account of accounts) {
      const owner = getAddress(account.address);
      entries.push({
        account,
        asset: this.network.native,
        target: MULTICALL3,
        callData: encodeFunctionData({ abi: multicallAbi, functionName: "getEthBalance", args: [owner] }),
      });
      for (const token of this.network.tokens) {
        entries.push({
          account,
          asset: token,
          target: getAddress(token.address!),
          callData: encodeFunctionData({ abi: erc20Abi, functionName: "balanceOf", args: [owner] }),
        });
      }
    }
    const holdings: Holding[] = [];
    // Multicall3 reads every balance in one eth_call; batches keep each call small.
    for (let start = 0; start < entries.length; start += 120) {
      const batch = entries.slice(start, start + 120);
      const data = encodeFunctionData({
        abi: multicallAbi,
        functionName: "aggregate3",
        args: [batch.map((entry) => ({ target: entry.target, allowFailure: true, callData: entry.callData }))],
      });
      const values = await this.call(
        "eth_call",
        [{ to: MULTICALL3, data }, "latest"],
        (result) => {
          const decoded = decodeFunctionResult({ abi: multicallAbi, functionName: "aggregate3", data: result as Hex });
          if (decoded.length !== batch.length) throw new EndpointError("multicall answer has the wrong length", "bad-response");
          return decoded.map((item) => {
            if (!item.success || item.returnData.length !== 66) throw new EndpointError("a balance call failed inside multicall", "bad-response");
            return hexToBigInt(item.returnData);
          });
        },
        "reading balances",
      );
      batch.forEach((entry, index) => holdings.push({ account: entry.account, asset: entry.asset, raw: values[index]! }));
    }
    return holdings;
  }

  private async feeQuote(): Promise<FeeQuote> {
    const policy = this.network.fees;
    if (policy.type === "legacy") {
      const quoted = await this.call("eth_gasPrice", [], quantity, "reading the gas price");
      const gasPrice = quoted > (policy.minGasPrice ?? 0n) ? quoted : (policy.minGasPrice ?? 0n);
      this.assertSaneFee(gasPrice);
      return { type: "legacy", gasPrice };
    }
    const history = await this.call(
      "eth_feeHistory",
      ["0xa", "latest", [50]],
      (value) => {
        const result = value as { baseFeePerGas?: unknown[]; reward?: unknown[][] };
        if (!Array.isArray(result?.baseFeePerGas) || !result.baseFeePerGas.length) throw new EndpointError("malformed fee history", "bad-response");
        return {
          // The last entry is the base fee of the next block.
          nextBaseFee: quantity(result.baseFeePerGas.at(-1)),
          rewards: (result.reward ?? []).map((entry) => quantity(entry?.[0] ?? "0x0")).filter((reward) => reward > 0n),
        };
      },
      "reading gas fees",
    );
    const sorted = [...history.rewards].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    let tip = sorted.length ? sorted[Math.floor(sorted.length / 2)]! : policy.minPriorityFee;
    if (tip < policy.minPriorityFee) tip = policy.minPriorityFee;
    if (tip > policy.maxPriorityFee) tip = policy.maxPriorityFee;
    // Twice the base fee survives several full blocks in a row; unused fee is never charged.
    const maxFeePerGas = history.nextBaseFee * 2n + tip;
    this.assertSaneFee(maxFeePerGas);
    return { type: "eip1559", baseFee: history.nextBaseFee, maxPriorityFeePerGas: tip, maxFeePerGas };
  }

  private assertSaneFee(perGas: bigint): void {
    if (perGas > this.network.fees.maxFeePerGasCap) {
      throw new AppError(
        `The gas price quoted for ${this.network.name} (${formatGwei(perGas)} gwei) is above the safety limit of ${formatGwei(this.network.fees.maxFeePerGasCap)} gwei`,
        "This usually means extreme congestion or a misbehaving endpoint. Nothing was sent; try again later.",
      );
    }
  }

  private async nonces(address: Address): Promise<{ pending: number; latest: number }> {
    const [pending, latest] = await Promise.all([
      this.pool.runMany(async (endpoint, signal) => Number(quantity(await evmCall(endpoint, "eth_getTransactionCount", [address, "pending"], signal))), {
        count: 3,
        op: "eth_getTransactionCount",
        what: "reading the account nonce",
      }),
      this.call("eth_getTransactionCount", [address, "latest"], (value) => Number(quantity(value)), "reading the account nonce"),
    ]);
    const values = pending.flatMap((result) => (result.ok ? [result.value] : []));
    if (!values.length) values.push(await this.call("eth_getTransactionCount", [address, "pending"], (value) => Number(quantity(value))));
    // The highest pending nonce: a transaction still waiting in one node's mempool must not be replaced by accident.
    return { pending: Math.max(latest, ...values), latest };
  }

  private async estimateGas(from: Address, to: Address, value: bigint, data: Hex | undefined, bufferPercent: bigint, asset: AssetConfig): Promise<bigint> {
    try {
      const estimate = await this.call("eth_estimateGas", [{ from, to, value: toHex(value), ...(data ? { data } : {}) }], quantity, "estimating gas");
      return (estimate * bufferPercent + 99n) / 100n;
    } catch (error) {
      throw explain(error, this.network, asset);
    }
  }

  /** Runs the token transfer as a call first: a transfer that would revert is never signed. */
  private async simulateTokenTransfer(from: Address, token: Address, data: Hex, asset: AssetConfig): Promise<void> {
    let result: Hex;
    try {
      result = await this.call("eth_call", [{ from, to: token, data }, "latest"], (value) => value as Hex, "simulating the transfer");
    } catch (error) {
      throw explain(error, this.network, asset);
    }
    // Some tokens (USDT on Ethereum) return nothing; the others return true.
    if (result.length === 66 && hexToBigInt(result) === 0n) throw new AppError(`The ${asset.symbol} contract returned false for this transfer`, "Nothing was sent.");
  }

  /** L1 data fee and operator fee charged on OP Stack chains (Base) on top of gas. */
  private async opStackFees(unsigned: Hex, gas: bigint): Promise<{ l1Fee: bigint; operatorFee: bigint }> {
    const l1Fee = await this.call(
      "eth_call",
      [{ to: GAS_PRICE_ORACLE, data: encodeFunctionData({ abi: gasPriceOracleAbi, functionName: "getL1Fee", args: [unsigned] }) }, "latest"],
      uint256,
      "estimating the L1 data fee",
    );
    let operatorFee = 0n;
    try {
      operatorFee = await this.call(
        "eth_call",
        [{ to: GAS_PRICE_ORACLE, data: encodeFunctionData({ abi: gasPriceOracleAbi, functionName: "getOperatorFee", args: [gas] }) }, "latest"],
        uint256,
      );
    } catch (error) {
      if (!(error instanceof ChainError)) throw error; // Reverts on chains without an operator fee.
    }
    return { l1Fee, operatorFee };
  }

  async plan(intent: TransferIntent, ctx: PlanContext): Promise<TransferPlan> {
    const network = this.network;
    const native = network.native;
    const asset = intent.asset;
    const token = asset.address ? getAddress(asset.address) : undefined;
    const from = getAddress(intent.account.address);
    const to = getAddress(this.normalizeAddress(intent.to));
    const isMax = intent.amount === "max";
    const warnings: string[] = [];
    if (token && to === token) throw new AppError(`That's the ${asset.symbol} contract itself: tokens sent to it are lost`);
    if (to === from) warnings.push("The recipient is the sending account itself");

    const [nativeBalance, tokenBalance, recipientCode, fees, nonce] = await Promise.all([
      this.crossCheckedMin("eth_getBalance", [from, "latest"], quantity, "reading the balance"),
      token
        ? this.crossCheckedMin("eth_call", [{ to: token, data: encodeFunctionData({ abi: erc20Abi, functionName: "balanceOf", args: [from] }) }, "latest"], uint256, "reading the token balance")
        : Promise.resolve(undefined),
      this.call("eth_getCode", [to, "latest"], (value) => value as Hex, "checking the recipient"),
      this.feeQuote(),
      this.nonces(from),
    ]);
    const assetBalance = tokenBalance ?? nativeBalance;
    const recipientIsContract = recipientCode !== "0x";
    if (recipientIsContract) {
      warnings.push(
        recipientCode.toLowerCase().startsWith("0xef0100")
          ? "The recipient is a smart account (EIP-7702)"
          : `The recipient is a smart contract: make sure it is meant to receive ${asset.symbol}`,
      );
    }
    if (nonce.pending > nonce.latest) {
      const count = nonce.pending - nonce.latest;
      warnings.push(`This account has ${count} pending transaction${count > 1 ? "s" : ""}: this one will confirm after ${count > 1 ? "them" : "it"}`);
    }

    // What will be signed: for a token, a call to the token contract; for the native coin, a plain value transfer.
    let amount: bigint;
    let gas: bigint;
    let data: Hex | undefined;
    if (token) {
      amount = isMax ? assetBalance : (intent.amount as bigint);
      if (amount <= 0n) throw new AppError(`Account ${intent.account.id} has no ${asset.symbol} on ${network.name}`);
      requireBalance(assetBalance, amount, asset, "to send");
      data = encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [to, amount] });
      await this.simulateTokenTransfer(from, token, data, asset);
      gas = await this.estimateGas(from, token, 0n, data, 125n, asset);
    } else {
      amount = isMax ? 0n : (intent.amount as bigint);
      if (!isMax) requireBalance(nativeBalance, amount, native, "to send");
      gas =
        network.nativeTransferGas && !recipientIsContract
          ? network.nativeTransferGas
          : await this.estimateGas(from, to, isMax ? 1n : amount, undefined, recipientIsContract ? 130n : 125n, asset);
    }
    const perGas = fees.type === "legacy" ? fees.gasPrice : fees.maxFeePerGas;
    let fee = gas * perGas;

    let l1Budget = 0n;
    if (network.opStack) {
      // Priced on the largest possible encoding of this transaction (the value can only shrink), plus 50 % headroom.
      const unsigned = serializeTransaction({
        chainId: network.chainId,
        type: "eip1559",
        nonce: nonce.pending,
        to: token ?? to,
        value: token ? 0n : nativeBalance,
        data,
        gas,
        maxFeePerGas: perGas,
        maxPriorityFeePerGas: fees.type === "eip1559" ? fees.maxPriorityFeePerGas : 0n,
      });
      const { l1Fee, operatorFee } = await this.opStackFees(unsigned, gas);
      l1Budget = (l1Fee * 3n) / 2n + operatorFee;
      fee += l1Budget;
    }

    let reserve: bigint | undefined;
    if (token) {
      requireBalance(nativeBalance, fee, native, `on ${network.name} for the network fee`);
    } else if (isMax) {
      reserve = reserveRaw(native, ctx);
      amount = nativeMaxAmount(nativeBalance, fee, reserve, native, ctx);
    } else {
      requireBalance(nativeBalance, amount + fee, native, "for the amount plus the network fee");
    }

    const details = [
      { label: "Gas limit", value: gas.toLocaleString("en-US") },
      fees.type === "legacy"
        ? { label: "Gas price", value: `${formatGwei(fees.gasPrice)} gwei` }
        : { label: "Max fee per gas", value: `${formatGwei(fees.maxFeePerGas)} gwei (base ${formatGwei(fees.baseFee)} + tip ${formatGwei(fees.maxPriorityFeePerGas)})` },
      ...(network.opStack ? [{ label: "L1 data fee budget", value: amountText(l1Budget, native) }] : []),
      { label: "Nonce", value: String(nonce.pending) },
    ];

    const request =
      fees.type === "legacy"
        ? ({ chainId: network.chainId, type: "legacy", nonce: nonce.pending, to: token ?? to, value: token ? 0n : amount, data, gas, gasPrice: fees.gasPrice } as const)
        : ({
            chainId: network.chainId,
            type: "eip1559",
            nonce: nonce.pending,
            to: token ?? to,
            value: token ? 0n : amount,
            data,
            gas,
            maxFeePerGas: fees.maxFeePerGas,
            maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
          } as const);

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
      assetBalance: token ? assetBalance : nativeBalance,
      details,
      warnings,
      send: async (progress) => {
        progress("Checking the account again…");
        const now = await this.nonces(from);
        if (now.pending !== nonce.pending) {
          throw new AppError("The account sent another transaction since the review", "Nothing was sent. Run the transfer again to get fresh numbers.");
        }
        const signer = privateKeyToAccount(ctx.keyring.evmPrivateKey(intent.account.index));
        if (signer.address !== from) throw new Error("The derived key doesn't match the account address");
        const signed = await signer.signTransaction(request);
        const hash = keccak256(signed);
        progress("Broadcasting…");
        await this.broadcast(signed, hash, asset);
        progress(`Broadcast ${hash}. Waiting for confirmation…`);
        return this.follow(hash, signed);
      },
    };
  }

  private sendRaw(signed: Hex) {
    return (endpoint: ChainEndpoint, signal: AbortSignal) => evmCall(endpoint, "eth_sendRawTransaction", [signed], signal);
  }

  /** Sends through up to three independent operators; then through the rest one by one if none of them took it. */
  private async broadcast(signed: Hex, hash: Hex, asset: AssetConfig): Promise<void> {
    const options = { op: "eth_sendRawTransaction", timeoutMs: 20_000, what: "broadcasting" };
    const first = await this.pool.runMany(this.sendRaw(signed), { ...options, count: 3 });
    const verdict = (results: Attempt<unknown, ChainEndpoint>[]) => {
      let accepted = false;
      let refusal: unknown;
      for (const result of results) {
        if (result.ok) {
          if (String(result.value).toLowerCase() === hash.toLowerCase()) accepted = true;
          continue;
        }
        if (ALREADY_KNOWN.test(describeError(result.error))) accepted = true;
        else if (result.error instanceof ChainError) refusal ??= result.error;
      }
      return { accepted, refusal };
    };
    let { accepted, refusal } = verdict(first);
    if (!accepted && !refusal) {
      const tried = new Set(first.map((result) => result.endpoint));
      for (const endpoint of this.pool.usable(undefined, options.op)) {
        if (tried.has(endpoint)) continue;
        try {
          const value = await this.pool.attempt(endpoint, this.sendRaw(signed), options);
          ({ accepted, refusal } = verdict([{ endpoint, ok: true, value }]));
        } catch (error) {
          ({ accepted, refusal } = verdict([{ endpoint, ok: false, error }]));
        }
        if (accepted || refusal) break;
      }
    }
    if (accepted) return;
    if (refusal) {
      if (/nonce too low/i.test(describeError(refusal)) && (await this.receipt(hash).catch(() => null))) return;
      throw explain(refusal, this.network, asset);
    }
    throw new AppError(
      `No endpoint confirmed receiving the transaction ${hash}`,
      `It may or may not have reached the network. Check ${this.network.explorerTx(hash)} before trying again.`,
    );
  }

  private receipt(hash: Hex): Promise<Receipt | null> {
    return this.call(
      "eth_getTransactionReceipt",
      [hash],
      (value) => {
        if (value === null) return null;
        const receipt = value as Receipt;
        if (typeof receipt !== "object" || !receipt.blockNumber) throw new EndpointError("malformed receipt", "bad-response");
        return receipt;
      },
      "looking up the receipt",
    );
  }

  private async follow(hash: Hex, signed: Hex): Promise<TransferResult> {
    const explorerUrl = this.network.explorerTx(hash);
    const deadline = Date.now() + this.network.confirmTimeoutSec * 1000;
    const interval = this.network.chainId === 1 ? 4_000 : 2_000;
    let lastBroadcast = Date.now();
    while (Date.now() < deadline) {
      await sleep(interval);
      const receipt = await this.receipt(hash).catch(() => null);
      if (receipt) {
        const block = Number(hexToBigInt(receipt.blockNumber!));
        const feePaid =
          (receipt.gasUsed ? hexToBigInt(receipt.gasUsed) : 0n) * (receipt.effectiveGasPrice ? hexToBigInt(receipt.effectiveGasPrice) : 0n) +
          (receipt.l1Fee ? hexToBigInt(receipt.l1Fee) : 0n);
        if (receipt.status === "0x1") return { hash, explorerUrl, status: "confirmed", detail: `Included in block ${block.toLocaleString("en-US")}`, feePaid };
        return { hash, explorerUrl, status: "failed", detail: `Included in block ${block.toLocaleString("en-US")} but reverted: nothing was transferred`, feePaid };
      }
      if (Date.now() - lastBroadcast > 30_000) {
        lastBroadcast = Date.now();
        // Re-announce in case a node dropped it. Same signed bytes, so it can't be sent twice.
        await this.pool.runMany(this.sendRaw(signed), { count: 2, op: "eth_sendRawTransaction" }).catch(() => undefined);
      }
    }
    return {
      hash,
      explorerUrl,
      status: "pending",
      detail: `Not confirmed within ${this.network.confirmTimeoutSec}s. It was broadcast and will most likely confirm soon: follow it in the explorer.`,
    };
  }
}
