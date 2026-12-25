import { AppError, describeError, findCause } from "../core/errors.js";
import { color, print, symbols } from "../core/ui.js";

export function isPromptExit(error: unknown): boolean {
  return (error as { name?: string })?.name === "ExitPromptError";
}

/** Prints an error as one line plus an optional hint. Stack traces only with DEBUG=1. */
export function printError(error: unknown): void {
  if (isPromptExit(error)) {
    print(color.dim("Cancelled."));
    return;
  }
  const appError = findCause(error, (value): value is AppError => value instanceof AppError);
  print(`${symbols.fail} ${describeError(error)}`);
  if (appError?.hint) print(color.dim(`  ${appError.hint}`));
  if (!appError) {
    print(color.dim("  This looks like a bug or an unexpected answer from a network. Run again with DEBUG=1 for details."));
    if (process.env.DEBUG) console.error(error);
  }
}
