// Wake-condition tests (0.1.4). Run: npm test  (builds, then `node --test dist/wake.test.js`).
// Fixture stores go through the existing SEVEN_DPT_DB override — no mocking, real files.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  captureSpark,
  evaluateWake,
  updateProblem,
  updateSpark,
  wakeLedger,
  type WakeCondition,
} from "./store.js";

const INDEX_JS = fileURLToPath(new URL("./index.js", import.meta.url));

function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sevendpt-wake-"));
}

function mkProblem(id: number, over: Record<string, unknown> = {}) {
  return {
    id,
    title: `p${id}`,
    statement: "",
    framing: "",
    status: "open",
    resolution: null,
    wakeCondition: null,
    tags: [],
    origin: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...over,
  };
}

function mkSpark(id: number, over: Record<string, unknown> = {}) {
  return {
    id,
    problemId: 1,
    trick: "t",
    idea: "i",
    nextStep: "the next step",
    outcome: null,
    status: "pending",
    prior: null,
    claimType: null,
    forbids: null,
    exhaustion: null,
    costToOpen: null,
    cost: null,
    value: null,
    resolvedAt: null,
    wakeCondition: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...over,
  };
}

function useStore(problems: unknown[], sparks: unknown[]): string {
  const p = join(scratch(), "store.json");
  writeFileSync(p, JSON.stringify({ version: 1, nextProblemId: 90, nextSparkId: 90, problems, sparks }));
  process.env.SEVEN_DPT_DB = p;
  return p;
}

test("any = max progress; ripe via a single atom, binding echoes the ripe atom", () => {
  useStore([], [mkSpark(1, { status: "worked", value: 1 }), mkSpark(2, { status: "failed", value: 0 }), mkSpark(3), mkSpark(4), mkSpark(5)]);
  const r = evaluateWake({
    summary: "s",
    any: [
      { signal: "sparkCount", gte: 10 },
      { signal: "resolvedSparkCount", gte: 2 },
    ],
  });
  assert.equal(r.state, "ripe");
  assert.equal(r.binding, "resolved sparks 2/2");
});

test("resolvedSparkCount counts a worked/failed status, not a value", () => {
  useStore(
    [],
    [
      mkSpark(1, { status: "worked", value: 1 }),
      mkSpark(2, { status: "failed" }), // a verdict with no value yet: resolved
      mkSpark(3, { status: "tried", value: 2 }), // an interim payoff: not a verdict
      mkSpark(4, { value: 1 }),
    ],
  );
  const r = evaluateWake({ summary: "s", all: [{ signal: "resolvedSparkCount", gte: 4 }] });
  assert.equal(r.binding, "resolved sparks 2/4");
  // One definition: the sparks the count takes are the ones resolvedAt is stamped on.
  assert.equal(updateSpark({ id: 3, value: 3 })!.resolvedAt, null);
  assert.ok(updateSpark({ id: 3, status: "worked" })!.resolvedAt);
  assert.equal(
    evaluateWake({ summary: "s", all: [{ signal: "resolvedSparkCount", gte: 4 }] }).binding,
    "resolved sparks 3/4",
  );
});

test("all = min progress; binding is the weakest link", () => {
  useStore([], [mkSpark(1, { status: "worked", value: 1 }), mkSpark(2, { status: "failed", value: 0 }), mkSpark(3), mkSpark(4), mkSpark(5)]);
  const r = evaluateWake({
    summary: "s",
    all: [
      { signal: "sparkCount", gte: 10 },
      { signal: "resolvedSparkCount", gte: 2 },
    ],
  });
  assert.equal(r.state, "ripening");
  assert.equal(r.progress, 0.5);
  assert.equal(r.binding, "sparks 5/10");
});

test("a manual atom turns full numeric ripeness into manual-gate, never ripe", () => {
  useStore([], [mkSpark(1, { status: "worked", value: 1 })]);
  const r = evaluateWake({
    summary: "s",
    all: [
      { signal: "resolvedSparkCount", gte: 1 },
      { signal: "manual", note: "check capture integrity" },
    ],
  });
  assert.equal(r.state, "manual-gate");
  // The judgement is the gate once the numerics are in — binding must name it, not echo a
  // numeric atom sitting at 100%.
  assert.match(r.binding, /check capture integrity/);
});

