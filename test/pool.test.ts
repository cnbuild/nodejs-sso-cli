import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ChainError, EndpointError, WrongChainError } from "../src/core/errors.js";
import { EndpointPool, PoolExhaustedError, pickDistinct, type Endpoint, type PoolOptions } from "../src/core/pool.js";

interface Behaviour {
  operator?: string;
  wrongChain?: boolean;
  height?: number;
  /** Probe delays order the endpoints: the pool ranks by measured latency. */
  probeMs?: number;
  /** Delay of the identity check, per attempt (first call, second call, …). */
  identifyMs?: number[];
}

const wait = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(signal.reason);
      },
      { once: true },
    );
  });

function makePool(behaviours: Record<string, Behaviour>, options: Partial<PoolOptions<Endpoint>> = {}) {
  const endpoints: Endpoint[] = Object.entries(behaviours).map(([name, behaviour]) => ({
    url: `memory://${name}`,
    label: name,
    operator: behaviour.operator ?? name,
    custom: false,
  }));
  const identifyCalls = new Map<string, number>();
  const pool = new EndpointPool<Endpoint>({
    name: "Testnet",
    endpoints,
    preferCustom: true,
    maxLag: 5,
    probeTimeoutMs: 250,
    requestTimeoutMs: 2_000,
    identify: async (endpoint, signal) => {
      const behaviour = behaviours[endpoint.label]!;
      const call = identifyCalls.get(endpoint.label) ?? 0;
      identifyCalls.set(endpoint.label, call + 1);
      await wait(behaviour.identifyMs?.[call] ?? 0, signal);
      if (behaviour.wrongChain) throw new WrongChainError("chain ID 56, expected 1");
    },
    probe: async (endpoint, signal) => {
      const behaviour = behaviours[endpoint.label]!;
      await wait(behaviour.probeMs ?? 0, signal);
      return { height: behaviour.height ?? 1_000 };
    },
    ...options,
  });
  const status = (label: string) => pool.report().endpoints.find((entry) => entry.endpoint.label === label)!;
  return { pool, status, identifyCalls };
}

