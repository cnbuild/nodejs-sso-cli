import { getSetComputeUnitLimitInstruction, getSetComputeUnitPriceInstruction } from "@solana-program/compute-budget";
import { getTransferSolInstruction, SYSTEM_PROGRAM_ADDRESS } from "@solana-program/system";
import {
  findAssociatedTokenPda,
  getCreateAssociatedTokenIdempotentInstruction,
  getTokenDecoder,
  getTransferCheckedInstruction,
  TOKEN_PROGRAM_ADDRESS,
} from "@solana-program/token";
import {
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  createKeyPairSignerFromPrivateKeyBytes,
  createNoopSigner,
  createTransactionMessage,
  getBase64Encoder,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  isAddress,
  isOffCurveAddress,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  type Address,
  type Blockhash,
  type Instruction,
  type TransactionSigner,
} from "@solana/kit";
import { parseJsonWithBigInts, stringifyJsonWithBigInts } from "@solana/rpc-spec-types";
import type { Settings } from "../config/env.js";
import type { AssetConfig, SolanaNetwork } from "../config/networks.js";
import { AppError, ChainError, EndpointError, WrongChainError } from "../core/errors.js";
import { sleep } from "../core/http.js";
import { endpointKindFromMessage, postJsonRpc, type JsonRpcError } from "../core/jsonrpc.js";
import { EndpointPool } from "../core/pool.js";
import type { DerivedAccount } from "../wallet/derive.js";
import { amountText, buildEndpoints, nativeMaxAmount, poolWarnings, requireBalance, reserveRaw, wrongNetworkHint } from "./common.js";
import type { ChainAdapter, ChainEndpoint, Holding, NetworkHealth, PlanContext, TransferIntent, TransferPlan, TransferResult } from "./types.js";

/** Node conditions that another node may not share (behind, pruned, rate limited, …). */
const RETRYABLE_CODES = new Set([-32004, -32005, -32007, -32009, -32010, -32011, -32014, -32016, -32601, -32603, 429, -32429]);
const TOKEN_2022_PROGRAM = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const LAMPORTS_PER_SIGNATURE = 5_000n;
const MIN_PRIORITY_FEE = 10_000n; // micro-lamports per compute unit
const MAX_PRIORITY_FEE = 2_000_000n;
const TOKEN_ACCOUNT_SIZE = 165n;

interface AccountInfo {
  lamports: bigint;
  owner: string;
  executable: boolean;
  data: Uint8Array;
}

interface LatestBlockhash {
  blockhash: Blockhash;
  lastValidBlockHeight: bigint;
}

function classify(error: JsonRpcError): Error {
  const code = Number(error.code);
  const message = typeof error.message === "string" ? error.message : `JSON-RPC error ${code}`;
  if (RETRYABLE_CODES.has(code)) return new EndpointError(message, code === 429 || code === -32429 ? "rate-limit" : "node");
  // "Blockhash not found" during preflight means this node hasn't seen the block yet.
  if (/blockhash not found/i.test(message)) return new EndpointError(message, "stale");
  const kind = endpointKindFromMessage(message);
  if (kind !== "node") return new EndpointError(message, kind);
  return new ChainError(message, code, error.data);
}

/** One JSON-RPC call to one Solana endpoint. Integers come back as bigint. */
export async function solanaCall(endpoint: ChainEndpoint, method: string, params: unknown[], signal: AbortSignal): Promise<unknown> {
  const envelope = await postJsonRpc(endpoint, method, params, signal, { serialize: stringifyJsonWithBigInts, parse: parseJsonWithBigInts });
  if (envelope.error) throw classify(envelope.error);
  if (!("result" in envelope)) throw new EndpointError("JSON-RPC answer without a result", "bad-response");
  return envelope.result;
}

function bigintOf(value: unknown): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isSafeInteger(value)) return BigInt(value);
  throw new EndpointError("malformed number in the answer", "bad-response");
}

const base64 = getBase64Encoder();

