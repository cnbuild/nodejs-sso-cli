import type { App } from "../app.js";
import type { NetworkHealth } from "../chains/types.js";
import { NETWORKS, type Network } from "../config/networks.js";
import { formatUsdPrice } from "../core/amount.js";
import { describeError, AppError } from "../core/errors.js";
import { getPrices, PRICE_SYMBOLS } from "../core/prices.js";
import { color, formatInteger, formatMs, heading, print, spinner, symbols, table } from "../core/ui.js";
import { derivationSelfTest, type KeyRing } from "../wallet/derive.js";
import { normalizeMnemonic, wordCount } from "../wallet/mnemonic.js";

const STATUS_SYMBOL: Record<string, string> = {
  healthy: symbols.ok,
  unchecked: color.dim("·"),
  lagging: symbols.warn,
  ahead: symbols.fail,
  failing: symbols.fail,
  "wrong-chain": symbols.fail,
};

function heightWord(network: Network): string {
  return network.family === "solana" ? "slot" : "block";
}

function printNetwork(network: Network, result: { health?: NetworkHealth; error?: unknown }, account1: string | undefined, verbose: boolean): "ok" | "warn" | "fail" {
  const name = network.name.padEnd(16);
  if (!result.health) {
    print(`  ${symbols.fail} ${color.bold(name)} ${color.red("not checked")} ${color.dim(describeError(result.error))}`);
    return "fail";
  }
  const { report, warnings, notes } = result.health;
  const total = report.endpoints.length;
  const custom = report.endpoints.filter((entry) => entry.endpoint.custom).length;
  const endpoints = `${report.healthy}/${total} endpoints healthy${custom ? ` (${custom} yours)` : ""}`;
  let state: "ok" | "warn" | "fail";
  if (report.healthy === 0) {
    state = "fail";
    const reasons = [...new Set(report.endpoints.map((entry) => entry.detail).filter(Boolean))].slice(0, 2).join("; ");
    print(`  ${symbols.fail} ${color.bold(name)} ${color.red("no working connection")}  ${color.dim(`${endpoints}${reasons ? ` · ${reasons}` : ""}`)}`);
  } else {
    state = warnings.length ? "warn" : "ok";
    const best = report.best;
    const via = best ? `via ${best.endpoint.label} (${formatMs(best.latencyMs)})` : "";
    const height = report.referenceHeight === undefined ? "" : ` · ${heightWord(network)} ${formatInteger(report.referenceHeight)}`;
    print(`  ${state === "ok" ? symbols.ok : symbols.warn} ${color.bold(name)} Connected ${via}${color.dim(` · ${endpoints}${height}`)}`);
  }
  if (account1) print(`      ${color.dim(`Account 1: ${account1}`)}`);
  for (const warning of warnings) print(`      ${symbols.warn} ${color.yellow(warning)}`);
  for (const note of notes) print(`      ${color.dim(note)}`);
  if (verbose) {
    const rows = report.endpoints.map((entry) => [
      `${STATUS_SYMBOL[entry.status] ?? ""} ${entry.endpoint.label}`,
      entry.endpoint.operator,
      entry.height === undefined ? "—" : formatInteger(entry.height),
      entry.lag === undefined ? "—" : entry.lag <= 0 ? "0" : String(entry.lag),
      formatMs(entry.latencyMs),
      entry.status === "healthy" ? "" : color.dim(`${entry.status}${entry.detail ? `: ${entry.detail}` : ""}`.slice(0, 90)),
    ]);
    print(
      table(
        [
          { header: "Endpoint" },
          { header: "Operator" },
          { header: heightWord(network) === "slot" ? "Slot" : "Block", align: "right" },
          { header: "Behind", align: "right" },
          { header: "Latency", align: "right" },
          { header: "Note" },
        ],
        rows,
        6,
      ),
    );
    print();
  }
  return state;
}

/** Checks the recovery phrase, key derivation, every network's endpoints and the price sources. True if all work. */
export async function runCheck(app: App, options: { verbose?: boolean } = {}): Promise<boolean> {
  print(heading("Wallet"));
  let keyring: KeyRing | undefined;
  try {
    const phrase = normalizeMnemonic(app.settings.mnemonic);
    keyring = app.keyring();
    print(`  ${symbols.ok} ${"Recovery phrase".padEnd(16)} ${wordCount(phrase)} words, valid BIP-39 checksum ${color.dim(`(from ${app.settings.envFile ? ".env" : "the environment"})`)}`);
  } catch (error) {
    print(`  ${symbols.fail} ${"Recovery phrase".padEnd(16)} ${color.red(describeError(error))}`);
    if (error instanceof AppError && error.hint) print(`      ${color.dim(error.hint)}`);
  }
  const mismatches = await derivationSelfTest();
  if (mismatches.length) print(`  ${symbols.fail} ${"Key derivation".padEnd(16)} ${color.red(`self-test failed for ${mismatches.join(", ")}`)}`);
  else print(`  ${symbols.ok} ${"Key derivation".padEnd(16)} matches the published test vectors ${color.dim("(BIP-44, BIP-84 SegWit, SLIP-10 ed25519)")}`);

  print(heading("Networks"));
  const spin = spinner(`Connecting to ${NETWORKS.length} networks…`);
  let finished = 0;
  const pricesPromise = getPrices().catch(() => undefined);
  const results = await Promise.all(
    NETWORKS.map(async (network) => {
      try {
        const account1 = keyring ? (await keyring.account(network, 0)).address : undefined;
        return { network, account1, health: await app.adapter(network).health("all") };
      } catch (error) {
        return { network, account1: undefined, error };
      } finally {
        spin.update(`Connecting to ${NETWORKS.length} networks… ${++finished}/${NETWORKS.length} done`);
      }
    }),
  );
  spin.stop();
  const states = results.map((result) => printNetwork(result.network, result, result.account1, Boolean(options.verbose)));

  print(heading("Prices"));
  const prices = await pricesPromise;
  if (!prices || !prices.ok.length) {
    print(`  ${symbols.warn} No price source answered: USD values and "max" for native coins are unavailable`);
  } else {
    const symbol = prices.ok.length >= 3 ? symbols.ok : symbols.warn;
    print(`  ${symbol} ${prices.ok.length}/${prices.ok.length + prices.failed.length} sources answered ${color.dim(`(${prices.ok.join(", ")})`)}`);
    for (const failure of prices.failed) print(`      ${color.dim(`${failure.source}: ${failure.reason}`)}`);
    const quotes = PRICE_SYMBOLS.filter((asset) => prices.usd(asset) !== undefined && !prices.isFallback(asset)).map(
      (asset) => `${asset} ${formatUsdPrice(prices.usd(asset)!)}`,
    );
    print(`      ${color.dim(quotes.join(" · "))}`);
  }

  const ok = states.filter((state) => state === "ok").length;
  const warn = states.filter((state) => state === "warn").length;
  const fail = states.filter((state) => state === "fail").length;
  print(heading("Summary"));
  const line = `${ok + warn}/${NETWORKS.length} networks connected`;
  if (fail) print(`  ${symbols.fail} ${line}, ${fail} unavailable${warn ? `, ${warn} with warnings` : ""}`);
  else if (warn) print(`  ${symbols.warn} ${line}, ${warn} with warnings`);
  else print(`  ${symbols.ok} ${line}, all healthy`);
  if (!options.verbose) print(color.dim("  Run with --verbose to see every endpoint."));
  return fail === 0 && Boolean(keyring) && !mismatches.length;
}
