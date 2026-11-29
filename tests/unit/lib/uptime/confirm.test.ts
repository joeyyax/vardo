// From probe results to down notices: the agreement rule and damping together, as the engine runs them.

import { describe, expect, it } from "vitest";
import { evaluate, newMemory, stepDamping, type CheckResult, type VantagePoint } from "@/lib/uptime/core";

const LOCAL: VantagePoint = { id: "local", name: "This instance", kind: "local" };
const T0 = Date.UTC(2026, 0, 10, 12, 0, 0);
const REEVAL_MS = 30_000;

/** Runs one probe per interval with `probe(i)` and re-evaluates every 30 seconds, like tickUptime. Returns the probe index of each down notice. */
function run(intervalSec: number, probes: number, probe: (i: number) => boolean): number[] {
  const results: CheckResult[] = [];
  let memory = newMemory();
  const notices: number[] = [];
  const end = T0 + probes * intervalSec * 1000;
  let i = 0;
  for (let now = T0; now < end; now += REEVAL_MS) {
    if (now >= T0 + i * intervalSec * 1000) {
      results.push({ monitorId: "m", vantageId: "local", path: "local", at: now, ok: probe(i), latencyMs: 50 });
      i++;
    }
    const e = evaluate({ vantages: [LOCAL], results, now, intervalSec });
    const step = stepDamping(memory, e.state === "unknown" ? null : { state: e.state, key: `${e.state}|${JSON.stringify(e.reading ?? null)}` }, now);
    memory = step.memory;
    for (const a of step.actions) if (a.kind === "open" && a.state === "down" && a.notify) notices.push(i - 1);
  }
  return notices;
}

/** Failed probes in a row ending at probe `at`. */
const streak = (probe: (i: number) => boolean, at: number) => {
  let n = 0;
  while (at - n >= 0 && !probe(at - n)) n++;
  return n;
};

describe.each([60, 300])("down notices at a %i second interval", (intervalSec) => {
  const sustained = (i: number) => i < 5;
  const notices = run(intervalSec, 30, sustained);
  /** Failed probes in a row it takes to notify. */
  const needed = streak(sustained, notices[0]);
  /** Passes until 5, then `fails` failed probes and one pass, repeating. */
  const bursts = (fails: number) => (i: number) => i < 5 || (i - 5) % (fails + 1) === fails;

  it("sends one notice for a sustained failure, never on the first failed probe", () => {
    expect(notices).toHaveLength(1);
    expect(needed).toBeGreaterThanOrEqual(2);
  });

  it("never sends one for a single failed probe", () => {
    expect(run(intervalSec, 40, (i) => i !== 10)).toEqual([]);
    expect(run(intervalSec, 40, bursts(1))).toEqual([]);
  });

  it("starts over after one passing probe", () => {
    expect(run(intervalSec, 60, bursts(needed - 1))).toEqual([]);
    expect(run(intervalSec, 60, bursts(needed))).not.toEqual([]);
  });
});