function parseAccount(value: unknown): AccountInfo | null {
  if (value === null) return null;
  const info = value as { lamports?: unknown; owner?: unknown; executable?: unknown; data?: unknown };
  if (typeof info !== "object" || typeof info.owner !== "string" || !Array.isArray(info.data) || typeof info.data[0] !== "string") {
    throw new EndpointError("malformed account in the answer", "bad-response");
  }
  return { lamports: bigintOf(info.lamports), owner: info.owner, executable: info.executable === true, data: new Uint8Array(base64.encode(info.data[0])) };
}

const tokenDecoder = getTokenDecoder();

function decodeTokenAccount(info: AccountInfo | null): { mint: string; owner: string; amount: bigint; frozen: boolean } | undefined {
  if (!info || info.owner !== TOKEN_PROGRAM_ADDRESS || info.data.length < Number(TOKEN_ACCOUNT_SIZE)) return undefined;
  const decoded = tokenDecoder.decode(info.data);
  return { mint: decoded.mint, owner: decoded.owner, amount: decoded.amount, frozen: Number(decoded.state) === 2 };
}

async function ataOf(owner: string, mint: string): Promise<Address> {
  const [pda] = await findAssociatedTokenPda({ owner: address(owner), mint: address(mint), tokenProgram: TOKEN_PROGRAM_ADDRESS });
  return pda;
}

/**
 * A wallet address belongs to the System Program until its key signs it over to a program. If that happened, its SOL
 * can't pay fees or be sent. Only someone holding the key can do it, which in practice means a leaked phrase.
 */
function reassigned(info: AccountInfo | null): string | undefined {
  if (!info || info.owner === SYSTEM_PROGRAM_ADDRESS) return undefined;
  const what = info.owner === TOKEN_PROGRAM_ADDRESS || info.owner === TOKEN_2022_PROGRAM ? "is a token account" : `is owned by the program ${info.owner}`;
  return `this address ${what}, not a plain wallet, so its SOL can't pay fees or be sent`;
}

const LEAK_HINT = "Only someone with this account's key can do that. If it wasn't you, treat the recovery phrase as leaked and move your funds to a new wallet.";

function jsonText(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => (typeof item === "bigint" ? item.toString() : item));
}

/** A readable reason from a failed simulation: the program's own log line is usually the clearest. */
function simulationReason(err: unknown, logs: unknown): string {
  const text = jsonText(err);
  if (text.includes("InsufficientFundsForRent")) return "an account would be left below Solana's rent-exempt minimum";
  if (text.includes("AccountNotFound")) return "the sending account has no SOL to pay the fee";
  if (text.includes("InvalidAccountForFee")) return "the sending account can't pay network fees (it isn't a plain wallet)";
  const lines = Array.isArray(logs) ? logs.filter((line): line is string => typeof line === "string") : [];
  const useful = [...lines].reverse().find((line) => /insufficient|error|failed/i.test(line) && !/consumed/.test(line));
  return useful ? useful.replace(/^Program log: /, "") : text;
}

export class SolanaAdapter implements ChainAdapter {
  readonly pool: EndpointPool<ChainEndpoint>;
  private rentCache = new Map<bigint, Promise<bigint>>();

  constructor(
    readonly network: SolanaNetwork,
    settings: Settings,
  ) {
    this.pool = new EndpointPool<ChainEndpoint>({
      name: network.name,
      endpoints: buildEndpoints(network, settings),
      preferCustom: settings.preferCustomRpc,
      maxLag: network.maxLag,
      identify: async (endpoint, signal) => {
        const genesis = await solanaCall(endpoint, "getGenesisHash", [], signal);
        if (typeof genesis !== "string") throw new EndpointError("malformed genesis hash", "bad-response");
        if (genesis !== network.genesisHash) throw new WrongChainError(`genesis ${genesis.slice(0, 12)}… isn't Solana mainnet's`);
      },
      probe: async (endpoint, signal) => {
        const [slot, health] = await Promise.all([
          solanaCall(endpoint, "getSlot", [{ commitment: "confirmed" }], signal),
          solanaCall(endpoint, "getHealth", [], signal).then(
            () => undefined,
            (error: unknown) => error,
          ),
        ]);
        // getHealth answers -32005 "Node is behind by N slots" when the node knows it's lagging.
        const behind = health instanceof EndpointError && /behind/i.test(health.message);
        return { height: Number(bigintOf(slot)), behind };
      },
    });
  }