// Regression, spark #50: the digest showed "prior-ledger 522/560 (93%)" for a month while
// the spark's real bar — a manual census at 2 of 6 — had not moved, because binding was
// reduced over numeric atoms alone. A manual atom cannot ripen, so it is always the
// weakest link; the percentage may still be shown, never alone.
test("a climbing numeric atom never hides an outstanding manual bar", () => {
  useStore([], [mkSpark(1, { value: 1 })]);
  const r = evaluateWake({
    summary: "s",
    all: [
      { signal: "sparkCount", gte: 10 },
      { signal: "manual", note: "Re-run the distinct-value census: >=6 arms with >=2 different priced values." },
    ],
  });
  assert.equal(r.state, "ripening");
  assert.equal(r.progress, 0.1); // approach to check-due is real progress, still reported
  assert.match(r.binding, /sparks 1\/10/);
  assert.match(r.binding, /manual bar unmet/);
  assert.match(r.binding, /distinct-value census/);
});

test("the manual note is clipped to one clause so it cannot swamp the digest line", () => {
  useStore([], []);
  const r = evaluateWake({
    summary: "s",
    all: [
      { signal: "sparkCount", gte: 10 },
      { signal: "manual", note: "First clause here. " + "x".repeat(400) },
    ],
  });
  assert.match(r.binding, /First clause here\./);
  assert.ok(r.binding.length < 140, `binding too long: ${r.binding.length}`);
});

test("an unreadable source binds, rather than a numeric atom that can still be read", () => {
  useStore([], []);
  const r = evaluateWake({
    summary: "s",
    all: [
      { signal: "sparkCount", gte: 10 },
      { signal: "fileLines", path: "/nonexistent/definitely-not-here.jsonl", gte: 5 },
    ],
  });
  assert.equal(r.state, "unreadable");
  assert.match(r.binding, /definitely-not-here/);
});

test("pure-manual condition never auto-ripens", () => {
  useStore([], []);
  const r = evaluateWake({ summary: "s", any: [{ signal: "manual", note: "vibes" }] });
  assert.equal(r.state, "ripening");
  assert.equal(r.progress, null);
});

test("date atom: past opens the gate, future holds at 0", () => {
  useStore([], []);
  assert.equal(evaluateWake({ summary: "s", all: [{ signal: "date", onOrAfter: "2000-01-01" }] }).state, "ripe");
  const future = evaluateWake({ summary: "s", all: [{ signal: "date", onOrAfter: "2999-01-01" }] });
  assert.equal(future.state, "ripening");
  assert.equal(future.progress, 0);
});

test("fileMatches: the spark-#22 acceptance shape (12/20 = 60%, then ripe at 12)", () => {
  const ledger = join(scratch(), "ledger.jsonl");
  writeFileSync(
    ledger,
    Array.from({ length: 30 }, (_, i) => (i < 12 ? `{"outcome":${i}}` : `{"x":${i}}`)).join("\n"),
  );
  useStore([], []);
  const at20 = evaluateWake({
    summary: "s",
    all: [{ signal: "fileMatches", path: ledger, pattern: '"outcome"', gte: 20 }],
  });
  assert.equal(at20.state, "ripening");
  assert.equal(at20.progress, 0.6);
  assert.match(at20.binding, /ledger\.jsonl 12\/20/);
  const at12 = evaluateWake({
    summary: "s",
    all: [{ signal: "fileMatches", path: ledger, pattern: '"outcome"', gte: 12 }],
  });
  assert.equal(at12.state, "ripe");
});

test("unreadable screams: missing file, invalid regex, oversized file", () => {
  const dir = scratch();
  useStore([], []);
  const missing = evaluateWake({
    summary: "s",
    all: [{ signal: "fileLines", path: join(dir, "nope.txt"), gte: 5 }],
  });
  assert.equal(missing.state, "unreadable");
  assert.match(missing.atoms[0]!.echo, /ENOENT/);

  const real = join(dir, "real.txt");
  writeFileSync(real, "a\nb\n");
  const badRe = evaluateWake({
    summary: "s",
    all: [{ signal: "fileMatches", path: real, pattern: "(", gte: 1 }],
  });
  assert.equal(badRe.state, "unreadable");
  assert.match(badRe.atoms[0]!.echo, /invalid regex/);

  const big = join(dir, "big.bin");
  writeFileSync(big, Buffer.alloc(10 * 1024 * 1024 + 1));
  const over = evaluateWake({ summary: "s", all: [{ signal: "fileLines", path: big, gte: 1 }] });
  assert.equal(over.state, "unreadable");
  assert.match(over.atoms[0]!.echo, /10 MB cap/);
});

