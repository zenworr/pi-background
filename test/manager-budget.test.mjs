import test from "node:test";
import assert from "node:assert/strict";
import { evaluate } from "../src/manager.ts";
// A scripted manager: replies in order and records every request.
async function run(
  replies,
  { intent = "i", evidence = "e", window = 8192 } = {},
) {
  const requests = [];
  let n = 0;
  const c = {
    tools: [{ name: "r", description: "reader" }],
    executeTool: async () => ({
      result: { content: [{ type: "text", text: "x".repeat(50000) }] },
    }),
    modelRegistry: {
      streamSimple: (_m, ctx) => {
        requests.push(ctx.systemPrompt + JSON.stringify(ctx.messages));
        const r =
          typeof replies === "function"
            ? replies(requests)
            : replies[Math.min(n++, replies.length - 1)];
        return {
          result: async () => ({
            content: [{ type: "text", text: JSON.stringify(r) }],
            usage: {},
            stopReason: "stop",
          }),
        };
      },
    },
  };
  const decision = await evaluate({
    c,
    selected: {
      model: { provider: "p", id: "m", contextWindow: window },
      effort: "low",
    },
    intent,
    evidence,
    note: undefined,
    signal: new AbortController().signal,
  });
  return { requests, decision, budget: window * 4 * 0.5 };
}
test("every manager request fits half the manager's context, whatever the inputs", async () => {
  const inspect = {
    action: "inspect",
    tool: "r",
    args: { q: "a".repeat(4096) },
  };
  const a = await run([
    ...Array(8).fill(inspect),
    { action: "finish", note: "ok" },
  ]);
  const b = await run([{ action: "finish", note: "ok" }], {
    intent: '"'.repeat(30000),
    evidence: "\\\\".repeat(30000),
  });
  for (const { requests, budget } of [a, b])
    for (const r of requests)
      assert.ok(
        Buffer.byteLength(r) <= budget,
        `${Buffer.byteLength(r)} > ${budget}`,
      );
});
for (const [label, unit] of [
  ["plain", "filler "],
  ["quoted", '"\\\\" '],
])
  test(`a shortened ${label} intent can be read to its end within the budget`, async () => {
    const intent =
      "watch build 42. " + unit.repeat(15000) + "CONDITION: wake only if flaky";
    // Follow the "next" offset the read action returns until the text ends.
    const { requests, decision, budget } = await run(
      (reqs) => {
        const last = reqs.at(-1);
        if (reqs.length === 1)
          return { action: "read", source: "intent", offset: 0 };
        if (last.includes("CONDITION"))
          return { action: "finish", note: "read it all" };
        const next = [...last.matchAll(/next\\*":(\d+)/g)].at(-1);
        return next
          ? { action: "read", source: "intent", offset: Number(next[1]) }
          : { action: "blocked", note: "no next" };
      },
      { intent },
    );
    assert.equal(decision.action, "finish");
    assert.ok(requests.at(-1).includes("CONDITION"));
    for (const r of requests)
      assert.ok(
        Buffer.byteLength(r) <= budget,
        `${Buffer.byteLength(r)} > ${budget}`,
      );
  });
