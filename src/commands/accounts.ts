import { resolveCount, resolveNetworks, type App } from "../app.js";
import type { Network } from "../config/networks.js";
import { color, heading, print, table } from "../core/ui.js";

/** Lists Account 1…N of each network with its address and derivation path. */
export async function runAccounts(app: App, options: { network?: string; count?: string } = {}): Promise<void> {
  const keyring = app.keyring();
  const networks = resolveNetworks(options.network);
  const count = resolveCount(options.count, app.settings.accountCount);

  // EVM networks share one address per account, so they're shown together when several are selected.
  const evm = networks.filter((network) => network.family === "evm");
  const groups: Array<{ title: string; network: Network; note?: string }> = [];
  for (const network of networks) {
    if (network.family === "evm" && evm.length > 1) {
      if (network === evm[0]) {
        groups.push({ title: evm.map((entry) => entry.name).join(" · "), network, note: "Same addresses on every EVM network" });
      }
      continue;
    }
    groups.push({ title: network.name, network });
  }

  for (const group of groups) {
    const accounts = await keyring.accounts(group.network, count);
    print(heading(group.title));
    if (group.note) print(color.dim(`  ${group.note}`));
    if (group.network.family === "bitcoin") print(color.dim("  Native SegWit (BIP-84). The address shown is MetaMask's receive address /0/0; balances include every address of the account."));
    print(
      table(
        [{ header: "ID", align: "right" }, { header: "Account" }, { header: "Address" }, { header: "Derivation path" }],
        accounts.map((account) => [String(account.id), `Account ${account.id}`, account.address, color.dim(account.path)]),
      ),
    );
  }
  print();
  print(color.dim(`  ${count} account${count === 1 ? "" : "s"} per network. Show more with --count, or set ACCOUNT_COUNT in .env.`));
}