  async health(mode: "quorum" | "all"): Promise<NetworkHealth> {
    await this.pool.refresh(mode);
    const report = this.pool.report();
    const warnings = poolWarnings(report);
    if (report.healthyOperators > 0 && report.healthyOperators < 3 && !report.endpoints.some((entry) => entry.endpoint.custom)) {
      warnings.push("Few free Solana providers exist: adding ALCHEMY_API_KEY (or SOLANA_RPC_URLS) gives more headroom");
    }
    return { network: this.network, report, warnings, notes: [] };
  }

  normalizeAddress(input: string): string {
    const text = input.trim();
    if (!isAddress(text)) throw new AppError("That isn't a valid Solana address", wrongNetworkHint(text, this.network));
    return text;
  }

  private call<T>(method: string, params: unknown[], parse: (value: unknown) => T, what?: string): Promise<T> {
    return this.pool.run(async (endpoint, signal) => parse(await solanaCall(endpoint, method, params, signal)), { op: method, what });
  }

  private async accounts(keys: string[]): Promise<Array<AccountInfo | null>> {
    const result: Array<AccountInfo | null> = [];
    for (let start = 0; start < keys.length; start += 100) {
      const chunk = keys.slice(start, start + 100);
      const infos = await this.call(
        "getMultipleAccounts",
        [chunk, { encoding: "base64", commitment: "confirmed" }],
        (value) => {
          const list = (value as { value?: unknown[] })?.value;
          if (!Array.isArray(list) || list.length !== chunk.length) throw new EndpointError("malformed getMultipleAccounts answer", "bad-response");
          return list.map(parseAccount);
        },
        "reading accounts",
      );
      result.push(...infos);
    }
    return result;
  }

  /** SOL balance read from two independent endpoints; the lower one is used. */
  private async balance(owner: string): Promise<bigint> {
    const parse = (value: unknown) => bigintOf((value as { value?: unknown })?.value);
    const results = await this.pool.runMany(async (endpoint, signal) => parse(await solanaCall(endpoint, "getBalance", [owner, { commitment: "confirmed" }], signal)), {
      count: 2,
      op: "getBalance",
      what: "reading the balance",
    });
    const values = results.flatMap((result) => (result.ok ? [result.value] : []));
    if (values.length) return values.reduce((a, b) => (a < b ? a : b));
    return this.call("getBalance", [owner, { commitment: "confirmed" }], parse, "reading the balance");
  }

  private rentExempt(size: bigint): Promise<bigint> {
    let cached = this.rentCache.get(size);
    if (!cached) {
      cached = this.call("getMinimumBalanceForRentExemption", [size], bigintOf, "reading the rent-exempt minimum");
      cached.catch(() => this.rentCache.delete(size));
      this.rentCache.set(size, cached);
    }
    return cached;
  }

  private latestBlockhash(): Promise<LatestBlockhash> {
    return this.call(
      "getLatestBlockhash",
      [{ commitment: "confirmed" }],
      (value) => {
        const result = (value as { value?: { blockhash?: unknown; lastValidBlockHeight?: unknown } })?.value;
        if (typeof result?.blockhash !== "string") throw new EndpointError("malformed blockhash answer", "bad-response");
        return { blockhash: result.blockhash as Blockhash, lastValidBlockHeight: bigintOf(result.lastValidBlockHeight) };
      },
      "reading a recent blockhash",
    );
  }

