// The global gate: one Durable Object instance that every upstream HTTP call
// passes through before it reaches Digikala.
//
// Why it exists: the pacing in http.ts is per isolate, and an isolate cannot
// see the others. The measured failure (2026-09-30) is parallel calls, not
// steady traffic - two at a time are fine, six trip the CDN's cookie challenge.
// A single instance is the only place a service-wide number can live, and one
// instance is what a Durable Object is.
//
// Two rules shape every line below:
//   - it must never make the service worse than it was, so every failure is
//     fail-open: a gate that is slow, missing or broken means "go ahead";
//   - it must be provable without workerd, so the state machine takes its clock
//     and its numbers as arguments and nothing imports `cloudflare:workers`.

import {
  GATE_COOLDOWN_MS,
  GATE_MAX_INFLIGHT,
  GATE_MIN_GAP_MS,
  GATE_RPC_TIMEOUT_MS,
  GATE_SLOT_TTL_MS,
} from "./config.js";

export type GateOutcome = "ok" | "blocked" | "error";
export type GateReason = "cooldown" | "pacing";

export interface GateDecision {
  allow: boolean;
  /** How long the caller should wait before asking again (refusals only). */
  waitMs?: number;
  reason?: GateReason;
  /** The gate itself could not answer: go ahead and pace locally. */
  degraded?: boolean;
}

/** What http.ts asks of a gate. The DO shell and the tests both satisfy it. */
export interface Gate {
  acquire(): Promise<GateDecision>;
  done(outcome: GateOutcome): Promise<void>;
}

export interface GateTuning {
  minGapMs: number;
  maxInflight: number;
  cooldownMs: readonly number[];
  /** How long a held slot survives without a /done report. Optional so hand-built tunings keep working. */
  slotTtlMs?: number;
}

export const GATE_TUNING: GateTuning = {
  minGapMs: GATE_MIN_GAP_MS,
  maxInflight: GATE_MAX_INFLIGHT,
  cooldownMs: GATE_COOLDOWN_MS,
  slotTtlMs: GATE_SLOT_TTL_MS,
};

// The state machine, with no clock of its own: `now` comes from the caller.
// That is what makes a 10s/20s/30s cooldown ladder testable in milliseconds.
export class GateState {
  // Not 0: the first caller the gate ever sees must go straight through, and a
  // clock that starts at 0 (the tests) would otherwise look like a slot handed
  // out at 0 with the gap still to serve.
  private lastSlotMs = Number.NEGATIVE_INFINITY;
  // One deadline per held slot, oldest first. Counting them instead of a plain
  // number is what lets an abandoned slot come back: a /done that never arrives
  // used to leave the counter stuck at the cap, and the gate - which exists to
  // be fail-open - then refused every caller until the instance was evicted.
  private held: number[] = [];
  private cooldownUntilMs = 0;
  private blockStreak = 0;

  constructor(private tuning: GateTuning = GATE_TUNING) {}

  /** Live slots as of `now`; anything past its deadline is reclaimed here. */
  private live(now: number): number {
    if (!this.held.length) return 0;
    const before = this.held.length;
    this.held = this.held.filter((until) => until > now);
    const dropped = before - this.held.length;
    if (dropped > 0) {
      // Once, not once per slot: a gate that cannot see its own callers has to
      // say so, or the fallback path is invisible when it fires.
      console.warn(`gate reclaimed ${dropped} abandoned slot(s) after ${this.tuning.slotTtlMs ?? GATE_SLOT_TTL_MS}ms`);
    }
    return this.held.length;
  }

  acquire(now: number): GateDecision {
    if (this.cooldownUntilMs > now) {
      // Someone hit a block, so everyone waits it out: the second caller finds
      // out about the block from the queue instead of by being blocked too.
      return { allow: false, reason: "cooldown", waitMs: this.cooldownUntilMs - now };
    }
    if (this.live(now) >= this.tuning.maxInflight) {
      return { allow: false, reason: "pacing", waitMs: this.tuning.minGapMs };
    }
    const gapLeft = this.lastSlotMs + this.tuning.minGapMs - now;
    if (gapLeft > 0) return { allow: false, reason: "pacing", waitMs: gapLeft };
    this.held.push(now + (this.tuning.slotTtlMs ?? GATE_SLOT_TTL_MS));
    this.lastSlotMs = now;
    return { allow: true };
  }

