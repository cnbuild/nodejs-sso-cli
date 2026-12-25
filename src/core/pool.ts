import { AppError, ChainError, EndpointError, WrongChainError, describeError } from "./errors.js";

/**
 * One RPC endpoint. `url` may carry an API key, so only `label` is ever printed.
 */
export interface Endpoint {
  url: string;
  label: string;
  /** Organization running it. Broadcasts and cross-checks prefer different operators. */
  operator: string;
  /** Added by the user in .env. */
  custom: boolean;
  /** What the operator says it logs. Ranks behind an otherwise equal endpoint. */
  tracking?: "none" | "limited" | "yes";
  headers?: Readonly<Record<string, string>>;
}

export interface ProbeResult {
  height: number;
  /** Unix seconds of the newest block, when the probe can tell. */
  time?: number;
  /** The node itself says it is behind the network. */
  behind?: boolean;
}

export type EndpointStatus = "unchecked" | "healthy" | "lagging" | "ahead" | "failing" | "wrong-chain";

export interface EndpointReport<E extends Endpoint> {
  endpoint: E;
  status: EndpointStatus;
  height?: number;
  /** Blocks behind the reference height (negative: ahead). */
  lag?: number;
  latencyMs?: number;
  detail?: string;
}

export interface PoolReport<E extends Endpoint> {
  name: string;
  referenceHeight?: number;
  endpoints: EndpointReport<E>[];
  healthy: number;
  healthyOperators: number;
  best?: EndpointReport<E>;
  /** Every endpoint looked stale by the local clock, so block times were ignored. */
  clockSuspect: boolean;
}

export interface PoolOptions<E extends Endpoint> {
  name: string;
  endpoints: readonly E[];
  preferCustom: boolean;
  /** Blocks an endpoint may trail the best one before it is set aside. */
  maxLag: number;
  /** Blocks one endpoint may lead all others before it is distrusted. Default: 10 × maxLag. */
  maxLead?: number;
  /** How old the newest block may be when the probe reports block times. */
  maxBlockAgeSec?: number;
  /** Proves the endpoint serves the expected chain. Throws WrongChainError if it doesn't. Runs once. */
  identify(endpoint: E, signal: AbortSignal): Promise<void>;
  /** Reads the chain head. Runs on every health refresh. */
  probe(endpoint: E, signal: AbortSignal): Promise<ProbeResult>;
  /** For pools whose endpoints differ in what they can do (Bitcoin). */
  supports?(endpoint: E, capability: string): boolean;
  requestTimeoutMs?: number;
  probeTimeoutMs?: number;
}

export interface RunOptions {
  /** Only endpoints that support this (see PoolOptions.supports). */
  capability?: string;
  /** Operation name. An endpoint that refuses it is skipped for it later, without being marked as down. */
  op?: string;
  timeoutMs?: number;
  /** Overall time budget across failovers. */
  deadlineMs?: number;
  /** For messages: "reading balances". */
  what?: string;
  /**
   * When the endpoint hasn't answered after this many ms, `run` starts the same call on the next endpoint too and takes
   * whichever answers first. Default: about three times the endpoint's usual latency. `false` for calls that must not
   * run twice (a broadcast whose refusal must come back with its reason).
   */
  hedgeMs?: number | false;
  /** Cancels the call. A cancelled call doesn't count against the endpoint's health. */
  signal?: AbortSignal;
}

export type Attempt<T, E> = { endpoint: E; ok: true; value: T } | { endpoint: E; ok: false; error: unknown };

/** Every endpoint of a network failed, or none is usable. */
export class PoolExhaustedError extends AppError {
  constructor(message: string) {
    super(message, "Run `npm run check` to see each endpoint's state. Check your internet connection, or add your own RPC URL in .env.");
    this.name = "PoolExhaustedError";
  }
}