test("fileCount honors the suffix filter", () => {
  const dir = scratch();
  writeFileSync(join(dir, "a.json"), "{}");
  writeFileSync(join(dir, "b.json"), "{}");
  writeFileSync(join(dir, "c.txt"), "x");
  useStore([], []);
  const r = evaluateWake({
    summary: "s",
    all: [{ signal: "fileCount", dir, suffix: ".json", gte: 4 }],
  });
  assert.equal(r.state, "ripening");
  assert.equal(r.progress, 0.5);
});

test("lifecycle: reopening a problem clears its wake condition", () => {
  const cond: WakeCondition = { summary: "s", any: [{ signal: "sparkCount", gte: 1 }] };
  useStore([mkProblem(1, { status: "retired", wakeCondition: cond })], []);
  const p = updateProblem({ id: 1, status: "open" });
  assert.equal(p!.wakeCondition, null);
});

test("lifecycle: set / explicit-clear / omit-preserves on a parked problem", () => {
  useStore([mkProblem(1, { status: "retired" })], []);
  const cond: WakeCondition = { summary: "s", any: [{ signal: "sparkCount", gte: 1 }] };
  assert.deepEqual(updateProblem({ id: 1, wakeCondition: cond })!.wakeCondition, cond);
  assert.deepEqual(updateProblem({ id: 1, resolution: "still parked" })!.wakeCondition, cond);
  assert.equal(updateProblem({ id: 1, wakeCondition: null })!.wakeCondition, null);
});

test("lifecycle: a terminal spark verdict clears the wake condition", () => {
  useStore([mkProblem(1)], [mkSpark(1, { status: "tried" })]);
  const cond: WakeCondition = { summary: "s", any: [{ signal: "sparkCount", gte: 99 }] };
  assert.deepEqual(updateSpark({ id: 1, wakeCondition: cond })!.wakeCondition, cond);
  assert.deepEqual(updateSpark({ id: 1, cost: 1 })!.wakeCondition, cond); // omit preserves
  const resolved = updateSpark({ id: 1, status: "worked", value: 2 });
  assert.equal(resolved!.wakeCondition, null);
});

test("captureSpark can park a spark from birth", () => {
  useStore([mkProblem(1)], []);
  const cond: WakeCondition = { summary: "s", all: [{ signal: "date", onOrAfter: "2999-01-01" }] };
  const s = captureSpark({ problemId: 1, trick: "t", idea: "i", nextStep: "n", wakeCondition: cond });
  assert.deepEqual(s!.wakeCondition, cond);
});

test("wakeLedger sorts ripe first, then by progress", () => {
  const ripe: WakeCondition = { summary: "ripe one", any: [{ signal: "sparkCount", gte: 1 }] };
  const far: WakeCondition = { summary: "far one", all: [{ signal: "sparkCount", gte: 100 }] };
  const near: WakeCondition = { summary: "near one", all: [{ signal: "sparkCount", gte: 4 }] };
  useStore(
    [mkProblem(1, { status: "retired", wakeCondition: far })],
    [mkSpark(2, { wakeCondition: ripe }), mkSpark(3, { wakeCondition: near })],
  );
  const ids = wakeLedger().map((e) => e.id);
  assert.deepEqual(ids, [2, 3, 1]); // ripe first, then ripening 50% (2/4), then ripening 2%
});

