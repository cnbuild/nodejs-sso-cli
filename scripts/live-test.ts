// Read-only checks against the real networks. Connects to every network, reads balances, and prepares transfers
// (fees, simulations, "max" maths) from well-known funded addresses. Nothing is ever signed or sent: the prepared
// transfers are only printed. Run with `npm run live-test`.
import { generateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { createAdapter } from "../src/chains/index.js";
import type { ChainAdapter, PlanContext } from "../src/chains/types.js";
import { loadSettings } from "../src/config/env.js";
import { NETWORKS, type AssetConfig, type Network } from "../src/config/networks.js";
import { formatAmountGrouped, formatUsd, rawToUsd } from "../src/core/amount.js";
import { AppError, describeError } from "../src/core/errors.js";
import { shutdown } from "../src/core/http.js";
import { getPrices } from "../src/core/prices.js";
import { color, symbols } from "../src/core/ui.js";
import { KeyRing, type DerivedAccount } from "../src/wallet/derive.js";

/** The public BIP-39 test phrase. Its accounts are known to everyone: never send real value to them. */
const TEST_PHRASE = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

/** Large exchange wallets that hold these assets, so "max" can be priced end to end. Used read-only. */
const FUNDED: Partial<Record<Network["id"], string>> = {
  ethereum: "0xF977814e90dA44bFA03b6295A0616a897441aceC",
  bsc: "0xF977814e90dA44bFA03b6295A0616a897441aceC",
  polygon: "0xF977814e90dA44bFA03b6295A0616a897441aceC",
  base: "0xF977814e90dA44bFA03b6295A0616a897441aceC",
  arbitrum: "0xF977814e90dA44bFA03b6295A0616a897441aceC",
  tron: "TV6MuMXfmLbBqPZvBHdwFsDnQeVfnmiuSi",
  solana: "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM",
};

const keyring = KeyRing.fromMnemonic(TEST_PHRASE);
/** A brand-new wallet as the recipient, so the "new account" paths run (Solana token account rent, TRON activation). */
const recipients = KeyRing.fromMnemonic(generateMnemonic(wordlist));
const settings = loadSettings();
const amount = (raw: bigint, asset: AssetConfig) => `${formatAmountGrouped(raw, asset.decimals)} ${asset.symbol}`;
let problems = 0;

function external(address: string): DerivedAccount {
  return { id: 0, index: -1, address, path: "(external, read-only)" };
}

async function checkNetwork(network: Network, ctx: PlanContext): Promise<string[]> {
  const lines: string[] = [];
  const adapter: ChainAdapter = createAdapter(network, settings);
  const health = await adapter.health("quorum");
  const { report } = health;
  const ok = report.healthy > 0;
  if (!ok) problems++;
  lines.push(`${ok ? symbols.ok : symbols.fail} ${color.bold(network.name)}: ${report.healthy}/${report.endpoints.length} endpoints healthy${report.best ? ` · best ${report.best.endpoint.label}` : ""}`);
  for (const warning of health.warnings) lines.push(`    ${symbols.warn} ${warning}`);
  if (!ok) return lines;

  // Balances: the test phrase's first account, plus the funded address.
  const accounts: DerivedAccount[] = [await keyring.account(network, 0)];
  const funded = FUNDED[network.id];
  if (funded) accounts.push(external(funded));
  try {
    const holdings = await adapter.balances(accounts);
    for (const account of accounts) {
      const held = holdings.filter((holding) => holding.account === account && holding.raw > 0n);
      const text = held.length ? held.map((holding) => amount(holding.raw, holding.asset)).join(", ") : "empty";
      lines.push(`    ${symbols.ok} balance of ${account.address}: ${text}`);
    }
  } catch (error) {
    problems++;
    lines.push(`    ${symbols.fail} balances: ${describeError(error)}`);
  }

  // Prepared transfers, never sent.
  const from = network.family === "bitcoin" ? accounts[0]! : funded ? external(funded) : undefined;
  if (!from) return lines;
  const to = (await recipients.account(network, 0)).address;
  for (const asset of [network.native, ...network.tokens]) {
    try {
      const plan = await adapter.plan({ account: from, asset, to, amount: "max" }, ctx);
      const price = ctx.prices.usd(asset.price);
      const usd = price ? ` (${formatUsd(rawToUsd(plan.amount, asset.decimals, price))})` : "";
      const reserve = plan.reserve === undefined ? "" : `, keeps ${amount(plan.reserve, network.native)}`;
      lines.push(`    ${symbols.ok} max ${asset.symbol}: would send ${amount(plan.amount, asset)}${usd}, fee ${plan.feeIsUpperBound ? "up to " : ""}${amount(plan.fee, network.native)}${reserve}`);
      for (const warning of plan.warnings) lines.push(`        ${color.dim(warning)}`);
    } catch (error) {
      if (error instanceof AppError) {
        lines.push(`    ${symbols.info} max ${asset.symbol}: refused as expected for this account: ${describeError(error)}`);
      } else {
        problems++;
        lines.push(`    ${symbols.fail} max ${asset.symbol}: ${describeError(error)}`);
      }
    }
  }
  return lines;
}

console.log(color.dim("Read-only: nothing is signed or sent.\n"));
const prices = await getPrices();
console.log(`${prices.ok.length ? symbols.ok : symbols.fail} prices from ${prices.ok.join(", ") || "no source"}\n`);
if (!prices.ok.length) problems++;
const ctx: PlanContext = { prices, reserveUsd: settings.reserveUsd, keyring };
const results = await Promise.all(
  NETWORKS.map((network) =>
    checkNetwork(network, ctx).catch((error: unknown) => {
      problems++;
      return [`${symbols.fail} ${network.name}: ${describeError(error)}`];
    }),
  ),
);
for (const lines of results) console.log(`${lines.join("\n")}\n`);
console.log(problems ? `${symbols.fail} ${problems} problem${problems > 1 ? "s" : ""}` : `${symbols.ok} all checks passed`);
process.exitCode = problems ? 1 : 0;
shutdown.abort();