interface Health {
  identity?: Promise<void>;
  probing?: Promise<boolean>;
  verified: boolean;
  wrongChain?: string;
  probe?: ProbeResult;
  probedAt: number;
  latencyMs?: number;
  lastError?: string;
  lastKind?: EndpointError["kind"];
  failures: number;
  openUntil: number;
  inFlight: number;
  /** Operations this endpoint refused (method not offered, needs a paid key, …). */
  unsupported: Set<string>;
}

const HEALTH_TTL_MS = 60_000;
const MAX_IN_FLIGHT = 4;
const QUORUM = 3;
const QUORUM_GRACE_MS = 350;
/** At most this many endpoints work on one `run` call at the same time. */
const MAX_HEDGED = 3;
const HEDGE_MIN_MS = 1_000;
const HEDGE_MAX_MS = 5_000;

/**
 * A set of interchangeable endpoints for one network.
 *
 * - Each endpoint must prove once that it serves the right chain (chain ID, genesis hash, checkpoints). One that
 *   doesn't is never used again.
 * - Health probes rank endpoints by freshness and latency. Endpoints that trail the network, or claim to lead it by
 *   an implausible margin, are set aside.
 * - Calls fail over to the next endpoint only on endpoint trouble (timeout, rate limit, server error). A refusal by
 *   the chain itself (revert, insufficient funds) is returned at once: every honest endpoint would say the same.
 * - A failing endpoint is rested with exponential backoff (circuit breaker), then tried again.
 */
export class EndpointPool<E extends Endpoint> {
  readonly name: string;
  private readonly states = new Map<E, Health>();
  private reference?: number;
  private staleByTime = new Set<E>();
  private clockSuspect = false;
  private refreshedAt = 0;
  private refreshing?: Promise<void>;

  constructor(private readonly options: PoolOptions<E>) {
    this.name = options.name;
    for (const endpoint of options.endpoints) {
      this.states.set(endpoint, { verified: false, probedAt: 0, failures: 0, openUntil: 0, inFlight: 0, unsupported: new Set() });
    }
  }

  get endpoints(): readonly E[] {
    return this.options.endpoints;
  }

  get referenceHeight(): number | undefined {
    return this.reference;
  }

  /**
   * Probes every endpoint. `quorum` returns as soon as a few healthy endpoints answered. `all` waits for every one and
   * gives those that timed out or lost the connection a second try with twice the time, so that a slow moment on the
   * line isn't reported as an outage.
   */
  async refresh(mode: "quorum" | "all" = "quorum"): Promise<void> {
    const tasks = this.options.endpoints.map((endpoint) => this.probeEndpoint(endpoint));
    if (mode === "all") {
      await Promise.all(tasks);
      const retry = this.options.endpoints.filter((endpoint) => {
        const state = this.state(endpoint);
        return !state.probe && !state.wrongChain && (state.lastKind === "timeout" || state.lastKind === "network");
      });
      const timeoutMs = 2 * (this.options.probeTimeoutMs ?? 10_000);
      await Promise.all(retry.map((endpoint) => this.probeEndpoint(endpoint, timeoutMs)));
    } else {
      await waitForQuorum(tasks, Math.min(QUORUM, tasks.length), QUORUM_GRACE_MS);
    }
    this.refreshedAt = Date.now();
  }

  /** Makes sure endpoint health is recent before a call. */
  async ready(): Promise<void> {
    if (Date.now() - this.refreshedAt < HEALTH_TTL_MS) return;
    this.refreshing ??= this.refresh("quorum").finally(() => {
      this.refreshing = undefined;
    });
    await this.refreshing;
  }

