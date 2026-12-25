import { EndpointError } from "./errors.js";
import { assertHttpOk, httpRequest } from "./http.js";
import type { Endpoint } from "./pool.js";

export interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcEnvelope {
  jsonrpc?: string;
  id?: unknown;
  result?: unknown;
  error?: JsonRpcError | null;
}

let nextId = 1;

export function isEnvelope(value: unknown): value is JsonRpcEnvelope {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return "result" in value || "error" in value;
}

/**
 * Sends one JSON-RPC request and returns the envelope, so the caller can classify `error` itself.
 * `serialize`/`parse` can be swapped for bigint-safe versions (Solana).
 */
export async function postJsonRpc(
  endpoint: Endpoint,
  method: string,
  params: unknown,
  signal: AbortSignal,
  options: { timeoutMs?: number; serialize?: (payload: unknown) => string; parse?: (text: string) => unknown; jsonrpc?: "1.0" | "2.0" } = {},
): Promise<JsonRpcEnvelope> {
  const payload = { jsonrpc: options.jsonrpc ?? "2.0", id: nextId++, method, params };
  return postPayload(endpoint, payload, signal, options);
}

/** Sends a ready-made JSON-RPC payload (used by the Solana transport, whose payloads kit builds). */
export async function postPayload(
  endpoint: Endpoint,
  payload: unknown,
  signal: AbortSignal,
  options: { timeoutMs?: number; serialize?: (payload: unknown) => string; parse?: (text: string) => unknown } = {},
): Promise<JsonRpcEnvelope> {
  const response = await httpRequest(endpoint.url, {
    method: "POST",
    body: options.serialize ? options.serialize(payload) : payload,
    headers: { ...endpoint.headers, "content-type": "application/json" },
    timeoutMs: options.timeoutMs ?? 30_000,
    signal,
  });
  // Rate limits and auth refusals sometimes arrive as JSON-RPC envelopes with an HTTP error status: the status wins.
  if (response.status === 429 || response.status === 401 || response.status === 402 || response.status === 403) assertHttpOk(response);
  let body: unknown = response.json;
  if (options.parse && response.text) {
    try {
      body = options.parse(response.text);
    } catch {
      body = undefined;
    }
  }
  // Bitcoin Core answers RPC errors with HTTP 500 and a normal envelope, so the envelope is read before the status.
  if (isEnvelope(body)) return body;
  assertHttpOk(response);
  throw new EndpointError(response.text ? "the response isn't JSON-RPC" : "empty response", "bad-response", response.status);
}

/** Classifies node error messages that mean "this endpoint can't serve you", whatever the code. */
export function endpointKindFromMessage(message: string): EndpointError["kind"] {
  if (/rate.?limit|too many requests|request limit|limit exceeded|exceeded .*limit|quota|capacity|throttl|try again later|daily limit|credits/i.test(message)) {
    return "rate-limit";
  }
  if (/api.?key|personal token|unauthori[sz]ed|forbidden|not allowed|whitelist|permission|paid|upgrade|plan |tier|tenant|disabled/i.test(message)) return "auth";
  if (/method not found|not supported|unsupported|not available|does not exist|not implemented|unknown method|no such method/i.test(message)) {
    return "unsupported";
  }
  return "node";
}
