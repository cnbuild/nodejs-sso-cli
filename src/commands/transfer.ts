import { confirm, input, select } from "@inquirer/prompts";
import { resolveCount, type App } from "../app.js";
import { amountText } from "../chains/common.js";
import type { Holding, TransferPlan, TransferResult } from "../chains/types.js";
import { assetsOf, findAsset, findNetwork, NETWORKS, type AssetConfig, type Network } from "../config/networks.js";
import { formatAmount, formatUsd, parseAmount, rawToUsd } from "../core/amount.js";
import { AppError, describeError } from "../core/errors.js";
import type { PriceBook } from "../core/prices.js";
import { color, heading, print, shortAddress, spinner, symbols, withSpinner } from "../core/ui.js";
import type { DerivedAccount } from "../wallet/derive.js";

export interface TransferOptions {
  network?: string;
  asset?: string;
  from?: string;
  to?: string;
  amount?: string;
  count?: string;
  yes?: boolean;
  dryRun?: boolean;
}

function usdText(raw: bigint, asset: AssetConfig, prices: PriceBook): string {
  const price = prices.usd(asset.price);
  return price === undefined ? "" : color.dim(`  ≈ ${formatUsd(rawToUsd(raw, asset.decimals, price))}`);
}

export function parseAmountOrMax(text: string, asset: AssetConfig): bigint | "max" {
  return /^\s*max\s*$/i.test(text) ? "max" : parseAmount(text, asset.decimals, asset.symbol);
}

function printReview(plan: TransferPlan, prices: PriceBook): void {
  const { network, asset } = plan;
  const native = network.native;
  const isToken = Boolean(asset.address);
  const lines: Array<[string, string]> = [
    ["Network", network.name],
    ["From", `Account ${plan.from.id}  ${plan.from.address}`],
    ["To", color.bold(plan.to)],
    ["Amount", `${color.bold(color.green(amountText(plan.amount, asset)))}${usdText(plan.amount, asset, prices)}`],
    ["Network fee", `${plan.feeIsUpperBound ? "up to " : ""}${amountText(plan.fee, native)}${usdText(plan.fee, native, prices)}`],
  ];
  if (plan.isMax && !isToken) {
    const reserve = plan.reserve ?? 0n;
    // Bitcoin's max is taken from spendable coins: unconfirmed incoming coins wait until they confirm.
    const base = plan.assetBalance === plan.nativeBalance ? "balance" : "spendable";
    lines.push(["Kept in account", `${amountText(reserve, native)}${usdText(reserve, native, prices)}`]);
    lines.push([
      "Max",
      color.dim(`${base} ${formatAmount(plan.assetBalance, native.decimals)} − fee ${formatAmount(plan.fee, native.decimals)} − reserve ${formatAmount(reserve, native.decimals)} = ${formatAmount(plan.amount, native.decimals)} ${native.symbol}`),
    ]);
  } else if (plan.isMax) {
    lines.push(["Max", color.dim(`the whole ${asset.symbol} balance; the fee is paid in ${native.symbol}`)]);
  }
  if (isToken) {
    lines.push([`${asset.symbol} balance`, `${amountText(plan.assetBalance, asset)} → ${amountText(plan.assetBalance - plan.amount, asset)}`]);
    lines.push([`${native.symbol} balance`, `${amountText(plan.nativeBalance, native)} → ${plan.feeIsUpperBound ? "at least " : ""}${amountText(plan.nativeBalance - plan.fee, native)}`]);
  } else {
    const after = plan.nativeBalance - plan.amount - plan.fee;
    lines.push([`${native.symbol} balance`, `${amountText(plan.nativeBalance, native)} → ${plan.feeIsUpperBound ? "at least " : ""}${amountText(after > 0n ? after : 0n, native)}`]);
  }
  for (const detail of plan.details) lines.push([detail.label, color.dim(detail.value)]);
  print(heading("Review"));
  const width = Math.max(...lines.map(([label]) => label.length));
  for (const [label, value] of lines) print(`  ${label.padEnd(width)}  ${value}`);
  for (const warning of plan.warnings) print(`  ${symbols.warn} ${color.yellow(warning)}`);
}

function printResult(result: TransferResult, plan: TransferPlan, prices: PriceBook): void {
  const native = plan.network.native;
  const bitcoinInMempool = plan.network.family === "bitcoin" && result.status === "pending";
  const symbol = result.status === "confirmed" || bitcoinInMempool ? symbols.ok : result.status === "pending" ? symbols.warn : symbols.fail;
  const title =
    result.status === "confirmed" ? "Confirmed" : result.status === "pending" ? (bitcoinInMempool ? "Sent" : "Sent, not confirmed yet") : result.status === "failed" ? "Failed" : "Expired";
  print();
  print(`${symbol} ${color.bold(title)}${result.detail ? ` — ${result.detail}` : ""}`);
  print(`  Transaction  ${result.hash}`);
  print(`  Explorer     ${color.cyan(result.explorerUrl)}`);
  if (result.feePaid !== undefined) print(`  Fee          ${amountText(result.feePaid, native)}${usdText(result.feePaid, native, prices)}`);
  if (result.status === "failed" || result.status === "expired") process.exitCode = 1;
}