  /**
   * Runs `fn` on the best endpoint, failing over to the next on endpoint trouble. If the endpoint stalls, the same call
   * also starts on the next one (see RunOptions.hedgeMs) and the first answer wins; the others are cancelled.
   */
  async run<T>(fn: (endpoint: E, signal: AbortSignal) => Promise<T>, options: RunOptions = {}): Promise<T> {
    await this.ready();
    const deadline = Date.now() + (options.deadlineMs ?? 60_000);
    const tried = new Set<E>();
    const cancel = new AbortController();
    const signal = options.signal ? AbortSignal.any([options.signal, cancel.signal]) : cancel.signal;
    const running = new Map<E, Promise<Attempt<T, E>>>();
    let attempts = 0;
    let last: unknown;
    const nextCandidate = () =>
      Date.now() < deadline ? this.usable(options.capability, options.op).find((candidate) => !tried.has(candidate)) : undefined;
    const start = (endpoint: E) => {
      tried.add(endpoint);
      attempts++;
      const attempt = this.attempt(endpoint, fn, { ...options, signal }).then(
        (value): Attempt<T, E> => ({ endpoint, ok: true, value }),
        (error: unknown): Attempt<T, E> => ({ endpoint, ok: false, error }),
      );
      running.set(endpoint, attempt);
    };
    try {
      for (;;) {
        if (options.signal?.aborted) throw new EndpointError("cancelled", "timeout");
        if (!running.size) {
          const endpoint = nextCandidate();
          if (!endpoint) break;
          start(endpoint);
        }
        // Hedge only while another endpoint is available to take over, so an idle wait never spins.
        const backup = options.hedgeMs !== false && running.size < MAX_HEDGED ? nextCandidate() : undefined;
        const outcome = await raceWithTimer([...running.values()], backup ? this.hedgeDelay([...running.keys()], options.hedgeMs) : undefined);
        if (outcome === "timer") {
          if (backup) start(backup);
          continue;
        }
        running.delete(outcome.endpoint);
        if (outcome.ok) return outcome.value;
        if (!isEndpointFailure(outcome.error)) throw outcome.error;
        last = outcome.error;
        // Replace the failed endpoint right away, without waiting for the hedge delay.
        if (running.size && options.hedgeMs !== false) {
          const replacement = nextCandidate();
          if (replacement) start(replacement);
        }
      }
    } finally {
      cancel.abort(); // Stops any hedged call still running.
    }
    throw this.exhausted(attempts, last, options);
  }

  /**
   * Runs `fn` on up to `count` endpoints at once, preferring different operators. Used to cross-check values that
   * matter (nonces, balances for "max") and to broadcast through several independent networks of nodes.
   */
  async runMany<T>(fn: (endpoint: E, signal: AbortSignal) => Promise<T>, options: RunOptions & { count: number }): Promise<Attempt<T, E>[]> {
    await this.ready();
    const chosen = pickDistinct(this.usable(options.capability, options.op), options.count);
    if (!chosen.length) throw this.exhausted(0, undefined, options);
    return Promise.all(
      chosen.map(async (endpoint): Promise<Attempt<T, E>> => {
        try {
          return { endpoint, ok: true, value: await this.attempt(endpoint, fn, options) };
        } catch (error) {
          return { endpoint, ok: false, error };
        }
      }),
    );
  }

  /** One call on one endpoint, with identity check, timeout and health bookkeeping. */
  async attempt<T>(endpoint: E, fn: (endpoint: E, signal: AbortSignal) => Promise<T>, options: RunOptions = {}): Promise<T> {
    const state = this.state(endpoint);
    await this.verify(endpoint);
    if (options.signal?.aborted) throw new EndpointError("cancelled", "timeout");
    const timeout = AbortSignal.timeout(options.timeoutMs ?? this.options.requestTimeoutMs ?? 15_000);
    const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
    state.inFlight++;
    const started = performance.now();
    try {
      const value = await withSignal(fn(endpoint, signal), signal);
      this.noteSuccess(state, performance.now() - started);
      return value;
    } catch (error) {
      if (error instanceof ChainError || error instanceof AppError) throw error; // The endpoint answered; the chain refused.
      // Cancelled by the caller (another endpoint answered first): says nothing about this endpoint.
      if (options.signal?.aborted && !timeout.aborted) throw new EndpointError("cancelled", "timeout");
      const failure = toEndpointError(error, signal);
      // "Method not offered" or "needs a paid key" for one method says nothing about the endpoint's other methods.
      if (options.op && (failure.kind === "unsupported" || (failure.kind === "auth" && state.verified))) state.unsupported.add(options.op);
      else this.noteFailure(state, failure);
      throw failure;
    } finally {
      state.inFlight--;
    }
  }

