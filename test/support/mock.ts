// Local stand-ins for blockchain APIs, so the transfer code can run end to end (plan, sign, broadcast, follow)
// without touching a real network. Plain http is allowed for 127.0.0.1 only.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { Settings } from "../../src/config/env.js";
import type { BitcoinApiKind, NetworkId } from "../../src/config/networks.js";
import type { PriceBook } from "../../src/core/prices.js";

export interface MockRequest {
  method: string;
  path: string;
  body: string;
  json: any;
}

/** A reply with an explicit status, or a plain-text body. */
export class Reply {
  constructor(
    readonly status: number,
    readonly body: unknown,
  ) {}
}

/** A JSON-RPC error answer. */
export class RpcFailure extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
  }
}

/** JSON with bigints written as plain integers (as nodes do), so large values keep every digit. */
function stringify(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => (typeof item === "bigint" ? `__big__${item}` : item)).replace(/"__big__(-?\d+)"/g, "$1");
}

export interface MockServer {
  url: string;
  requests: MockRequest[];
  close(): Promise<void>;
}

export async function startServer(handler: (request: MockRequest) => unknown): Promise<MockServer> {
  const requests: MockRequest[] = [];
  const server = createServer(async (incoming, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of incoming) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks).toString("utf8");
    let json: unknown;
    try {
      json = body ? JSON.parse(body) : undefined;
    } catch {
      json = undefined;
    }
    const request: MockRequest = { method: incoming.method ?? "GET", path: incoming.url ?? "/", body, json };
    requests.push(request);
    try {
      const result = await handler(request);
      const reply = result instanceof Reply ? result : new Reply(200, result);
      const isText = typeof reply.body === "string";
      response.writeHead(reply.status, { "content-type": isText ? "text/plain" : "application/json" });
      response.end(isText ? (reply.body as string) : stringify(reply.body));
    } catch (error) {
      response.writeHead(500, { "content-type": "text/plain" });
      response.end(String((error as Error)?.stack ?? error));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** Dispatches JSON-RPC calls by method name. A thrown RpcFailure becomes a JSON-RPC error. */
export function jsonRpc(methods: Record<string, (params: any[]) => unknown>) {
  return async (request: MockRequest) => {
    const call = request.json as { id: unknown; method: string; params?: any[] };
    const handler = methods[call.method];
    if (!handler) return { jsonrpc: "2.0", id: call.id, error: { code: -32601, message: `Method not found: ${call.method}` } };
    try {
      return { jsonrpc: "2.0", id: call.id, result: await handler(call.params ?? []) };
    } catch (error) {
      if (error instanceof RpcFailure) return { jsonrpc: "2.0", id: call.id, error: { code: error.code, message: error.message, data: error.data } };
      throw error;
    }
  };
}

/** Settings whose only endpoints for `network` are the given local URLs. */
export function mockSettings(network: NetworkId, urls: Array<{ url: string; kind?: BitcoinApiKind }>): Settings {
  const custom: Settings["custom"] = { bitcoin: [], ethereum: [], tron: [], polygon: [], solana: [], bsc: [], base: [], arbitrum: [] };
  custom[network] = urls.map((entry, index) => ({ url: entry.url, label: `mock-${index + 1}`, operator: `Mock ${index + 1}`, kind: entry.kind }));
  return { accountCount: 5, reserveUsd: 0.5, preferCustomRpc: true, custom };
}

export function fixedPrices(prices: Partial<Record<string, number>>): PriceBook {
  return {
    usd: (symbol) => prices[symbol],
    sources: () => 1,
    isFallback: () => false,
    ok: ["test"],
    failed: [],
  };
}
