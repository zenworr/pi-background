import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { registerSessionResourceCleanup } from "@earendil-works/pi-ai";
import { CHANGED, REQUEST } from "./status.mjs";
import { delivery, clip } from "./notices.ts";
import { readOutput } from "./output.ts";
const metadata = (x) => ({
  id: x.id,
  kind: x.kind,
  state: x.state,
  startedAt: x.startedAt,
  ...(x.endedAt !== undefined ? { endedAt: x.endedAt } : {}),
  ...(x.kind === "watch"
    ? { noticeState: x.state, ...(x.outcome ? { outcome: x.outcome } : {}) }
    : {}),
  ...(x.jobId ? { linkedJobId: x.jobId } : {}),
});
const live = (x) =>
  x.kind === "job"
    ? x.state !== "finished"
    : ["waiting", "ready"].includes(x.state);
const fail = (s) => {
  throw Error(s);
};
export function controller(pi) {
  // Prevent a manager inspection (including nested tool composition) from managing its own scheduler. Other parent calls remain independent.
  const inspection = new AsyncLocalStorage();
  function externalControl() {
    if (inspection.getStore()) fail("invalid: recursive background control");
  }
  let records = new Map(),
    sessionId,
    ctx,
    generation = randomUUID(),
    revision = 0,
    dirty = false,
    scheduled = false,
    cache,
    samples = 0,
    projectors = 0,
    physicalJobs = 0,
    uncertain = false,
    warming = 0;
  let scheduledChecks = [],
    queuedProjects = [],
    closing = false;
  const jobs = new Set();
  const all = () => [...records.values()];
  const active = (k) => all().filter((x) => x.kind === k && live(x));
  const ready = () =>
    all()
      .filter((x) => x.state === "ready")
      .sort((a, b) => a.sequence - b.sequence);
  let sequence = 0;
  function snapshot() {
    if (cache && !dirty) return cache;
    const js = active("job"),
      ws = active("watch"),
      pendingCleanup = Math.max(0, physicalJobs - js.length);
    const counts = Object.freeze({
      runningJobs: js.length,
      waitingWatches: ws.filter((w) => w.state === "waiting").length,
      readyNotices: ws.filter((w) => w.state === "ready").length,
      inFlightSamples: samples,
      pendingCleanup,
    });
    dirty = false;
    return (cache = Object.freeze({
      version: 1,
      sessionId,
      generation,
      revision,
      counts,
      // An outstanding compaction or activation is work even when it holds no ready notice itself.
      quiescence:
        uncertain || closing
          ? "unknown"
          : Object.values(counts).some(Boolean) || notices.pending()
            ? "busy"
            : "idle",
      items: Object.freeze(
        [...js, ...ws].map((x) => Object.freeze(metadata(x))),
      ),
    }));
  }
  function changed() {
    dirty = true;
    if (!scheduled) {
      revision++;
      scheduled = true;
      queueMicrotask(() => {
        scheduled = false;
        if (ctx) {
          try {
            pi.events.emit(CHANGED, snapshot());
          } catch {
            ctx = undefined;
            void reset(true);
          }
        }
      });
    }
  }
  pi.events.on(REQUEST, (r) => {
    if (ctx && r?.sessionId === sessionId && typeof r.respond === "function")
      r.respond(snapshot());
  });
  const get = (id) =>
    records.get(id) ?? fail("unknown_handle: unknown or expired handle");
  function add(kind, label) {
    const x = {
      kind,
      id: kind + "_" + randomUUID(),
      label,
      state: kind === "job" ? "starting" : "waiting",
      startedAt: Date.now(),
    };
    records.set(x.id, x);
    warming++;
    changed();
    return x;
  }
  function prune(kind) {
    // Keep more finished watches than one batch can hold (64), so a notice that points at background_read
    // still resolves after the whole batch is delivered. Jobs keep 32: their output is the costly part.
    const done = all()
      .filter((x) => x.kind === kind && !live(x))
      .sort((a, b) => a.endedAt - b.endedAt);
    const keep = kind === "watch" ? 128 : 32;
    for (const x of done.slice(0, Math.max(0, done.length - keep)))
      records.delete(x.id);
  }
  function take(w) {
    if (w.jobId && records.has(w.jobId))
      // Remember only delivered answers; a watch that gave up leaves the job open to a new watch.
      records.get(w.jobId).answered ||= !w.unanswered;
    w.state = "submitted";
    w.endedAt = Date.now();
    prune("watch");
    changed();
  }
  const notices = delivery(
    pi,
    () => ctx,
    ready,
    take,
    changed,
    () => all().filter((x) => live(x) && x.state !== "ready"),
  );
  function stopWait(w) {
    clearTimeout(w.timer);
    clearTimeout(w.deadline);
    w.ctrl?.abort();
    scheduledChecks = scheduledChecks.filter((f) => f.w !== w);
    w.params = undefined;
    w.toolCtx = undefined;
    w.manager = undefined;
  }
  function finish(w, outcome, evidence) {
    if (records.get(w?.id) !== w || !w || w.state !== "waiting") return;
    warming--;
    w.state = "ready";
    w.sequence = ++sequence;
    w.outcome = outcome;
    w.evidence = clip(evidence ?? "", 8192);
    stopWait(w);
    changed();
    notices.notify();
  }
  function finishLink(w, j) {
    const output = readOutput(j).output;
    if (w.state !== "waiting") return;
    const evidence = JSON.stringify({
      jobId: j.id,
      exitCode: j.exitCode,
      signal: j.signal,
      reason: j.reason,
      output: output.slice(-1536),
      outputIncomplete: j.incomplete,
    });
    if (w.manager) {
      w.manager.evidence = evidence;
      queue(w, 0);
    } else finish(w, j.reason, evidence);
  }
  function link(j, p, managed) {
    if (j.link) {
      const w = records.get(j.link);
      if (!w && j.answered)
        fail("unknown_handle: previous completion watch expired");
      // A watch that gave up without the job's answer (blocked, watch deadline) can be replaced once its wake
      // was delivered; that is the recovery the blocked wake suggests. A job's own timeout is its answer. Other
      // watches are reused, which keeps retries idempotent and keeps cancel(job) reaching the live link.
      const replaceable = w?.unanswered && w.state === "submitted";
      if (w && w.state !== "cancelled" && !replaceable) {
        if ((w.intent ?? "") !== (p.intent ?? ""))
          fail("conflict: job already has a different completion watch");
        return w;
      }
    }
    if (active("watch").length >= 64) fail("capacity: too many watches");
    const w = add("watch", p.label);
    w.jobId = j.id;
    w.source = "job";
    if (managed) Object.assign(w, managed);
    j.link = w.id;
    deadline(w, p.timeoutSeconds);
    if (j.state === "finished") finishLink(w, j);
    return w;
  }
  function deadline(w, s) {
    if (s)
      w.deadline = setTimeout(() => {
        if (w.state === "waiting") w.unanswered = true;
        if (w.manager) quiet(w, "blocked", "Watch deadline reached");
        else finish(w, "timeout");
      }, s * 1000).unref();
  }
  function drain() {
    while (samples < 4 && scheduledChecks.length) {
      const f = scheduledChecks.shift();
      samples++;
      dirty = true; // Fresh requests see physical occupancy; do not repaint a waiting watch.
      void f().finally(() => {
        samples--;
        dirty = true;
        if (!warming && !samples) changed();
        drain();
      });
    }
  }
  function projectSlot(fn) {
    return new Promise((ok, no) => {
      const go = () => {
        projectors++;
        Promise.resolve()
          .then(fn)
          .then(ok, no)
          .finally(() => {
            projectors--;
            queuedProjects.shift()?.();
          });
      };
      if (projectors >= 2) queuedProjects.push(go);
      else go();
    });
  }
  // A blocked watch ends, so hand the creator everything needed to continue: why it stopped, what it was for,
  // and the manager's last note and probe. The creator can then recreate it, switch to a model-free watch, or ask.
  function blocked(w, reason) {
    w.unanswered = true;
    const m = w.manager;
    const text = (v) =>
      v === undefined
        ? undefined
        : typeof v === "string"
          ? v
          : JSON.stringify(v);
    // Wake notices carry at most ~2 KiB per item, measured after JSON escaping. Keep this evidence valid JSON
    // inside that budget, shrinking the least useful fields first (probe, note, intent) and the reason last.
    const build = (k) =>
      JSON.stringify({
        reason: clip(text(reason) ?? "", Math.max(120, Math.floor(500 * k))),
        intent: w.intent && clip(w.intent, Math.max(80, Math.floor(400 * k))),
        lastNote:
          m?.note && k > 0.3 ? clip(m.note, Math.floor(240 * k)) : undefined,
        lastProbe:
          m?.probe && k > 0.3
            ? {
                tool: clip(m.probe.tool, 64),
                args: clip(text(m.probe.args) ?? "", Math.floor(160 * k)),
                filter:
                  m.probe.filter && clip(m.probe.filter, Math.floor(240 * k)),
              }
            : undefined,
        jobId: w.jobId,
      });
    let k = 1,
      evidence = build(k);
    while (Buffer.byteLength(JSON.stringify(evidence)) > 1900 && k > 0.05)
      evidence = build((k *= 0.75));
    return finish(w, "blocked", evidence);
  }
  function quiet(w, outcome, evidence) {
    if (outcome === "blocked") return blocked(w, evidence);
    warming--;
    w.state = outcome;
    w.outcome = outcome;
    w.evidence = evidence;
    w.endedAt = Date.now();
    stopWait(w);
    prune("watch");
    changed();
  }
  async function manage(w) {
    const m = w.manager,
      signal = w.ctrl.signal;
    // Report the stall even if a nested tool ignores abort. Its physical slot stays occupied until it returns.
    const guard = setTimeout(
      () => blocked(w, "Manager evaluation timed out after 180 s"),
      180000,
    ).unref();
    try {
      const { evaluate } = await import("./manager.ts");
      signal.throwIfAborted();
      const d = await inspection.run(true, () =>
        evaluate({
          c: w.toolCtx,
          selected: m.selected,
          intent: w.intent,
          evidence: m.evidence,
          note: m.note,
          signal,
          usage: (r) => {
            if (!signal.aborted)
              pi.appendUsage?.({
                kind: "background_manager",
                provider: r.provider,
                model: r.model,
                usage: r.usage,
              });
          },
        }),
      );
      if (signal.aborted) return;
      if (d.action === "wake") return finish(w, "escalated", d.note);
      if (d.action !== "rearm")
        return quiet(w, d.action === "finish" ? "finished" : "blocked", d.note);
      m.note = d.note;
      m.evidence = undefined;
      if (d.tool) {
        w.params = { args: d.args, filter: d.filter };
        w.probe = d.tool;
        m.probe = { tool: d.tool, args: d.args, filter: d.filter };
      } else m.probe = undefined;
      queue(w, (d.afterSeconds ?? w.interval) * 1000);
    } catch (e) {
      if (!signal.aborted)
        quiet(
          w,
          "blocked",
          `Manager evaluation failed: ${String(e?.message || e).slice(0, 500)}`,
        );
    } finally {
      clearTimeout(guard);
    }
  }
  async function sample(w) {
    if (w.state !== "waiting") return;
    if (w.manager && !w.params) return manage(w);
    if (!w.params) return;
    const { args, filter } = w.params,
      signal = w.ctrl.signal;
    try {
      const inspect = () =>
        w.toolCtx.executeTool(w.probe ?? w.source, args, {
          signal,
        });
      const { result, isError } = await (w.manager
        ? inspection.run(true, inspect)
        : inspect());
      if (signal.aborted) return;
      if (isError)
        return w.manager
          ? quiet(w, "blocked", "Probe tool returned an error")
          : finish(w, "tool_error", "Source tool returned an error");
      const { sampleValue, project } = await import("./sample.ts");
      signal.throwIfAborted();
      const value = sampleValue(result);
      const hit = await projectSlot(() => project(filter, value, signal));
      if (signal.aborted) return;
      if (hit && w.manager) {
        // A broad predicate may remain true for hours. Don't buy another evaluation for the same observation
        // of the same probe. The filter is part of the identity: a new predicate is a new question.
        const signature = JSON.stringify([w.probe, args, filter, hit]);
        if (w.manager.lastHit === signature) {
          queue(w, w.interval * 1000);
          return;
        }
        w.manager.lastHit = signature;
        w.manager.evidence = clip(hit, 4096);
        w.params = undefined;
        await manage(w);
      } else if (hit) finish(w, "match", hit);
      else {
        if (w.manager) w.manager.lastHit = undefined;
        queue(w, w.interval * 1000);
      }
    } catch (e) {
      if (!signal.aborted)
        w.manager
          ? quiet(
              w,
              "blocked",
              `Probe failed: ${String(e?.message).slice(0, 256)}`,
            )
          : finish(w, "check_error", String(e.message).slice(0, 256));
    }
  }
  function queue(w, ms) {
    w.timer = setTimeout(() => {
      if (w.state === "waiting") {
        scheduledChecks.push(Object.assign(() => sample(w), { w }));
        drain();
      }
    }, ms).unref();
  }
  function assertOwner(c) {
    if (closing || !ctx || c.sessionManager.getSessionId() !== sessionId)
      fail("unavailable: inactive session");
  }
  async function start(p, c, signal) {
    externalControl();
    const gen = generation;
    const { run } = await import("./run.ts");
    signal?.throwIfAborted();
    assertOwner(c);
    if (gen !== generation) fail("unavailable: session changed");
    if (
      process.platform === "win32" ||
      Buffer.byteLength(p.command) > 65536 ||
      !p.command.trim()
    )
      fail("invalid: requires POSIX and a command of at most 64 KiB");
    if (physicalJobs >= 64 || (p.wakeOnExit && active("watch").length >= 64))
      fail("capacity: background limit");
    const j = add("job", p.label);
    Object.assign(j, { tail: "", end: 0, incomplete: false });
    const w = p.wakeOnExit ? link(j, {}) : null;
    physicalJobs++;
    jobs.add(j);
    j.done = new Promise((resolve) => {
      j.resolve = resolve;
    });
    function done() {
      physicalJobs--;
      jobs.delete(j);
      j.resolve();
      if (j.reason === "cleanup_error") uncertain = true;
      if (records.has(j.id)) {
        warming--;
        const watch = records.get(j.link);
        if (watch) finishLink(watch, j);
        prune("job");
      }
      changed();
    }
    try {
      run(j, p.command, c.cwd, p.timeoutSeconds, changed, done);
    } catch (e) {
      Object.assign(j, {
        state: "finished",
        reason: "start_error",
        error: e.code ?? "spawn failed",
        endedAt: Date.now(),
      });
      done();
    }
    return { id: j.id, ...(w ? { watchId: w.id } : {}) };
  }
  async function watch(p, c, signal) {
    externalControl();
    assertOwner(c);
    const gen = generation;
    let managed;
    if (p.intent !== undefined) {
      if (!p.intent.trim() || Buffer.byteLength(p.intent) > 4096)
        fail("invalid: intent must be 1..4096 bytes");
      const { selection } = await import("./manager.ts");
      managed = {
        intent: p.intent,
        manager: { selected: await selection(c) },
        ctrl: new AbortController(),
        toolCtx: c,
        interval: p.intervalSeconds ?? 60,
      };
      signal?.throwIfAborted();
      assertOwner(c);
      if (gen !== generation) fail("unavailable: session changed");
    }
    if (p.jobId) {
      const j = get(p.jobId);
      if (j.kind !== "job") fail("invalid: expected job");
      return { id: link(j, p, managed).id };
    }
    if (managed) {
      if (active("watch").length >= 64) fail("capacity: too many watches");
      const w = Object.assign(add("watch", p.label), managed, {
        source: "manager",
      });
      deadline(w, p.timeoutSeconds);
      queue(w, 0);
      return { id: w.id };
    }
    const { bounded } = await import("./sample.ts");
    signal?.throwIfAborted();
    assertOwner(c);
    if (gen !== generation) fail("unavailable: session changed");
    if (Buffer.byteLength(p.filter) > 4096) fail("capacity: filter too large");
    bounded(p.args, 32768, 4096);
    const names = c.tools.map((t) => t.name);
    const alias = (n) => n.replace(/^[0-9]|[^a-zA-Z0-9_$]/gu, "_");
    let matches = names.includes(p.tool)
      ? [p.tool]
      : names.filter((n) => alias(n) === p.tool);
    if (matches.length !== 1 || matches[0] === "background_watch")
      fail("invalid: ambiguous, recursive or unavailable source");
    if (active("watch").length >= 64) fail("capacity: too many watches");
    const w = add("watch", p.label);
    Object.assign(w, {
      source: matches[0],
      params: p,
      interval: p.intervalSeconds ?? 60,
      ctrl: new AbortController(),
      toolCtx: c,
    });
    deadline(w, p.timeoutSeconds);
    queue(w, 0);
    return { id: w.id };
  }
  function read(p) {
    const x = get(p.id),
      base = { ...metadata(x), label: x.label };
    if (x.kind === "job")
      return {
        ...base,
        ...readOutput(x, p.cursor),
        exitCode: x.exitCode ?? null,
        signal: x.signal ?? null,
        reason: x.reason,
        error: x.error,
        durationMs: (x.endedAt ?? Date.now()) - x.startedAt,
      };
    if (p.cursor !== undefined) fail("invalid: cursor only applies to jobs");
    return {
      ...base,
      source: x.source,
      noticeState: x.state,
      outcome: x.outcome,
      evidence: x.evidence,
      ...(x.deliveryError ? { error: x.deliveryError } : {}),
    };
  }
  function cancel(p) {
    externalControl();
    const x = get(p.id);
    let did = false;
    if (x.kind === "watch" && live(x) && !x.proposed) {
      if (x.state === "waiting") warming--;
      stopWait(x);
      x.state = "cancelled";
      x.endedAt = Date.now();
      did = true;
      prune("watch");
    } else if (x.kind === "job") {
      // A finished job can still have an unsent exit wake; cancelling the job suppresses it too.
      if (x.state !== "finished") did = !!x.stop?.("cancelled");
      if (records.has(x.link)) did = cancel({ id: x.link }).changed || did;
    }
    changed();
    return { id: x.id, kind: x.kind, changed: did, state: x.state };
  }
  async function reset(shutdown) {
    closing = true;
    generation = randomUUID();
    notices.reset();
    for (const x of records.values()) if (x.kind === "watch") stopWait(x);
    records.clear();
    warming = 0;
    const work = [...jobs];
    for (const j of work) j.stop?.("cancelled");
    changed();
    if (work.length) {
      let timer;
      await Promise.race([
        Promise.all(work.map((j) => j.done)),
        new Promise((r) => (timer = setTimeout(r, 1500))),
      ]);
      clearTimeout(timer);
    }
    closing = shutdown;
    dirty = true;
    if (ctx) pi.events.emit(CHANGED, snapshot());
    if (shutdown) ctx = undefined;
  }
  // SDK hosts may dispose a session without emitting session_shutdown. Pi runs registered session
  // resource cleanups from AgentSession.dispose(), so jobs never outlive the session that owns them.
  let offDispose;
  pi.on("session_start", (_, c) => {
    ctx = c;
    sessionId = c.sessionManager.getSessionId();
    closing = false;
    offDispose?.();
    const owner = sessionId;
    offDispose = registerSessionResourceCleanup((id) => {
      if (id !== owner) return;
      offDispose?.();
      offDispose = undefined;
      ctx = undefined;
      void reset(true);
    });
    changed();
  });
  pi.on("session_tree", () => reset(false));
  pi.on("session_shutdown", () => {
    offDispose?.();
    offDispose = undefined;
    return reset(true);
  });
  pi.on("cache_warming_decision", () =>
    warming > 0 ? { action: "warm" } : undefined,
  );
  return {
    start,
    retry: notices.retry,
    watch,
    read,
    cancel,
    snapshot,
    list: ({ kind, includeFinished }) => ({
      ...(uncertain
        ? {
            warning:
              "Process group cleanup could not be confirmed; inspect the host before a manual reload.",
          }
        : {}),
      items: all()
        .filter(
          (x) => (!kind || x.kind === kind) && (includeFinished || live(x)),
        )
        .map((x) => ({ ...metadata(x), label: x.label })),
    }),
  };
}