  /** Usable endpoints, best first. Failing ones come last, as a last resort. */
  usable(capability?: string, op?: string): E[] {
    const now = Date.now();
    const scored: Array<{ endpoint: E; score: number }> = [];
    for (const endpoint of this.options.endpoints) {
      if (capability && this.options.supports && !this.options.supports(endpoint, capability)) continue;
      const state = this.state(endpoint);
      if (op && state.unsupported.has(op)) continue;
      const { status } = this.statusOf(endpoint, now);
      if (status !== "healthy" && status !== "unchecked" && status !== "failing") continue;
      scored.push({ endpoint, score: this.score(endpoint, status, now) });
    }
    return scored.sort((a, b) => a.score - b.score).map((entry) => entry.endpoint);
  }

  /** Excludes an endpoint for the rest of the session, e.g. after it disagreed with the others on a block hash. */
  markWrongChain(endpoint: E, reason: string): void {
    const state = this.state(endpoint);
    state.wrongChain = reason;
    state.verified = false;
    this.recompute();
  }

  report(): PoolReport<E> {
    const now = Date.now();
    const endpoints = this.options.endpoints.map((endpoint): EndpointReport<E> => {
      const state = this.state(endpoint);
      return { endpoint, ...this.statusOf(endpoint, now), height: state.probe?.height, latencyMs: state.latencyMs };
    });
    const healthy = endpoints.filter((entry) => entry.status === "healthy");
    const bestEndpoint = this.usable()[0];
    return {
      name: this.name,
      referenceHeight: this.reference,
      endpoints,
      healthy: healthy.length,
      healthyOperators: new Set(healthy.map((entry) => entry.endpoint.operator)).size,
      best: endpoints.find((entry) => entry.endpoint === bestEndpoint && entry.status === "healthy"),
      clockSuspect: this.clockSuspect,
    };
  }

  private state(endpoint: E): Health {
    const state = this.states.get(endpoint);
    if (!state) throw new Error(`Unknown endpoint ${endpoint.label}`);
    return state;
  }

  private verify(endpoint: E, timeoutMs = this.options.probeTimeoutMs ?? 10_000): Promise<void> {
    const state = this.state(endpoint);
    if (state.verified) return Promise.resolve();
    if (state.wrongChain) return Promise.reject(new WrongChainError(state.wrongChain));
    state.identity ??= (async () => {
      const signal = AbortSignal.timeout(timeoutMs);
      try {
        await withSignal(this.options.identify(endpoint, signal), signal);
        state.verified = true;
      } catch (error) {
        if (error instanceof WrongChainError) {
          state.wrongChain = error.message;
          throw error;
        }
        const failure = toEndpointError(error, signal);
        this.noteFailure(state, failure);
        throw failure;
      } finally {
        state.identity = undefined;
      }
    })();
    return state.identity;
  }

  private probeEndpoint(endpoint: E, timeoutMs = this.options.probeTimeoutMs ?? 10_000): Promise<boolean> {
    const state = this.state(endpoint);
    state.probing ??= (async () => {
      try {
        if (state.wrongChain) return false;
        try {
          await this.verify(endpoint, timeoutMs);
        } catch {
          state.probe = undefined;
          return false; // verify() has already recorded why.
        }
        const signal = AbortSignal.timeout(timeoutMs);
        const started = performance.now();
        const result = await withSignal(this.options.probe(endpoint, signal), signal);
        if (!Number.isSafeInteger(result.height) || result.height < 0) throw new EndpointError("invalid block height", "bad-response");
        state.probe = result;
        state.probedAt = Date.now();
        this.noteSuccess(state, performance.now() - started);
        return true;
      } catch (error) {
        state.probe = undefined;
        if (!(error instanceof WrongChainError)) this.noteFailure(state, toEndpointError(error));
        return false;
      } finally {
        state.probing = undefined;
        this.recompute();
      }
    })();
    return state.probing;
  }