test("--digest integration: WAKE block, unreadable block, ripening line with %", () => {
  const dir = scratch();
  const ledger = join(dir, "ledger.jsonl");
  writeFileSync(
    ledger,
    Array.from({ length: 30 }, (_, i) => (i < 12 ? `{"outcome":${i}}` : `{"x":${i}}`)).join("\n"),
  );
  const store = useStore(
    [
      mkProblem(1, {
        status: "retired",
        wakeCondition: {
          summary: "ledger reaches 12",
          all: [{ signal: "fileMatches", path: ledger, pattern: '"outcome"', gte: 12 }],
        },
      }),
    ],
    [
      mkSpark(2, {
        status: "tried",
        wakeCondition: {
          summary: "ledger reaches 20",
          all: [{ signal: "fileMatches", path: ledger, pattern: '"outcome"', gte: 20 }],
        },
      }),
      mkSpark(3, {
        wakeCondition: {
          summary: "watches a ghost",
          all: [{ signal: "fileLines", path: join(dir, "nope.txt"), gte: 5 }],
        },
      }),
      // tried, ungraded, NO wake: the one the grade nag is for
      mkSpark(4, { status: "tried" }),
      // three more ripening sparks, all behind #2's 60%: the line shows three, names the rest
      mkSpark(5, { wakeCondition: { summary: "s5", all: [{ signal: "sparkCount", gte: 100 }] } }),
      mkSpark(6, { wakeCondition: { summary: "s6", all: [{ signal: "sparkCount", gte: 200 }] } }),
      mkSpark(7, { wakeCondition: { summary: "s7", all: [{ signal: "sparkCount", gte: 300 }] } }),
    ],
  );
  const out = execFileSync(process.execPath, [INDEX_JS, "--digest"], {
    env: { ...process.env, SEVEN_DPT_DB: store },
    encoding: "utf8",
  });
  assert.match(out, /WAKE — ripe, act or re-park:/);
  assert.match(out, /problem #1 — ledger reaches 12 .* ✓/);
  assert.match(out, /reopen with update_problem\(1, status: "open"\)/);
  assert.match(out, /wake source unreadable — fix the aim:/);
  assert.match(out, /spark #3 .*nope\.txt → ENOENT/);
  assert.match(out, /ripening: spark #2 ledger\.jsonl 12\/20 \(60%\)/);
  // spark #2 is tried + ungraded but PARKED behind a wake: the ripening line above is its
  // report, and the grade nag must not ask for the verdict its gate withholds. #4 is the nag's.
  assert.match(out, /1 spark\(s\) acted on but not yet graded \(#4\)/);
  // the fourth ripening entry is not dropped, it is named: parked is not gone
  assert.match(out, /ripening: spark #2 .* · \+1 parked: spark #7 \(wake_status\)/);
});

test("--wake integration: full ledger with atom echoes", () => {
  const store = useStore(
    [],
    [
      mkSpark(1, {
        status: "tried",
        wakeCondition: { summary: "grow the corpus", all: [{ signal: "sparkCount", gte: 10 }] },
      }),
    ],
  );
  const out = execFileSync(process.execPath, [INDEX_JS, "--wake"], {
    env: { ...process.env, SEVEN_DPT_DB: store },
    encoding: "utf8",
  });
  assert.match(out, /spark #1 \[ripening 10%\] — grow the corpus/);
  assert.match(out, /atoms: \[ripening\] sparks 1\/10/);
  assert.match(out, /next: the next step/);
});

test("digest prints nothing when the store has nothing to say", () => {
  const store = useStore([], []);
  const out = execFileSync(process.execPath, [INDEX_JS, "--digest"], {
    env: { ...process.env, SEVEN_DPT_DB: store },
    encoding: "utf8",
  });
  assert.equal(out, "");
});

// ---------- claim-typing fields (0.1.5: claimType / forbids / exhaustion) ----------

test("claim fields persist from capture and render in get_problem lineage", () => {
  useStore([mkProblem(1)], []);
  const sp = captureSpark({
    problemId: 1,
    trick: "t",
    idea: "i",
    nextStep: "n",
    claimType: "existential-bounded",
    forbids: "cosine beats diffusion at n>=50 on heterogeneous marginals",
    exhaustion: "two consecutive losing re-runs abandon the lever",
  });
  assert.ok(sp);
  assert.equal(sp!.claimType, "existential-bounded");
  assert.equal(sp!.forbids, "cosine beats diffusion at n>=50 on heterogeneous marginals");
  assert.equal(sp!.exhaustion, "two consecutive losing re-runs abandon the lever");
});

test("claim fields are write-once: backfill lands, revision is refused", () => {
  useStore([mkProblem(1)], [mkSpark(1, { status: "tried" })]);
  // backfill on a spark that never stated them -> lands
  const first = updateSpark({ id: 1, claimType: "existential-bounded", forbids: "F1", exhaustion: "E1" });
  assert.equal(first!.claimType, "existential-bounded");
  assert.equal(first!.forbids, "F1");
  assert.equal(first!.exhaustion, "E1");
  // second write -> refused, original kept
  const second = updateSpark({ id: 1, claimType: "universal", forbids: "F2", exhaustion: "E2" });
  assert.equal(second!.claimType, "existential-bounded");
  assert.equal(second!.forbids, "F1");
  assert.equal(second!.exhaustion, "E1");
});

test("old stores load with claim fields backfilled to null", () => {
  useStore([mkProblem(1)], [{ ...mkSpark(1) } as Record<string, unknown>]);
  const legacy = useStore(
    [mkProblem(1)],
    [(() => { const s = mkSpark(1) as Record<string, unknown>; delete s.claimType; delete s.forbids; delete s.exhaustion; return s; })()],
  );
  void legacy;
  const done = updateSpark({ id: 1, outcome: "touched" });
  assert.equal(done!.claimType, null);
  assert.equal(done!.forbids, null);
  assert.equal(done!.exhaustion, null);
});
