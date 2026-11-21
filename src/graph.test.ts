import assert from "node:assert/strict";
import { test } from "node:test";

import { formatRows, graphAsk, graphQuestions } from "./graph.js";

test("formatRows: columns in the answer's order, padded, long text cut, nothing for no rows", () => {
  assert.equal(formatRows([]), "(nothing)\n");
  const out = formatRows(
    [
      { node: "my-account", usd: 12.58, summary: "x".repeat(200) },
      { node: "a", usd: null, summary: "two\nlines" },
    ],
    20,
  );
  const lines = out.trimEnd().split("\n");
  assert.equal(lines[0], "node        usd    summary");
  assert.equal(lines[1], `my-account  12.58  ${"x".repeat(19)}…`);
  assert.equal(lines[2], "a                  two lines");
});

test("graphAsk: the engagement and the question's values go in the query, the token in the header, and an error is the service's own words", async () => {
  const calls: Array<{ url: string; auth: string | undefined }> = [];
  const original = globalThis.fetch;
  const before = process.env["PERCHERON_LEDGER_TOKEN"];
  process.env["PERCHERON_LEDGER_TOKEN"] = "t0ken";
  globalThis.fetch = (async (url: string, init?: { headers?: Record<string, string> }) => {
    calls.push({ url: String(url), auth: init?.headers?.["authorization"] });
    if (String(url).includes("/ask/nope")) return new Response(JSON.stringify({ error: 'no question named "nope"' }), { status: 404 });
    if (String(url).endsWith("/v1/graph/ask")) return new Response(JSON.stringify({ questions: [{ name: "nodes", about: "all of them", needs: [] }] }));
    return new Response(JSON.stringify({ question: "timeline", about: "", rows: [{ kind: "dispatched" }], position: 9, head: 10 }));
  }) as typeof fetch;
  try {
    const answer = await graphAsk("http://ledger:8090/", "bench 1", "timeline", { node: "my-account" });
    assert.deepEqual(answer.rows, [{ kind: "dispatched" }]);
    assert.equal(calls[0]!.url, "http://ledger:8090/v1/graph/ask/timeline?engagement=bench+1&node=my-account");
    assert.equal(calls[0]!.auth, "Bearer t0ken");
    assert.deepEqual(await graphQuestions("http://ledger:8090"), [{ name: "nodes", about: "all of them", needs: [] }]);
    await assert.rejects(graphAsk("http://ledger:8090", "bench", "nope"), /graph: no question named "nope"/);
  } finally {
    globalThis.fetch = original;
    if (before === undefined) delete process.env["PERCHERON_LEDGER_TOKEN"];
    else process.env["PERCHERON_LEDGER_TOKEN"] = before;
  }
});