  /** Works out the reference height that freshness is measured against. */
  private recompute(): void {
    const candidates: E[] = [];
    for (const [endpoint, state] of this.states) {
      if (state.probe && !state.wrongChain && !state.probe.behind) candidates.push(endpoint);
    }
    const maxAge = this.options.maxBlockAgeSec;
    const staleByTime = new Set<E>();
    if (maxAge !== undefined) {
      for (const endpoint of candidates) {
        const state = this.state(endpoint);
        const time = state.probe?.time;
        if (time !== undefined && state.probedAt / 1000 - time > maxAge) staleByTime.add(endpoint);
      }
    }
    // If every endpoint looks stale, the local clock is the likelier culprit: ignore block times.
    this.clockSuspect = candidates.length > 0 && staleByTime.size === candidates.length;
    this.staleByTime = this.clockSuspect ? new Set() : staleByTime;

    const perOperator = new Map<string, number>();
    for (const endpoint of candidates) {
      if (this.staleByTime.has(endpoint)) continue;
      const height = this.state(endpoint).probe!.height;
      perOperator.set(endpoint.operator, Math.max(perOperator.get(endpoint.operator) ?? 0, height));
    }
    const heights = [...perOperator.values()].sort((a, b) => b - a);
    if (!heights.length) {
      this.reference = undefined;
      return;
    }
    // A single operator far ahead of all others is more likely broken (or on another fork) than right.
    const maxLead = this.options.maxLead ?? this.options.maxLag * 10;
    const [top, second] = heights as [number, number | undefined];
    this.reference = heights.length >= 3 && second !== undefined && top - second > maxLead ? second : top;
  }

  private statusOf(endpoint: E, now: number): Omit<EndpointReport<E>, "endpoint" | "height" | "latencyMs"> {
    const state = this.state(endpoint);
    if (state.wrongChain) return { status: "wrong-chain", detail: state.wrongChain };
    if (!state.probe) return state.lastError ? { status: "failing", detail: state.lastError } : { status: "unchecked" };
    if (state.probe.behind) return { status: "lagging", detail: "the node reports that it is behind the network" };
    if (this.staleByTime.has(endpoint)) {
      const age = Math.round(state.probedAt / 1000 - (state.probe.time ?? 0));
      return { status: "lagging", detail: `newest block is ${formatAge(age)} old` };
    }
    const maxLead = this.options.maxLead ?? this.options.maxLag * 10;
    const lag = this.reference === undefined ? undefined : this.reference - state.probe.height;
    if (lag !== undefined && lag > this.options.maxLag) return { status: "lagging", lag, detail: `${lag.toLocaleString("en-US")} blocks behind` };
    if (lag !== undefined && -lag > maxLead) {
      return { status: "ahead", lag, detail: `claims ${(-lag).toLocaleString("en-US")} blocks more than the other endpoints` };
    }
    if (state.openUntil > now) return { status: "failing", lag, detail: state.lastError };
    return { status: "healthy", lag };
  }

  private score(endpoint: E, status: EndpointStatus, now: number): number {
    const state = this.state(endpoint);
    const tier = status === "healthy" ? 0 : status === "unchecked" ? 1 : 2;
    let score = tier * 1e9;
    if (tier === 2) score += Math.max(0, state.openUntil - now);
    if (this.options.preferCustom && !endpoint.custom) score += 1e8;
    if (state.inFlight >= MAX_IN_FLIGHT) score += 1e6; // Spread bursts over several endpoints.
    score += state.latencyMs ?? 2_000;
    score += endpoint.tracking === "yes" ? 150 : endpoint.tracking === "limited" ? 50 : 0;
    score += state.failures * 250;
    return score;
  }

  /** How long to wait for the endpoints already working on a call before asking one more. */
  private hedgeDelay(running: readonly E[], fixed: number | false | undefined): number {
    if (typeof fixed === "number") return fixed;
    const fastest = Math.min(...running.map((endpoint) => this.state(endpoint).latencyMs ?? 2_000));
    return Math.min(Math.max(3 * fastest, HEDGE_MIN_MS), HEDGE_MAX_MS);
  }

