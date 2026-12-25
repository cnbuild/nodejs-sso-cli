import { resolveCount, resolveNetworks, type App } from "../app.js";
import type { Holding } from "../chains/types.js";
import type { Network } from "../config/networks.js";
import { formatAmount, formatAmountGrouped, formatUsd, rawToUsd } from "../core/amount.js";
import { describeError } from "../core/errors.js";
import type { PriceBook } from "../core/prices.js";
import { color, heading, print, shortAddress, spinner, symbols, table } from "../core/ui.js";

function value(holding: Holding, prices: PriceBook | undefined): number | undefined {
  const price = prices?.usd(holding.asset.price);
  return price === undefined ? undefined : rawToUsd(holding.raw, holding.asset.decimals, price);
}

/** Every asset worth more than $0 on the selected networks, as exact amounts (raw / 10^decimals) with USD values. */
export async function runBalance(app: App, options: { network?: string; count?: string } = {}): Promise<void> {
  const keyring = app.keyring();
  const networks = resolveNetworks(options.network);
  const count = resolveCount(options.count, app.settings.accountCount);
  const spin = spinner(`Reading balances on ${networks.length} network${networks.length > 1 ? "s" : ""}…`);
  let done = 0;
  const pricesPromise = app.prices().catch(() => undefined);
  const results = await Promise.all(
    networks.map(async (network): Promise<{ network: Network; holdings?: Holding[]; error?: unknown }> => {
      try {
        const accounts = await keyring.accounts(network, count);
        return { network, holdings: await app.adapter(network).balances(accounts) };
      } catch (error) {
        return { network, error };
      } finally {
        spin.update(`Reading balances… ${++done}/${networks.length} networks done`);
      }
    }),
  );
  const prices = await pricesPromise;
  spin.stop();

  let total = 0;
  let unpriced = false;
  const empty: string[] = [];
  const failed: Array<{ network: Network; error: unknown }> = [];
  for (const result of results) {
    if (!result.holdings) {
      failed.push({ network: result.network, error: result.error });
      continue;
    }
    const held = result.holdings.filter((holding) => holding.raw > 0n);
    if (!held.length) {
      empty.push(result.network.name);
      continue;
    }
    let subtotal = 0;
    const rows = held.map((holding) => {
      const usd = value(holding, prices);
      if (usd === undefined) unpriced = true;
      else subtotal += usd;
      const pending = holding.pending ? color.dim(` (${holding.pending > 0n ? "+" : ""}${formatAmount(holding.pending, holding.asset.decimals)} unconfirmed)`) : "";
      return [
        String(holding.account.id),
        `Account ${holding.account.id} ${color.dim(shortAddress(holding.account.address))}`,
        `${color.bold(holding.asset.symbol)} ${color.dim(holding.asset.name)}`,
        formatAmountGrouped(holding.raw, holding.asset.decimals) + pending,
        formatUsd(usd),
      ];
    });
    total += subtotal;
    print(heading(`${result.network.name}  ${color.dim(formatUsd(subtotal))}`));
    print(
      table([{ header: "ID", align: "right" }, { header: "Account" }, { header: "Asset" }, { header: "Amount", align: "right" }, { header: "Value", align: "right" }], rows),
    );
    for (const holding of held) {
      if (holding.note) print(`  ${symbols.warn} ${color.yellow(`Account ${holding.account.id}: ${holding.note}`)}`);
    }
  }

  print(heading("Total"));
  print(`  ${color.bold(formatUsd(total))}${unpriced ? color.dim("  (some assets have no price and aren't counted)") : ""}`);
  if (empty.length) print(color.dim(`  Nothing on: ${empty.join(", ")} (accounts 1–${count})`));
  for (const failure of failed) print(`  ${symbols.warn} ${failure.network.name}: couldn't read balances: ${describeError(failure.error)}`);
  if (prices && prices.ok.length) print(color.dim(`  USD prices: median of ${prices.ok.join(", ")}`));
  else print(`  ${symbols.warn} No price source answered: USD values are missing`);
}