  /** Reports back on a call that held a slot. */
  done(outcome: GateOutcome, now: number): void {
    // Slots are handed out in order, so the oldest outstanding one belongs to
    // the caller reporting back - or to one whose report never arrived, in
    // which case dropping it early is still the right bookkeeping.
    if (this.held.length) this.held.shift();
    if (outcome === "ok") {
      // The CDN is answering, so the ladder starts over - but a cooldown that
      // is still running stays: two calls are in flight at once and one coming
      // back fine is not proof the challenge is over.
      this.blockStreak = 0;
      return;
    }
    // A 5xx or a dead connection is Digikala having a bad day, not the CDN
    // challenging us: queueing everyone for it would only add invented delay.
    if (outcome !== "blocked") return;
    this.blockStreak++;
    const ladder = this.tuning.cooldownMs;
    const pause = ladder[Math.min(this.blockStreak, ladder.length) - 1] || 0;
    this.cooldownUntilMs = Math.max(this.cooldownUntilMs, now + pause);
  }
}

// The Durable Object shell. Plain JSON over fetch and no `cloudflare:workers`
// import, so the runtime and plain Node (the tests) can both build it. State
// is memory only: if the instance is evicted, the worst case is forgetting one
// short cooldown.
export class Gatekeeper {
  private gate = new GateState();

  constructor(_state?: unknown, _env?: unknown) {}

  async fetch(req: Request): Promise<Response> {
    const now = Date.now();
    const path = new URL(req.url).pathname;
    if (path === "/acquire") return Response.json(this.gate.acquire(now));
    if (path === "/done") {
      const body = (await req.json().catch(() => null)) as { outcome?: unknown } | null;
      const outcome = body?.outcome;
      this.gate.done(outcome === "blocked" || outcome === "error" ? outcome : "ok", now);
      return Response.json({ ok: true });
    }
    return new Response("Not found", { status: 404 });
  }
}

const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

// Races a promise against a timer. The stub also gets an AbortSignal, but a
// stub that ignores it (tests, a sick runtime) must not be able to hang a call.
async function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tooSlow = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`gate did not answer within ${ms}ms`)), ms);
  });
  try {
    return await Promise.race([work, tooSlow]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// The client side of the gate: JSON over a Durable Object stub, with a hard
// timeout. Every failure is fail-open - a gate that is slow, absent or broken
// says "go ahead" and the caller falls back to the per-isolate pacing, so the
// worst case is the service as it was before the gate existed.
export function makeGate(
  stub: { fetch(req: Request): Promise<Response> },
  timeoutMs: number = GATE_RPC_TIMEOUT_MS
): Gate {
  const call = async (path: string, body: unknown = {}): Promise<unknown> => {
    const res = await withTimeout(
      stub.fetch(
        new Request(`https://gate.internal${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(timeoutMs),
        })
      ),
      timeoutMs
    );
    if (!res.ok) throw new Error(`gate answered HTTP ${res.status}`);
    return res.json();
  };

  return {
    async acquire() {
      try {
        const answer = (await call("/acquire")) as Partial<GateDecision> | null;
        if (typeof answer?.allow !== "boolean") throw new Error("gate sent no decision");
        if (answer.allow) return { allow: true };
        return {
          allow: false,
          reason: answer.reason === "cooldown" ? "cooldown" : "pacing",
          waitMs: typeof answer.waitMs === "number" && answer.waitMs > 0 ? answer.waitMs : GATE_MIN_GAP_MS,
        };
      } catch (err) {
        console.warn("gate acquire failed - falling back to local pacing:", errText(err));
        return { allow: true, degraded: true };
      }
    },
    async done(outcome) {
      try {
        await call("/done", { outcome });
      } catch (err) {
        // Losing this one leaves a slot marked busy until the instance is
        // evicted: bad for throughput, never for correctness.
        console.warn("gate done failed:", errText(err));
      }
    },
  };
}