describe("endpoint pool", () => {
  it("never uses an endpoint that serves another chain", async () => {
    const { pool, status } = makePool({ a: { wrongChain: true }, b: {} });
    await pool.refresh("all");
    assert.equal(status("a").status, "wrong-chain");
    assert.equal(status("b").status, "healthy");
    const used: string[] = [];
    await pool.run(async (endpoint) => used.push(endpoint.label));
    assert.deepEqual(used, ["b"]);
  });

  it("sets aside an endpoint that trails the others", async () => {
    const { pool, status } = makePool({ a: { height: 1_000 }, b: { height: 990 }, c: { height: 999 } });
    await pool.refresh("all");
    assert.equal(status("b").status, "lagging");
    assert.equal(status("b").lag, 10);
    assert.equal(status("c").status, "healthy");
    assert.ok(!pool.usable().some((endpoint) => endpoint.label === "b"));
  });

  it("distrusts a single operator that claims to be far ahead of all others", async () => {
    const { pool, status } = makePool({ a: { height: 9_999 }, b: { height: 1_000 }, c: { height: 1_001 } });
    await pool.refresh("all");
    assert.equal(pool.referenceHeight, 1_001);
    assert.equal(status("a").status, "ahead");
    assert.equal(status("b").status, "healthy");
  });

  it("fails over on endpoint trouble, but returns a chain's refusal at once", async () => {
    const { pool } = makePool({ a: {}, b: { probeMs: 40 } });
    await pool.refresh("all");
    const value = await pool.run(async (endpoint) => {
      if (endpoint.label === "a") throw new EndpointError("HTTP 502", "http", 502);
      return endpoint.label;
    });
    assert.equal(value, "b");

    const used: string[] = [];
    await assert.rejects(
      pool.run(async (endpoint) => {
        used.push(endpoint.label);
        throw new ChainError("execution reverted: transfer amount exceeds balance");
      }),
      ChainError,
    );
    assert.equal(used.length, 1, "a revert is not retried elsewhere");
  });

  it("asks a second endpoint when the first stalls, takes the first answer and cancels the other", async () => {
    const { pool, status } = makePool({ a: {}, b: { probeMs: 40 } });
    await pool.refresh("all");
    let cancelled = false;
    const started = Date.now();
    const value = await pool.run(
      async (endpoint, signal) => {
        if (endpoint.label === "a") {
          signal.addEventListener("abort", () => (cancelled = true));
          await wait(3_000, signal);
        }
        return endpoint.label;
      },
      { hedgeMs: 100 },
    );
    assert.equal(value, "b");
    assert.ok(Date.now() - started < 1_500, "didn't wait for the stalled endpoint");
    await wait(10);
    assert.ok(cancelled, "the stalled call was cancelled");
    assert.equal(status("a").status, "healthy", "a cancelled call doesn't count against the endpoint");
  });

  it("runs one endpoint at a time when hedging is off", async () => {
    const { pool } = makePool({ a: {}, b: { probeMs: 40 } });
    await pool.refresh("all");
    const events: string[] = [];
    const value = await pool.run(
      async (endpoint) => {
        events.push(`start ${endpoint.label}`);
        if (endpoint.label === "a") {
          await wait(300);
          events.push("a failed");
          throw new EndpointError("timed out", "timeout");
        }
        return endpoint.label;
      },
      { hedgeMs: false },
    );
    assert.equal(value, "b");
    assert.deepEqual(events, ["start a", "a failed", "start b"]);
  });

  it("rests a rate-limited endpoint and ranks it last", async () => {
    const { pool, status } = makePool({ a: {}, b: { probeMs: 40 } });
    await pool.refresh("all");
    await pool.run(async (endpoint) => {
      if (endpoint.label === "a") throw new EndpointError("rate limited (HTTP 429)", "rate-limit", 429);
      return endpoint.label;
    });
    assert.equal(status("a").status, "failing");
    assert.deepEqual(pool.usable().map((endpoint) => endpoint.label), ["b", "a"]);
  });

  it("skips an endpoint for a method it doesn't offer, without marking it down", async () => {
    const { pool, status } = makePool({ a: {}, b: { probeMs: 40 } });
    await pool.refresh("all");
    const calls: string[] = [];
    const call = (op: string) =>
      pool.run(
        async (endpoint) => {
          calls.push(`${op}@${endpoint.label}`);
          if (endpoint.label === "a" && op === "trace") throw new EndpointError("method not found", "unsupported");
          return endpoint.label;
        },
        { op },
      );
    assert.equal(await call("trace"), "b");
    assert.equal(await call("trace"), "b");
    assert.equal(await call("balance"), "a");
    assert.deepEqual(calls, ["trace@a", "trace@b", "trace@b", "balance@a"]);
    assert.equal(status("a").status, "healthy");
  });

  it("gives an endpoint that timed out during a full check a second, longer try", async () => {
    const { pool, status, identifyCalls } = makePool({ slow: { identifyMs: [400, 300] }, b: {} });
    await pool.refresh("all");
    assert.equal(identifyCalls.get("slow"), 2);
    assert.equal(status("slow").status, "healthy");
  });

  it("reports every endpoint failing as one clear error", async () => {
    const { pool } = makePool({ a: {}, b: {} });
    await pool.refresh("all");
    await assert.rejects(
      pool.run(
        async () => {
          throw new EndpointError("connection reset", "network");
        },
        { what: "reading balances" },
      ),
      (error: Error) => error instanceof PoolExhaustedError && /every endpoint failed while reading balances \(2 tried\)/.test(error.message),
    );
  });

  it("spreads cross-checks and broadcasts over different operators", () => {
    const endpoints = [
      { url: "1", label: "1", operator: "X", custom: false },
      { url: "2", label: "2", operator: "X", custom: false },
      { url: "3", label: "3", operator: "Y", custom: false },
      { url: "4", label: "4", operator: "Z", custom: false },
    ];
    assert.deepEqual(pickDistinct(endpoints, 3).map((endpoint) => endpoint.label), ["1", "3", "4"]);
    assert.deepEqual(pickDistinct(endpoints, 4).map((endpoint) => endpoint.label), ["1", "3", "4", "2"]);
  });
});
