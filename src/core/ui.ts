import pc from "picocolors";

export const color = pc;

export const symbols = {
  ok: pc.green("✔"),
  warn: pc.yellow("⚠"),
  fail: pc.red("✖"),
  info: pc.cyan("ℹ"),
  arrow: pc.dim("→"),
  dot: pc.dim("·"),
};

const ANSI = /\u001b\[[0-9;]*m/g;

export function visibleLength(text: string): number {
  return [...text.replace(ANSI, "")].length;
}

function pad(text: string, width: number, align: "left" | "right"): string {
  const gap = Math.max(0, width - visibleLength(text));
  return align === "right" ? " ".repeat(gap) + text : text + " ".repeat(gap);
}

export interface Column {
  header: string;
  align?: "left" | "right";
}

/** A plain aligned table. Cells may contain colors. */
export function table(columns: Column[], rows: string[][], indent = 2): string {
  const widths = columns.map((column, index) => Math.max(visibleLength(column.header), ...rows.map((row) => visibleLength(row[index] ?? ""))));
  const prefix = " ".repeat(indent);
  const line = (cells: string[]) =>
    prefix +
    cells
      .map((cell, index) => pad(cell, widths[index] ?? 0, columns[index]?.align ?? "left"))
      .join("  ")
      .trimEnd();
  const header = line(columns.map((column) => pc.bold(column.header)));
  const rule = prefix + widths.map((width) => pc.dim("─".repeat(width))).join("  ");
  return [header, rule, ...rows.map(line)].join("\n");
}

export function heading(text: string): string {
  return `\n${pc.bold(pc.cyan(text))}`;
}

export function shortAddress(address: string): string {
  return address.length > 16 ? `${address.slice(0, 8)}…${address.slice(-6)}` : address;
}

/** Where print() writes. Tests swap `write` to capture what a command shows. */
export const output = {
  write(text: string): void {
    process.stdout.write(text);
  },
};

export function print(text = ""): void {
  output.write(`${text}\n`);
}

export interface Spinner {
  update(text: string): void;
  stop(): void;
  succeed(text: string): void;
  warn(text: string): void;
  fail(text: string): void;
}

const FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

/** A small progress indicator on stderr. Silent when stderr isn't a terminal. */
export function spinner(initial: string): Spinner {
  const stream = process.stderr;
  const interactive = Boolean(stream.isTTY) && !process.env.CI;
  let text = initial;
  let frame = 0;
  let timer: NodeJS.Timeout | undefined;
  const render = () => {
    stream.write(`\r\u001b[2K${pc.cyan(FRAMES[frame++ % FRAMES.length]!)} ${text}`);
  };
  if (interactive) {
    render();
    timer = setInterval(render, 90);
    timer.unref();
  }
  const clear = () => {
    if (timer) clearInterval(timer);
    timer = undefined;
    if (interactive) stream.write("\r\u001b[2K");
  };
  const finish = (symbol: string, message: string) => {
    clear();
    print(`${symbol} ${message}`);
  };
  return {
    update(next) {
      text = next;
    },
    stop: clear,
    succeed: (message) => finish(symbols.ok, message),
    warn: (message) => finish(symbols.warn, message),
    fail: (message) => finish(symbols.fail, message),
  };
}

/** Runs `task` behind a spinner and always clears it. */
export async function withSpinner<T>(text: string, task: (spin: Spinner) => Promise<T>): Promise<T> {
  const spin = spinner(text);
  try {
    return await task(spin);
  } finally {
    spin.stop();
  }
}

export function formatMs(ms: number | undefined): string {
  return ms === undefined ? "—" : `${Math.round(ms)} ms`;
}

export function formatInteger(value: number | bigint): string {
  return value.toLocaleString("en-US");
}
