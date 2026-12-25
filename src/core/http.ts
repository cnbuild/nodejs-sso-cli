import { EndpointError } from "./errors.js";

export interface HttpResponse {
  status: number;
  text: string;
  /** Parsed body, or undefined when the body isn't JSON. */
  json: unknown;
}

export interface HttpRequest {
  method?: "GET" | "POST";
  /** A string is sent as-is, anything else as JSON. */
  body?: unknown;
  headers?: Record<string, string>;
  timeoutMs: number;
  signal?: AbortSignal;
  /** Responses larger than this are refused, so a misbehaving endpoint can't exhaust memory. */
  maxBytes?: number;
}

const DEFAULT_MAX_BYTES = 8 * 1024 * 1024;

/** Aborted when the program is done, so requests still in flight (background health probes) don't delay the exit. */
export const shutdown = new AbortController();
const USER_AGENT = "wallet-cli/1.0";

export function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "invalid-url";
  }
}

function networkErrorKind(error: unknown): { kind: "timeout" | "network"; reason: string } {
  const name = (error as { name?: string })?.name;
  if (name === "TimeoutError") return { kind: "timeout", reason: "timed out" };
  const cause = (error as { cause?: { code?: string; message?: string } })?.cause;
  const code = cause?.code ?? (error as { code?: string })?.code;
  if (code === "UND_ERR_CONNECT_TIMEOUT" || code === "ETIMEDOUT") return { kind: "timeout", reason: "connection timed out" };
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") return { kind: "network", reason: "host not found (DNS)" };
  if (code === "ECONNREFUSED") return { kind: "network", reason: "connection refused" };
  if (code === "ECONNRESET" || code === "UND_ERR_SOCKET") return { kind: "network", reason: "connection reset" };
  if (code && /CERT|SSL|TLS/i.test(code)) return { kind: "network", reason: `TLS certificate problem (${code})` };
  return { kind: "network", reason: code ? `network error (${code})` : "network error" };
}

async function readLimited(response: Response, maxBytes: number): Promise<string> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new EndpointError(`Response too large (${declared} bytes)`, "bad-response", response.status);
  }
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new EndpointError(`Response too large (over ${maxBytes} bytes)`, "bad-response", response.status);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Sends one HTTP request. Network failures and timeouts become EndpointError; any HTTP status is returned so the
 * caller can read the body of an error response (JSON-RPC errors often come with status 400 or 500).
 */
export async function httpRequest(url: string, request: HttpRequest): Promise<HttpResponse> {
  if (!/^https:\/\//i.test(url) && !/^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?\//i.test(url)) {
    throw new EndpointError("Only https endpoints are allowed (plain http only for localhost)", "unsupported");
  }
  const signals = [AbortSignal.timeout(request.timeoutMs), shutdown.signal];
  if (request.signal) signals.push(request.signal);
  const isText = typeof request.body === "string";
  const headers: Record<string, string> = { accept: "application/json", "user-agent": USER_AGENT, ...request.headers };
  if (request.body !== undefined && !headers["content-type"]) headers["content-type"] = isText ? "text/plain" : "application/json";

  let response: Response;
  try {
    response = await fetch(url, {
      method: request.method ?? (request.body === undefined ? "GET" : "POST"),
      headers,
      body: request.body === undefined ? undefined : isText ? (request.body as string) : JSON.stringify(request.body),
      signal: AbortSignal.any(signals),
      redirect: "error", // A redirect could silently move a request, and its API key, to another host.
    });
  } catch (error) {
    if (request.signal?.aborted) throw error;
    const { kind, reason } = networkErrorKind(error);
    throw new EndpointError(reason, kind);
  }

  let text: string;
  try {
    text = await readLimited(response, request.maxBytes ?? DEFAULT_MAX_BYTES);
  } catch (error) {
    if (error instanceof EndpointError) throw error;
    const { kind, reason } = networkErrorKind(error);
    throw new EndpointError(`${reason} while reading the response`, kind, response.status);
  }
  let json: unknown;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = undefined;
  }
  return { status: response.status, text, json };
}

/** Throws the matching EndpointError for an unsuccessful HTTP status. */
export function assertHttpOk(response: HttpResponse): void {
  const { status } = response;
  if (status >= 200 && status < 300) return;
  const snippet = response.text.replace(/\s+/g, " ").slice(0, 120);
  if (status === 429) throw new EndpointError("rate limited (HTTP 429)", "rate-limit", status);
  if (status === 401 || status === 402 || status === 403) {
    throw new EndpointError(`access refused (HTTP ${status})${snippet ? `: ${snippet}` : ""}`, "auth", status);
  }
  if (status === 404 || status === 405 || status === 410) throw new EndpointError(`not available (HTTP ${status})`, "unsupported", status);
  throw new EndpointError(`HTTP ${status}${snippet ? `: ${snippet}` : ""}`, "http", status);
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Runs `worker` over `items` with at most `limit` in flight, keeping the input order in the output. */
export async function mapLimit<T, R>(items: readonly T[], limit: number, worker: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const run = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await worker(items[index] as T, index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
  return results;
}
