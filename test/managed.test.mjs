import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { controller } from "../src/controller.ts";
import { delivery } from "../src/notices.ts";
import { evaluate, resolveSelection } from "../src/manager.ts";
const wait = async (f) => {
  const end = Date.now() + 6000;
  while (!f()) {
    assert(Date.now() < end, "timed out");
    await sleep(5);
  }
};
const model = { provider: "fixture", id: "small", reasoning: true };
function hooks() {
  const handlers = {};
  return {
    events: { on() {}, emit() {} },
    on(k, f) {
      (handlers[k] ??= new Set()).add(f);
      return () => handlers[k].delete(f);
    },
    emit(k, e, ctx) {
      let out;
      for (const f of [...(handlers[k] ?? [])]) out = f(e, ctx) ?? out;
      return out;
    },
  };
}
function fixture(t) {
  const pi = hooks(),
    items = [],
    active = [],
    sent = [],
    attempts = [];
  let idle = true,
    draft = "";
  const ctx = {
    isIdle: () => idle,
    hasPendingMessages: () => false,
    ui: { getEditorText: () => draft, notify() {} },
    sessionManager: { getLeafId: () => null },
    compact: (opts) => attempts.push(opts),
  };
  pi.sendMessage = (m) => sent.push(m);
  const d = delivery(
    pi,
    () => ctx,
    () => items.filter((x) => !x.sent),
    (x) => (x.sent = true),
    () => {},
    () => active,
  );
  const add = () => {
    items.push({
      id: `w_${items.length}`,
      state: "ready",
      source: "mock",
      outcome: "match",
      evidence: "evidence",
    });
    d.notify();
  };
  t.after(() => d.reset());
  return {
    pi,
    d,
    active,
    add,
    sent,
    attempts,
    items,
    setIdle: (v) => (idle = v),
    setDraft: (v) => (draft = v),
  };
}
test("many results arriving during compaction produce a single wake; callback after reset is inert", async (t) => {
  const f = fixture(t);
  f.add();
  await wait(() => f.attempts.length);
  for (let n = 0; n < 12; n++) f.add();
  await sleep(20);
  assert.equal(f.sent.length, 0);
  assert.equal(f.attempts.length, 1);
  f.attempts[0].onComplete();
  await wait(() => f.sent.length);
  let msg = f.pi.emit("before_agent_start", {
    messageType: "custom",
    message: f.sent[0],
  }).message;
  assert.equal(msg.content.split("\n").length, 14);
  assert(f.items.every((x) => x.sent));
  f.add();
  await wait(() => f.attempts.length === 2);
  f.d.reset();
  f.attempts[1].onComplete();
  await sleep(20);
  assert.equal(f.sent.length, 1);
});
test("compaction failure or cancellation keeps results pending without retry; explicit retry recognizes no-op", async (t) => {
  for (const reason of ["Compaction cancelled", "summary failed"]) {
    const f = fixture(t);
    f.add();
    await wait(() => f.attempts.length);
    f.attempts[0].onError(Error(reason));
    await sleep(20);
    assert.equal(f.attempts.length, 1);
    assert.equal(f.sent.length, 0);
    assert(f.items[0].deliveryError);
    f.d.retry();
    await wait(() => f.attempts.length === 2);
    f.attempts[1].onError(Error("Already compacted"));
    await wait(() => f.sent.length);
  }
});
test("input preflight and draft take priority; busy result and cleanup use a single continuation", async (t) => {
  const f = fixture(t);
  f.setDraft("draft");
  f.add();
  await sleep(20);
  assert.equal(f.attempts.length, 0);
  f.pi.emit("input", {});
  f.setDraft("");
  f.d.notify();
  await sleep(20);
  assert.equal(f.attempts.length, 0);
  f.setIdle(false);
  f.pi.emit("agent_start", {});
  f.active.push({ id: "j", kind: "job" });
  assert.equal(
    f.pi.emit("agent_before_settle", { outcome: "aborted", entries: [] }),
    undefined,
  );
  const r = f.pi.emit("agent_before_settle", {
    outcome: "completed",
    entries: [],
  });
  assert(r.continue);
  assert.equal(r.entries.length, 2);
  assert.equal(f.attempts.length, 0);
});
test("user arrives during compaction: no background activation before their run", async (t) => {
  const f = fixture(t);
  f.add();
  await wait(() => f.attempts.length);
  f.pi.emit("input", {});
  f.attempts[0].onComplete();
  await sleep(20);
  assert.equal(f.sent.length, 0);
  f.setIdle(false);
  f.pi.emit("agent_start", {});
  assert(
    f.pi.emit("agent_before_settle", { outcome: "completed", entries: [] })
      .continue,
  );
  assert.equal(f.attempts.length, 1);
});
test("managed probes use no model on unchanged polls, then investigate once; no fallback or parent transcript", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "bg-cfg"));
  const old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(async () => {
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    await rm(dir, { recursive: true, force: true });
  });
  let state = "pending",
    checks = 0,
    requests = 0,
    usage = 0;
  const pi = hooks();
  pi.appendUsage = () => usage++;
  const c = controller(pi);
  const ctx = {
    cwd: dir,
    sessionManager: { getSessionId: () => "fixture" },
    isIdle: () => false,
    tools: [{ name: "read_status" }],
    executeTool: async () => {
      // A compound reader must not accidentally spawn new watches from inside a manager probe.
      await assert.rejects(c.watch({ intent: "recursive" }, ctx), /recursive/);
      checks++;
      return { result: { structuredContent: { state } } };
    },
    modelRegistry: {
      find: (p, m) => (p === "fixture" && m === "small" ? model : undefined),
      streamSimple: (m, context, opt) => {
        requests++;
        assert.equal(opt.reasoning, "high");
        assert.equal(m, model);
        assert(!JSON.stringify(context).includes("PRIVATE_PARENT_TRANSCRIPT"));
        const answer =
          requests === 1
            ? {
                action: "rearm",
                tool: "read_status",
                args: {},
                filter: 'select(.state!="pending")',
                note: "await transition",
              }
            : { action: "wake", note: "needs intervention" };
        return {
          result: async () => ({
            provider: m.provider,
            model: m.id,
            usage: {},
            stopReason: "stop",
            content: [{ type: "text", text: JSON.stringify(answer) }],
          }),
        };
      },
    },
  };
  pi.emit("session_start", {}, ctx);
  t.after(() => pi.emit("session_shutdown", {}, ctx));
  await assert.rejects(
    c.watch({ intent: "monitor status" }, ctx),
    /no background manager model is selected.*Ask the user.*\{jobId\}/,
  );
  assert.equal(requests, 0);
  await writeFile(
    join(dir, "background-manager.json"),
    JSON.stringify({ provider: "fixture", model: "small", effort: "high" }),
  );
  const w = await c.watch(
    { intent: "Inspect only. Wake for code regression.", intervalSeconds: 1 },
    ctx,
  );
  await wait(() => checks >= 2);
  assert.equal(requests, 1);
  state = "failed";
  await wait(() => c.read(w).state === "ready");
  assert.equal(requests, 2);
  assert.equal(usage, 2);
  assert.equal(c.read(w).outcome, "escalated");
  const j = await c.start({ command: "exit 0" }, ctx);
  await wait(() => c.read(j).state === "finished");
  const linked = await c.watch(
    { intent: "Evaluate this exit", jobId: j.id },
    ctx,
  );
  await wait(() => c.read(linked).state === "ready");
  assert.equal(requests, 3);
  assert.equal(checks, 3);
  ctx.modelRegistry.streamSimple = () => ({
    result: async () => {
      requests++;
      return {
        stopReason: "stop",
        content: [
          {
            type: "text",
            text: JSON.stringify({
              action: "rearm",
              tool: "read_status",
              args: {},
              filter: ".state",
              note: "check",
            }),
          },
        ],
      };
    },
  });
  const overbroad = await c.watch(
    { intent: "follow changes", intervalSeconds: 1 },
    ctx,
  );
  await wait(() => checks >= 7);
  assert.equal(requests, 5, "initial decision and first match only");
  c.cancel(overbroad);
  ctx.modelRegistry.streamSimple = () => ({
    result: async () => ({ stopReason: "error", content: [] }),
  });
  const blocked = await c.watch({ intent: "monitor status" }, ctx);
  await wait(() => c.read(blocked).state === "ready");
  assert.equal(c.read(blocked).outcome, "blocked");
  let release,
    started = false,
    aborted = false;
  ctx.modelRegistry.streamSimple = (_m, _c, { signal }) => ({
    result: () =>
      new Promise((r) => {
        release = r;
        started = true;
        signal.addEventListener("abort", () => (aborted = true));
      }),
  });
  const cancel = await c.watch({ intent: "cancel test" }, ctx);
  await wait(() => started);
  c.cancel(cancel);
  assert(aborted);
  release({ stopReason: "stop", content: [] });
  await wait(() => c.snapshot().counts.inFlightSamples === 0);
  assert.equal(c.read(cancel).state, "cancelled");
  assert.throws(() =>
    resolveSelection(ctx.modelRegistry, {
      provider: "fixture",
      model: "small",
      effort: "bogus",
    }),
  );
});
test("manager cannot dispatch background controls through Code Mode", async () => {
  let calls = 0,
    steps = 0;
  const c = {
    tools: [{ name: "codemode" }],
    executeTool: async () => {
      calls++;
    },
    modelRegistry: {
      streamSimple: () => ({
        result: async () => ({
          stopReason: "stop",
          content: [
            {
              type: "text",
              text: JSON.stringify(
                ++steps === 1
                  ? {
                      action: "inspect",
                      tool: "codemode",
                      args: {
                        code: 'return await tools.background_watch({intent:"again"})',
                      },
                    }
                  : { action: "blocked", note: "unavailable" },
              ),
            },
          ],
        }),
      }),
    },
  };
  const result = await evaluate({
    c,
    selected: { model, effort: "high" },
    intent: "Inspect",
    signal: new AbortController().signal,
  });
  assert.equal(result.action, "blocked");
  assert.equal(calls, 0);
});
