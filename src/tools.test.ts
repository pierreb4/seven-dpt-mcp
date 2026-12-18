// Tool-edge tests. Run: npm test.
// What a client sees: a real MCP client calls the built server over stdio, so the schema, the
// SDK's validation and the handler are all in the path. Each server gets its own temp store.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const INDEX_JS = fileURLToPath(new URL("./index.js", import.meta.url));

interface Reply {
  text: string;
  isError: boolean;
}

interface Session {
  client: Client;
  call: (name: string, args: Record<string, unknown>) => Promise<Reply>;
  raw: () => string; // the store file's bytes
  spark: (id: number) => Record<string, unknown>;
}

// A server on a store with one open problem and one pending spark (#1, prior 0.3).
async function withServer(fn: (s: Session) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "sevendpt-tools-"));
  const path = join(dir, "store.json");
  const ts = "2026-01-01T00:00:00.000Z";
  writeFileSync(
    path,
    JSON.stringify({
      version: 1,
      nextProblemId: 2,
      nextSparkId: 2,
      problems: [{ id: 1, title: "p1", statement: "", framing: "", status: "open", tags: [], origin: null, createdAt: ts, updatedAt: ts }],
      sparks: [{ id: 1, problemId: 1, trick: "t", idea: "i", nextStep: "n", outcome: null, status: "pending", prior: 0.3, createdAt: ts, updatedAt: ts }],
    }),
  );
  // The transport hands the child only a default environment, HOME included: without
  // SEVEN_DPT_DB here the server would open the user's own store.
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [INDEX_JS],
    env: { SEVEN_DPT_DB: path, HOME: dir, XDG_DATA_HOME: dir },
    stderr: "ignore",
  });
  const client = new Client({ name: "tools-test", version: "0" });
  await client.connect(transport);
  try {
    await fn({
      client,
      call: async (name, args) => {
        const r = await client.callTool({ name, arguments: args });
        const content = r.content as Array<{ text: string }>;
        return { text: content.map((c) => c.text).join("\n"), isError: r.isError === true };
      },
      raw: () => readFileSync(path, "utf8"),
      spark: (id) => JSON.parse(readFileSync(path, "utf8")).sparks.find((s: { id: number }) => s.id === id),
    });
  } finally {
    await client.close();
  }
}

const CAPTURE = { problemId: 1, trick: "t", idea: "i", nextStep: "n" };

test("a negative cost, costToOpen or value is refused and nothing is written; 0 is accepted", async () => {
  await withServer(async ({ call, raw, spark }) => {
    const before = raw();
    const cases: Array<[string, Record<string, unknown>, string]> = [
      ["capture_spark", CAPTURE, "costToOpen"],
      ["capture_spark", CAPTURE, "cost"],
      ["update_spark", { id: 1 }, "costToOpen"],
      ["update_spark", { id: 1 }, "cost"],
      ["update_spark", { id: 1 }, "value"],
    ];
    for (const [tool, base, key] of cases) {
      const r = await call(tool, { ...base, [key]: -1 });
      assert.equal(r.isError, true, `${tool} took ${key}: -1 and replied: ${r.text}`);
      assert.ok(r.text.includes(`"${key}"`), `the error names ${key}: ${r.text}`);
    }
    assert.equal(raw(), before, "the store is untouched");

    const ok = await call("update_spark", { id: 1, status: "failed", costToOpen: 0, cost: 0, value: 0 });
    assert.equal(ok.isError, false, ok.text);
    assert.equal(spark(1).value, 0);
  });
});

test("a cost given at capture is the estimate only; the actual stays unset until an update", async () => {
  await withServer(async ({ call, spark }) => {
    await call("capture_spark", { ...CAPTURE, cost: 3 });
    assert.equal(spark(2).costToOpen, 3);
    assert.equal(spark(2).cost, null, "cost is the actual, and nothing was spent yet");

    await call("capture_spark", { ...CAPTURE, costToOpen: 4, cost: 3 });
    assert.equal(spark(3).costToOpen, 4, "costToOpen wins over its alias");
    assert.equal(spark(3).cost, null);

    await call("update_spark", { id: 2, status: "worked", cost: 7 });
    assert.equal(spark(2).cost, 7);
    assert.equal(spark(2).costToOpen, 3, "the estimate is kept beside the actual");
  });
});

test("an update that sets a value or a verdict shows the stated prior beside it", async () => {
  await withServer(async ({ call }) => {
    // Must not fire: neither a value nor a verdict is set.
    for (const args of [{ outcome: "half way" }, { status: "tried", cost: 2 }]) {
      const r = await call("update_spark", { id: 1, ...args });
      assert.doesNotMatch(r.text, /prior=/, JSON.stringify(args));
    }
    assert.match((await call("update_spark", { id: 1, value: 1 })).text, /value=1, prior=0\.3/);
    assert.match((await call("update_spark", { id: 1, status: "failed", value: 0 })).text, /value=0, prior=0\.3/);
    // A later note on the resolved spark sets neither, so it shows no prior.
    assert.doesNotMatch((await call("update_spark", { id: 1, outcome: "a note" })).text, /prior=/);

    await call("capture_spark", CAPTURE); // no prior stated
    assert.match((await call("update_spark", { id: 2, status: "worked" })).text, /status=worked, prior=none/);
  });
});
