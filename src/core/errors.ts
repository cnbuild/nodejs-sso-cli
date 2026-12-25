/** A problem the user can act on. Its message is safe to print as-is. */
export class AppError extends Error {
  constructor(
    message: string,
    readonly hint?: string,
  ) {
    super(message);
    this.name = "AppError";
  }
}

export type EndpointErrorKind =
  | "timeout"
  | "network"
  | "rate-limit"
  | "auth"
  | "unsupported"
  | "http"
  | "bad-response"
  | "node"
  | "stale";

/**
 * One endpoint failed in a way another endpoint may not: a timeout, a rate limit, a server error, a missing method.
 * The pool moves to the next endpoint when it sees one.
 */
export class EndpointError extends Error {
  constructor(
    message: string,
    readonly kind: EndpointErrorKind,
    readonly status?: number,
  ) {
    super(message);
    this.name = "EndpointError";
  }
}

/** The endpoint is on a different chain. It is never used again in this session. */
export class WrongChainError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WrongChainError";
  }
}

/**
 * The chain itself refused: a revert, insufficient funds, an invalid transaction. Every honest endpoint would answer
 * the same, so this is not retried elsewhere.
 */
export class ChainError extends Error {
  constructor(
    message: string,
    readonly code?: number | string,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = "ChainError";
  }
}

const URL_PATTERN = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>`]+/gi;
const KEY_PATTERN = /(api[-_]?key|apikey|token|key)=([^&\s"']+)/gi;

/** Replaces every URL with its host, because RPC URLs often carry an API key in the path or query. */
export function redact(text: string): string {
  return text
    .replace(URL_PATTERN, (url) => {
      try {
        return new URL(url).host;
      } catch {
        return "[url]";
      }
    })
    .replace(KEY_PATTERN, "$1=[redacted]");
}

/** Walks an error's cause chain and returns the first error matching the predicate. */
export function findCause<T>(error: unknown, match: (value: unknown) => value is T): T | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 12 && current; depth++) {
    if (match(current)) return current;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

/** A one-line, URL-free description of any error, preferring the node's own reason. */
export function describeError(error: unknown): string {
  const app = findCause(error, (value): value is AppError => value instanceof AppError);
  if (app) return redact(app.message);
  const { details, shortMessage, message } = (error ?? {}) as { details?: unknown; shortMessage?: unknown; message?: unknown };
  const raw = typeof details === "string" && details ? details : shortMessage || message || String(error);
  const firstLine = String(raw).split("\n").find((line) => line.trim()) ?? "Unknown error";
  return redact(firstLine.trim()).slice(0, 300);
}