/** Picks network, asset, account, recipient and amount (from flags or prompts), shows a review, then sends. */
export async function runTransfer(app: App, options: TransferOptions = {}): Promise<void> {
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const ask = (flag: string) => {
    if (!interactive) throw new AppError(`Missing ${flag}`, "There is no terminal to ask in, so pass every option on the command line.");
  };
  const keyring = app.keyring();

  let network: Network;
  if (options.network) {
    const found = findNetwork(options.network);
    if (!found) throw new AppError(`Unknown network "${options.network}"`, `Use one of: ${NETWORKS.map((entry) => entry.id).join(", ")}.`);
    network = found;
  } else {
    ask("--network");
    network = await select({
      message: "Network",
      pageSize: 10,
      choices: NETWORKS.map((entry) => ({ name: `${entry.name.padEnd(16)} ${color.dim(assetsOf(entry).map((asset) => asset.symbol).join(" · "))}`, value: entry })),
    });
  }
  const adapter = app.adapter(network);

  let asset: AssetConfig;
  if (options.asset) {
    const found = findAsset(network, options.asset);
    if (!found) throw new AppError(`${network.name} has no asset "${options.asset}" here`, `Choose one of: ${assetsOf(network).map((entry) => entry.symbol).join(", ")}.`);
    asset = found;
  } else if (assetsOf(network).length === 1) {
    asset = network.native;
  } else {
    ask("--asset");
    asset = await select({ message: "Asset", choices: assetsOf(network).map((entry) => ({ name: `${entry.symbol.padEnd(5)} ${color.dim(entry.name)}`, value: entry })) });
  }

  let account: DerivedAccount;
  if (options.from) {
    const id = Number(options.from);
    if (!Number.isInteger(id) || id < 1 || id > 100) throw new AppError("--from takes an account ID from 1 to 100 (see the accounts command)");
    account = await keyring.account(network, id - 1);
  } else {
    ask("--from");
    const count = resolveCount(options.count, app.settings.accountCount);
    const accounts = await keyring.accounts(network, count);
    let holdings: Holding[] | undefined;
    try {
      holdings = await withSpinner("Reading balances…", () => adapter.balances(accounts));
    } catch (error) {
      print(`${symbols.warn} Couldn't read balances (${describeError(error)}); choosing without them.`);
    }
    const balanceText = (entry: DerivedAccount) => {
      const raw = holdings?.find((holding) => holding.account.id === entry.id && holding.asset === asset)?.raw;
      return raw === undefined ? "" : color.dim(amountText(raw, asset));
    };
    account = await select({
      message: "From",
      pageSize: 12,
      choices: accounts.map((entry) => ({ name: `Account ${String(entry.id).padEnd(3)} ${entry.address}  ${balanceText(entry)}`, value: entry })),
    });
  }

  let to: string;
  if (options.to) {
    to = adapter.normalizeAddress(options.to);
  } else {
    ask("--to");
    const answer = await input({
      message: `Recipient ${network.name} address`,
      validate: (value) => {
        try {
          adapter.normalizeAddress(value);
          return true;
        } catch (error) {
          return describeError(error);
        }
      },
    });
    to = adapter.normalizeAddress(answer);
  }

  let amountInput = options.amount;
  if (amountInput === undefined) {
    ask("--amount");
    amountInput = await input({
      message: `Amount of ${asset.symbol} (a number, or "max")`,
      validate: (value) => {
        try {
          parseAmountOrMax(value, asset);
          return true;
        } catch (error) {
          return describeError(error);
        }
      },
    });
  }
  const amount = parseAmountOrMax(amountInput, asset);

  const prices = await app.prices();
  const plan = await withSpinner("Preparing the transfer…", () => adapter.plan({ account, asset, to, amount }, { prices, reserveUsd: app.settings.reserveUsd, keyring }));
  printReview(plan, prices);

  if (options.dryRun) {
    print();
    print(`${symbols.info} Dry run: everything was checked, nothing was signed or sent.`);
    return;
  }
  if (!options.yes) {
    ask("--yes");
    print();
    const approved = await confirm({ message: `Send ${amountText(plan.amount, asset)} to ${shortAddress(plan.to)} on ${network.name}?`, default: false });
    if (!approved) {
      print("Cancelled: nothing was sent.");
      return;
    }
  }

  const spin = spinner("Sending…");
  let result: TransferResult;
  try {
    result = await plan.send((message) => spin.update(message));
  } finally {
    spin.stop();
  }
  printResult(result, plan, prices);
}
