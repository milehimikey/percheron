import assert from "node:assert/strict";
import { test } from "node:test";

import { formatRows, graphAsk, graphQuestions, GraphPrecedents } from "./graph.js";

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

test("GraphPrecedents: a row from the graph becomes a standing rule scoped to the engagement it was ratified in; a row missing its text is left out", async () => {
  const original = globalThis.fetch;
  let asked = "";
  globalThis.fetch = (async (url: string) => {
    asked = String(url);
    return new Response(JSON.stringify({
      question: "standing-rules", about: "", position: 5, head: 5,
      rows: [
        { id: "shed/api-shape/1", engagement: "shed", class: "api-shape", statement: "Sign-in, then input, then ownership.", turnedOn: ["order of checks"], validFrom: "2026-01-01T00:00:00Z", ratifiedAt: "2026-01-02T00:00:00Z" },
        { id: "shed/api-shape/2", engagement: "shed", class: "api-shape", statement: null },
      ],
    }));
  }) as typeof fetch;
  try {
    const rules = await new GraphPrecedents("http://ledger:8090", "bench").standing();
    assert.equal(asked, "http://ledger:8090/v1/graph/ask/standing-rules?engagement=bench");
    assert.deepEqual(rules, [{
      ref: { kind: "rule", id: "shed/api-shape/1" },
      class: "api-shape",
      scope: { level: "engagement", ref: { kind: "engagement", id: "shed" } },
      statement: "Sign-in, then input, then ownership.",
      turnedOn: ["order of checks"],
      support: { rulings: [], confirm: 0, overrule: 0, exception: 0 },
      authority: "standing",
      validFrom: "2026-01-01T00:00:00Z",
    }]);
  } finally {
    globalThis.fetch = original;
  }
});
