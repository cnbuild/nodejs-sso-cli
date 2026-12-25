import { select } from "@inquirer/prompts";
import type { App } from "../app.js";
import { NETWORKS } from "../config/networks.js";
import { color, print } from "../core/ui.js";
import { runAccounts } from "./accounts.js";
import { runBalance } from "./balance.js";
import { runCheck } from "./check.js";
import { printError } from "./output.js";
import { runTransfer } from "./transfer.js";

async function pickNetworks(): Promise<string> {
  return select({
    message: "Which network?",
    pageSize: 10,
    choices: [{ name: "All networks", value: "all" }, ...NETWORKS.map((network) => ({ name: network.name, value: network.id }))],
  });
}

/** The interactive menu shown by `npm start`. Errors are shown and the menu comes back; Ctrl+C leaves. */
export async function runMenu(app: App): Promise<void> {
  print(`${color.bold("Wallet CLI")} ${color.dim("· Bitcoin · Ethereum · TRON · Polygon · Solana · BNB Smart Chain · Base · Arbitrum")}`);
  for (;;) {
    print();
    const action = await select({
      message: "What would you like to do?",
      choices: [
        { name: "Check network connections", value: "check" },
        { name: "Show accounts", value: "accounts" },
        { name: "Show balances", value: "balance" },
        { name: "Transfer", value: "transfer" },
        { name: "Exit", value: "exit" },
      ],
    });
    if (action === "exit") return;
    try {
      if (action === "check") await runCheck(app);
      else if (action === "accounts") await runAccounts(app, { network: await pickNetworks() });
      else if (action === "balance") await runBalance(app, { network: await pickNetworks() });
      else await runTransfer(app);
    } catch (error) {
      if ((error as { name?: string })?.name === "ExitPromptError") throw error;
      printError(error);
    }
  }
}