  private noteSuccess(state: Health, ms: number): void {
    state.latencyMs = state.latencyMs === undefined ? ms : state.latencyMs * 0.7 + ms * 0.3;
    state.failures = 0;
    state.openUntil = 0;
    state.lastError = undefined;
    state.lastKind = undefined;
  }

  private noteFailure(state: Health, error: EndpointError): void {
    state.failures++;
    state.lastError = error.message;
    state.lastKind = error.kind;
    const base = error.kind === "rate-limit" ? 10_000 : error.kind === "auth" ? 60_000 : 2_000;
    state.openUntil = Date.now() + Math.min(base * 2 ** Math.min(state.failures - 1, 6), 180_000);
  }

  private exhausted(attempts: number, last: unknown, options: RunOptions): PoolExhaustedError {
    const what = options.what ? ` while ${options.what}` : "";
    if (!attempts) return new PoolExhaustedError(`${this.name}: no usable endpoint${what} (${this.options.endpoints.length} configured).`);
    const reason = last ? describeError(last) : "unknown error";
    return new PoolExhaustedError(`${this.name}: every endpoint failed${what} (${attempts} tried). Last error: ${reason}`);
  }
}

export function isEndpointFailure(error: unknown): boolean {
  return error instanceof EndpointError || error instanceof WrongChainError;
}

function toEndpointError(error: unknown, signal?: AbortSignal): EndpointError {
  if (error instanceof EndpointError) return error;
  if (signal?.aborted) return new EndpointError("timed out", "timeout");
  return new EndpointError(describeError(error), "bad-response");
}

/** Rejects when the signal aborts, even if the wrapped work ignores the signal. */
function withSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => undefined);
    return Promise.reject(new EndpointError("timed out", "timeout"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new EndpointError("timed out", "timeout"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/** The first of `tasks` to settle, or "timer" if `ms` passes first. `tasks` never reject. */
function raceWithTimer<T>(tasks: Promise<T>[], ms: number | undefined): Promise<T | "timer"> {
  if (ms === undefined) return Promise.race(tasks);
  let timer: NodeJS.Timeout | undefined;
  const elapsed = new Promise<"timer">((resolve) => {
    timer = setTimeout(() => resolve("timer"), ms);
  });
  return Promise.race([...tasks, elapsed]).finally(() => clearTimeout(timer));
}

function waitForQuorum(tasks: Promise<boolean>[], quorum: number, graceMs: number): Promise<void> {
  return new Promise((resolve) => {
    if (!tasks.length) return resolve();
    let succeeded = 0;
    let settled = 0;
    let timer: NodeJS.Timeout | undefined;
    const finish = () => {
      if (timer) clearTimeout(timer);
      resolve();
    };
    for (const task of tasks) {
      void task.then((ok) => {
        settled++;
        if (ok) succeeded++;
        if (settled === tasks.length) finish();
        else if (succeeded === quorum && !timer) timer = setTimeout(finish, graceMs);
      });
    }
  });
}

/** Picks up to `count` endpoints, one per operator first, keeping the given order. */
export function pickDistinct<E extends Endpoint>(ranked: readonly E[], count: number): E[] {
  const chosen: E[] = [];
  const operators = new Set<string>();
  for (const endpoint of ranked) {
    if (chosen.length >= count) break;
    if (operators.has(endpoint.operator)) continue;
    operators.add(endpoint.operator);
    chosen.push(endpoint);
  }
  for (const endpoint of ranked) {
    if (chosen.length >= count) break;
    if (!chosen.includes(endpoint)) chosen.push(endpoint);
  }
  return chosen;
}

function formatAge(seconds: number): string {
  if (seconds < 120) return `${seconds}s`;
  if (seconds < 7200) return `${Math.round(seconds / 60)} min`;
  if (seconds < 172_800) return `${Math.round(seconds / 3600)} h`;
  return `${Math.round(seconds / 86_400)} days`;
}
