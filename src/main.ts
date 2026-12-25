import { Command } from "commander";
import { App } from "./app.js";
import { runAccounts } from "./commands/accounts.js";
import { runBalance } from "./commands/balance.js";
import { runCheck } from "./commands/check.js";
import { runMenu } from "./commands/menu.js";
import { isPromptExit, printError } from "./commands/output.js";
import { runTransfer, type TransferOptions } from "./commands/transfer.js";
import { shutdown } from "./core/http.js";

const NETWORK_HELP = "network(s): btc, eth, trx, pol, sol, bnb, base, arb, a comma-separated list, or all";

let app: App | undefined;
const getApp = () => (app ??= new App());

const program = new Command()
  .name("wallet")
  .description("Local multichain wallet for a MetaMask Secret Recovery Phrase.\nBitcoin · Ethereum · TRON · Polygon · Solana · BNB Smart Chain · Base · Arbitrum")
  .version("1.0.0")
  .showHelpAfterError();

program
  .command("check")
  .description("check the recovery phrase and the connection to every network")
  .option("-v, --verbose", "list every endpoint with its state")
  .action(async (options: { verbose?: boolean }) => {
    const ok = await runCheck(getApp(), options);
    if (!ok) process.exitCode = 1;
  });

program
  .command("accounts")
  .description("list the accounts of each network with their IDs, addresses and derivation paths")
  .option("-n, --network <names>", NETWORK_HELP, "all")
  .option("-c, --count <n>", "accounts per network (default: ACCOUNT_COUNT from .env)")
  .action((options: { network?: string; count?: string }) => runAccounts(getApp(), options));

program
  .command("balance")
  .alias("balances")
  .description("show every asset worth more than $0, with exact amounts and USD values")
  .option("-n, --network <names>", NETWORK_HELP, "all")
  .option("-c, --count <n>", "accounts per network (default: ACCOUNT_COUNT from .env)")
  .action((options: { network?: string; count?: string }) => runBalance(getApp(), options));

program
  .command("transfer")
  .alias("send")
  .description("send coins or tokens; asks for anything not given as an option")
  .option("-n, --network <name>", "btc, eth, trx, pol, sol, bnb, base or arb")
  .option("-a, --asset <symbol>", "BTC, ETH, TRX, POL, SOL, BNB, USDT or USDC")
  .option("-f, --from <id>", "account ID to send from (see the accounts command)")
  .option("-t, --to <address>", "recipient address")
  .option("-m, --amount <amount>", 'amount to send, or "max"')
  .option("-c, --count <n>", "accounts to choose from when asking")
  .option("-y, --yes", "send without asking for confirmation")
  .option("--dry-run", "check everything and show the review, but don't send")
  .action((options: TransferOptions) => runTransfer(getApp(), options));

program
  .command("menu", { isDefault: true })
  .description("interactive menu (the default when no command is given)")
  .action(() => runMenu(getApp()));

try {
  await program.parseAsync(process.argv);
} catch (error) {
  printError(error);
  process.exitCode = isPromptExit(error) ? 130 : 1;
} finally {
  // Background health probes may still be in flight; they're no longer needed.
  shutdown.abort();
}