  /** 75th percentile of recent priority fees on the accounts involved, within sane bounds. */
  private async priorityFee(writable: string[]): Promise<bigint> {
    const fees = await this.call(
      "getRecentPrioritizationFees",
      [writable],
      (value) => {
        if (!Array.isArray(value)) throw new EndpointError("malformed prioritization fees", "bad-response");
        return value.map((entry: { prioritizationFee?: unknown }) => bigintOf(entry?.prioritizationFee)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      },
      "reading priority fees",
    ).catch(() => [] as bigint[]);
    const p75 = fees.length ? fees[Math.floor(fees.length * 0.75)]! : MIN_PRIORITY_FEE;
    return p75 < MIN_PRIORITY_FEE ? MIN_PRIORITY_FEE : p75 > MAX_PRIORITY_FEE ? MAX_PRIORITY_FEE : p75;
  }

  async balances(accountsList: DerivedAccount[]): Promise<Holding[]> {
    const tokens = this.network.tokens;
    const atas = await Promise.all(accountsList.map((account) => Promise.all(tokens.map((token) => ataOf(account.address, token.address!)))));
    const infos = await this.accounts([...accountsList.map((account) => account.address), ...atas.flat()]);
    const holdings: Holding[] = [];
    accountsList.forEach((account, index) => {
      const note = reassigned(infos[index] ?? null);
      holdings.push({ account, asset: this.network.native, raw: infos[index]?.lamports ?? 0n, note: note && `${note}. ${LEAK_HINT}` });
      tokens.forEach((token, tokenIndex) => {
        const decoded = decodeTokenAccount(infos[accountsList.length + index * tokens.length + tokenIndex] ?? null);
        const valid = decoded && decoded.mint === token.address && decoded.owner === account.address;
        holdings.push({ account, asset: token, raw: valid ? decoded.amount : 0n });
      });
    });
    return holdings;
  }

  /** Simulates the instructions (no signature needed) and returns the compute units they used. Throws if they'd fail. */
  private async simulate(feePayer: string, instructions: Instruction[], blockhash: LatestBlockhash): Promise<bigint> {
    const message = pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayerSigner(createNoopSigner(address(feePayer)), m),
      (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
      (m) => appendTransactionMessageInstructions(instructions, m),
    );
    const wire = getBase64EncodedWireTransaction(compileTransaction(message));
    const result = await this.call(
      "simulateTransaction",
      [wire, { encoding: "base64", sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed" }],
      (value) => {
        const simulation = (value as { value?: { err?: unknown; logs?: unknown; unitsConsumed?: unknown } })?.value;
        if (!simulation || !("err" in simulation)) throw new EndpointError("malformed simulation answer", "bad-response");
        return simulation;
      },
      "simulating the transfer",
    );
    if (result.err !== null && result.err !== undefined) {
      throw new AppError(`The transfer would fail on Solana: ${simulationReason(result.err, result.logs)}`, "Nothing was sent.");
    }
    return result.unitsConsumed === undefined ? 0n : bigintOf(result.unitsConsumed);
  }

  async plan(intent: TransferIntent, ctx: PlanContext): Promise<TransferPlan> {
    const network = this.network;
    const native = network.native;
    const asset = intent.asset;
    const token = asset.address ? asset : undefined;
    const from = intent.account.address;
    const to = this.normalizeAddress(intent.to);
    const isMax = intent.amount === "max";
    const warnings: string[] = [];
    if (token && to === token.address) throw new AppError(`That's the ${asset.symbol} mint itself, not a wallet`);
    if (to === from) warnings.push("The recipient is the sending account itself");

    const sourceAta = token ? await ataOf(from, token.address!) : undefined;
    const [solBalance, [recipient, sender, source], rentBasic, rentToken, priorityPrice, blockhash] = await Promise.all([
      this.balance(from),
      this.accounts(sourceAta ? [to, from, sourceAta] : [to, from]),
      this.rentExempt(0n),
      this.rentExempt(TOKEN_ACCOUNT_SIZE),
      this.priorityFee([from, to]),
      this.latestBlockhash(),
    ]);
    const senderProblem = reassigned(sender ?? null);
    if (senderProblem) throw new AppError(`Account ${intent.account.id} can't send on Solana: ${senderProblem}`, LEAK_HINT);
    if (recipient?.executable) throw new AppError("The recipient is a program account, not a wallet");
    if (!recipient && isOffCurveAddress(address(to))) warnings.push("The recipient is a program-derived address, not a regular wallet: make sure it can receive funds");

    const payer = createNoopSigner(address(from));
    let amount: bigint;
    let reserve: bigint | undefined;
    let rent = 0n;
    let build: (signer: TransactionSigner, units: number, price: bigint, value: bigint) => Instruction[];
    let assetBalance: bigint;

    if (token) {
      const held = decodeTokenAccount(source ?? null);
      assetBalance = held && held.mint === token.address && held.owner === from ? held.amount : 0n;
      if (held?.frozen) throw new AppError(`This account's ${asset.symbol} is frozen by the token issuer`);
      amount = isMax ? assetBalance : (intent.amount as bigint);
      if (amount <= 0n) throw new AppError(`Account ${intent.account.id} has no ${asset.symbol} on Solana`);
      requireBalance(assetBalance, amount, asset, "to send");

      // Like MetaMask: a wallet (new, or owned by the System Program) receives into its associated token account;
      // an existing token account of the same mint receives directly; anything else is refused.
      let destination: Address;
      let createAta = false;
      if (!recipient || recipient.owner === SYSTEM_PROGRAM_ADDRESS) {
        destination = await ataOf(to, token.address!);
        const [existing] = await this.accounts([destination]);
        createAta = !existing;
        if (createAta) {
          rent = rentToken;
          warnings.push(`The recipient has no ${asset.symbol} account yet: creating it costs ${amountText(rent, native)} (rent, paid once)`);
        }
      } else if (recipient.owner === TOKEN_PROGRAM_ADDRESS) {
        const target = decodeTokenAccount(recipient);
        if (!target || target.mint !== token.address) throw new AppError(`The recipient is a token account for a different token, not ${asset.symbol}`);
        if (target.frozen) throw new AppError(`The recipient's ${asset.symbol} account is frozen`);
        destination = address(to);
        warnings.push(`The recipient is a ${asset.symbol} token account: the tokens go straight into it`);
      } else if (recipient.owner === TOKEN_2022_PROGRAM) {
        throw new AppError("The recipient is a Token-2022 account, which this token can't be sent to");
      } else {
        throw new AppError("The recipient is an account owned by a program, not a wallet; sending tokens there isn't supported");
      }
      const mint = address(token.address!);
      const ata = sourceAta!;
      const decimals = token.decimals;
      build = (signer, units, price, value) => [
        getSetComputeUnitLimitInstruction({ units }),
        getSetComputeUnitPriceInstruction({ microLamports: price }),
        ...(createAta ? [getCreateAssociatedTokenIdempotentInstruction({ payer: signer, ata: destination, owner: address(to), mint })] : []),
        getTransferCheckedInstruction({ source: ata, mint, destination, authority: signer, amount: value, decimals }),
      ];
    } else {
      assetBalance = solBalance;
      if (recipient && (recipient.owner === TOKEN_PROGRAM_ADDRESS || recipient.owner === TOKEN_2022_PROGRAM)) {
        throw new AppError("The recipient is a token account, not a wallet: SOL sent there is very hard to get back");
      }
      // A placeholder amount for pricing; the real one is set below.
      amount = isMax ? rentBasic : (intent.amount as bigint);
      build = (signer, units, price, value) => [
        getSetComputeUnitLimitInstruction({ units }),
        getSetComputeUnitPriceInstruction({ microLamports: price }),
        getTransferSolInstruction({ source: signer, destination: address(to), amount: value }),
      ];
    }

    // Compute units from a simulation (+25 %), so the priority fee is paid on what the transfer needs.
    let units = token ? 60_000 : 1_000;
    const canSimulate = token ? solBalance >= rent + LAMPORTS_PER_SIGNATURE : solBalance > amount + LAMPORTS_PER_SIGNATURE * 2n;
    if (canSimulate) {
      const used = await this.simulate(from, build(payer, 200_000, priorityPrice, amount), blockhash);
      if (used > 0n) units = Math.max(Number((used * 125n) / 100n), token ? 5_000 : 450);
    }
    const priorityLamports = (BigInt(units) * priorityPrice + 999_999n) / 1_000_000n;
    const fee = LAMPORTS_PER_SIGNATURE + priorityLamports;

    if (token) {
      requireBalance(solBalance, fee + rent, native, rent ? "for the network fee and the recipient's token account rent" : "for the network fee");
    } else {
      // What stays behind must keep the account rent-exempt (or Solana refuses the transfer).
      if (isMax) {
        reserve = reserveRaw(native, ctx);
        if (reserve < rentBasic) reserve = rentBasic;
        amount = nativeMaxAmount(solBalance, fee, reserve, native, ctx);
      } else {
        requireBalance(solBalance, amount + fee, native, "for the amount plus the network fee");
        const left = solBalance - amount - fee;
        if (left > 0n && left < rentBasic) {
          throw new AppError(
            `This would leave ${amountText(left, native)} in the account, below Solana's rent-exempt minimum of ${amountText(rentBasic, native)}`,
            'Send a little less, or use "max".',
          );
        }
      }
      if (!recipient && amount < rentBasic) {
        throw new AppError(`A new Solana account must receive at least ${amountText(rentBasic, native)} (the rent-exempt minimum)`);
      }
    }

    const finalAmount = amount;
    const details = [
      { label: "Compute units", value: units.toLocaleString("en-US") },
      { label: "Priority fee", value: `${priorityPrice.toLocaleString("en-US")} micro-lamports per unit (${amountText(priorityLamports, native)})` },
      ...(rent ? [{ label: "Token account rent", value: `${amountText(rent, native)} (paid on top of the fee, to create the recipient's account)` }] : []),
    ];

    return {
      network,
      asset,
      from: intent.account,
      to,
      amount: finalAmount,
      isMax,
      fee: fee + rent,
      feeIsUpperBound: false,
      reserve,
      nativeBalance: solBalance,
      assetBalance,
      details,
      warnings,
      send: async (progress) => {
        const signer = await createKeyPairSignerFromPrivateKeyBytes(await ctx.keyring.solanaPrivateKey(intent.account.index));
        if (signer.address !== from) throw new Error("The derived key doesn't match the account address");
        progress("Building the transaction…");
        const lifetime = await this.latestBlockhash();
        const message = pipe(
          createTransactionMessage({ version: 0 }),
          (m) => setTransactionMessageFeePayerSigner(signer, m),
          (m) => setTransactionMessageLifetimeUsingBlockhash(lifetime, m),
          (m) => appendTransactionMessageInstructions(build(signer, units, priorityPrice, finalAmount), m),
        );
        const signed = await signTransactionMessageWithSigners(message);
        const wire = getBase64EncodedWireTransaction(signed);
        const signature = getSignatureFromTransaction(signed);
        progress("Broadcasting…");
        await this.broadcast(wire, signature);
        progress(`Broadcast ${signature}. Waiting for confirmation…`);
        return this.follow(signature, wire, lifetime.lastValidBlockHeight, fee);
      },
    };
  }

  private sendWire(wire: string, preflight: boolean) {
    return (endpoint: ChainEndpoint, signal: AbortSignal) =>
      solanaCall(
        endpoint,
        "sendTransaction",
        [wire, { encoding: "base64", skipPreflight: !preflight, preflightCommitment: "confirmed", maxRetries: 0 }],
        signal,
      );
  }

  private async broadcast(wire: string, signature: string): Promise<void> {
    try {
      // First through one endpoint with preflight checks, so a refusal comes back with its reason...
      // No hedging: a second preflight of the same transaction could answer "already processed" and hide the result.
      const result = await this.pool.run(this.sendWire(wire, true), { op: "sendTransaction", timeoutMs: 20_000, hedgeMs: false, what: "broadcasting" });
      if (result !== signature) throw new AppError("The endpoint answered with a different transaction signature");
    } catch (error) {
      if (error instanceof ChainError) {
        if (/already been processed|AlreadyProcessed/i.test(error.message)) return;
        const logs = (error.data as { logs?: unknown } | undefined)?.logs;
        const err = (error.data as { err?: unknown } | undefined)?.err;
        throw new AppError(`Solana refused the transaction: ${err ? simulationReason(err, logs) : error.message}`, "Nothing was sent.");
      }
      if (error instanceof AppError && !(error.message.startsWith("The endpoint answered"))) {
        throw new AppError(
          `No endpoint confirmed receiving the transaction ${signature}`,
          `It may or may not have reached the network. Check ${this.network.explorerTx(signature)}; if it isn't there two minutes from now, it has expired and it's safe to try again.`,
        );
      }
      throw error;
    }
    // ...then through other operators without preflight, so it reaches the leader sooner.
    await this.pool.runMany(this.sendWire(wire, false), { count: 3, op: "sendTransaction", timeoutMs: 15_000 }).catch(() => undefined);
  }

  private async follow(signature: string, wire: string, lastValidBlockHeight: bigint, fee: bigint): Promise<TransferResult> {
    const explorerUrl = this.network.explorerTx(signature);
    const deadline = Date.now() + this.network.confirmTimeoutSec * 1000;
    let lastSend = Date.now();
    let lastHeightCheck = Date.now();
    while (Date.now() < deadline) {
      await sleep(2_000);
      const status = await this.call(
        "getSignatureStatuses",
        [[signature], { searchTransactionHistory: false }],
        (value) => {
          const list = (value as { value?: unknown[] })?.value;
          if (!Array.isArray(list)) throw new EndpointError("malformed signature status", "bad-response");
          return list[0] as { err?: unknown; confirmationStatus?: string; slot?: unknown } | null;
        },
      ).catch(() => undefined);
      if (status) {
        const slot = status.slot === undefined ? "" : ` in slot ${bigintOf(status.slot).toLocaleString("en-US")}`;
        if (status.err) return { hash: signature, explorerUrl, status: "failed", detail: `Included${slot} but failed (${jsonText(status.err)}): nothing was transferred`, feePaid: fee };
        if (status.confirmationStatus === "confirmed" || status.confirmationStatus === "finalized") {
          return { hash: signature, explorerUrl, status: "confirmed", detail: `Confirmed${slot}`, feePaid: fee };
        }
      }
      if (Date.now() - lastHeightCheck > 8_000) {
        lastHeightCheck = Date.now();
        const height = await this.call("getBlockHeight", [{ commitment: "confirmed" }], bigintOf).catch(() => undefined);
        if (height !== undefined && height > lastValidBlockHeight) {
          const final = await this.call("getSignatureStatuses", [[signature], { searchTransactionHistory: true }], (value) => (value as { value?: unknown[] })?.value?.[0]).catch(
            () => undefined,
          );
          if (final === null) {
            return { hash: signature, explorerUrl, status: "expired", detail: "The transaction expired without landing: nothing was sent, it's safe to try again" };
          }
        }
      }
      if (Date.now() - lastSend > 4_000) {
        lastSend = Date.now();
        // Solana drops transactions under load; re-sending the same signed bytes is the standard remedy.
        await this.pool.runMany(this.sendWire(wire, false), { count: 2, op: "sendTransaction", timeoutMs: 10_000 }).catch(() => undefined);
      }
    }
    return { hash: signature, explorerUrl, status: "pending", detail: "Broadcast, not confirmed yet: follow it in the explorer" };
  }
}
