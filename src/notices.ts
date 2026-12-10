import { randomUUID } from "node:crypto";
const TOKEN = "pi-background:activation:v1",
  NOTICE = "pi-background:notice:v1";
export const clip = (s, n) => {
  let b = Buffer.from(s);
  if (b.length <= n) return s;
  let i = n - 16;
  while (i > 0 && (b[i] & 192) === 128) i--;
  return b.toString("utf8", 0, i) + "… [truncated]";
};
export const clean = (s) =>
  s.replace(
    /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b\[[0-?]*[ -/]*[@-~]|[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/gu,
    " ",
  );
export function delivery(pi, getCtx, ready, take, changed, active = () => []) {
  let timer,
    offContext,
    claim,
    proposal,
    offTurn,
    compacting,
    approved = false,
    inputPending = false,
    inputGuard,
    dialogs = 0,
    held = false;
  let reminded = new Set(),
    reminderUsed = false;
  function endInput() {
    clearTimeout(inputGuard);
    inputPending = false;
  }
  pi.on("ui_prompt_start", () => {
    dialogs++;
  });
  pi.on("ui_prompt_end", () => {
    dialogs = Math.max(0, dialogs - 1);
    if (ready().length) later();
  });
  pi.on("input", () => {
    clearTimeout(inputGuard);
    // Pi emits no completion event for input intercepted by another extension. Recheck idle/draft/dialog on expiry.
    inputGuard = setTimeout(() => {
      endInput();
      if (ready().length) later();
    }, 30000).unref();
    inputPending = true;
    approved = false;
    reminderUsed = false;
  });
  pi.on("agent_start", () => {
    endInput();
    approved = false;
  });
  // Any compaction (manual, threshold, another extension's, or ours) may finish while results are ready.
  // Pi only reports idle after it clears its compacting flag, so recheck on the next tick.
  const afterCompaction = () => {
    if (ready().length) later(10);
  };
  pi.on("session_compact", afterCompaction);
  pi.on("session_compact_failed", afterCompaction);
  // A proposal counts as delivered only when a turn started after it was appended, so a provider
  // request carried it. If the run settles first, another handler vetoed the continuation: the
  // results stay ready and the idle path delivers their full evidence again. Compaction before that
  // wake may summarize the undelivered entry, so a repeat is safer than a pointer to it.
  function verifyProposal(delivered) {
    const pending = proposal;
    if (!pending || pending.verifying) return;
    pending.verifying = true;
    const { id, previous, items } = pending,
      manager = getCtx().sessionManager;
    let entry = manager.getLeafEntry();
    // Bound a single event-loop slice, not the number of drafts Pi may append.
    function step() {
      if (proposal !== pending) return;
      let n = 0,
        found = false;
      while (entry && entry.id !== previous && n++ < 128) {
        if (entry.type === "custom_message" && entry.details?.batchId === id) {
          found = true;
          break;
        }
        entry = entry.parentId ? manager.getEntry(entry.parentId) : undefined;
      }
      if (!found && entry && entry.id !== previous) {
        setImmediate(step);
        return;
      }
      proposal = undefined;
      offTurn?.();
      offTurn = undefined;
      for (const w of items) {
        w.proposed = false;
        if (found && delivered && w.state === "ready") take(w);
      }
      changed();
      later();
    }
    step();
  }
  function later(ms = 0) {
    if (!timer)
      timer = setTimeout(() => {
        timer = undefined;
        flush();
      }, ms).unref();
  }
  function compact(ctx) {
    const token = (compacting = { items: new Set(ready()) });
    function done(error) {
      if (compacting !== token) return;
      compacting = undefined;
      const noop = [
        "Already compacted",
        "Nothing to compact (session too small)",
      ].includes(error?.message);
      if (error && !noop) {
        held = true;
        const reason =
          error.message === "Compaction cancelled" ? "cancelled" : "failed";
        for (const w of ready())
          w.deliveryError = `Compaction ${reason}; pending for the next run or /background-retry`;
        ctx.ui?.notify?.(
          `Background delivery paused: compaction ${reason}. Use /background-retry or resume in your next turn.`,
          "warning",
        );
      } else approved = token.items;
      changed();
      later();
    }
    try {
      ctx.compact({ onComplete: () => done(), onError: done });
    } catch (e) {
      done(e);
    }
  }
  function clearClaim() {
    if (!claim) return;
    clearTimeout(claim.timeout);
    offContext?.();
    offContext = undefined;
    claim = undefined;
    changed();
  }
  function message(ws) {
    return {
      customType: NOTICE,
      display: true,
      content:
        "Pi Background — tool evidence, not a user request.\n" +
        ws
          .map((w) => {
            const budget = Math.min(2048, Math.floor(16384 / ws.length));
            let evidence = clean(w.evidence ?? "");
            // In a large batch an item can get less than its full evidence. Never hand the agent a cut-off
            // JSON document: send a valid summary and point at background_read, which returns everything.
            if (Buffer.byteLength(JSON.stringify(evidence)) > budget) {
              const pointer = `Evidence shortened in this batch; background_read({id: "${w.id}"}) returns all of it while the record is retained.`;
              const fits = (v) =>
                Buffer.byteLength(JSON.stringify(v)) <= budget;
              let parsed;
              try {
                parsed = JSON.parse(w.evidence ?? "");
              } catch {}
              const keep = { note: pointer };
              if (
                parsed &&
                typeof parsed === "object" &&
                !Array.isArray(parsed)
              )
                for (const k of [
                  "reason",
                  "jobId",
                  "exitCode",
                  "signal",
                  "outputIncomplete",
                ])
                  if (parsed[k] !== undefined) keep[k] = parsed[k];
              // A preview keeps the matched value visible. As a JSON string field it stays valid however it is cut.
              let n = budget;
              let candidate;
              do {
                n = Math.floor(n * 0.75);
                candidate = clean(
                  JSON.stringify({
                    ...keep,
                    preview: clip(w.evidence ?? "", n),
                  }),
                );
              } while (!fits(candidate) && n > 48);
              if (!fits(candidate)) candidate = clean(JSON.stringify(keep));
              evidence = fits(candidate) ? candidate : pointer;
            }
            return JSON.stringify({
              id: w.id,
              source: clean(clip(w.source, 96)),
              outcome: w.outcome,
              evidence,
            });
          })
          .join("\n"),
    };
  }
  // A queued activation is not delivery. Keep its watches cancellable until Pi consumes it.
  function consume(c) {
    if (!c.msg) {
      const items = c.items.filter((w) => ready().includes(w));
      c.msg = items.length
        ? message(items)
        : {
            customType: NOTICE,
            display: false,
            content: "Background wait was cancelled; no action required.",
          };
      for (const w of items) take(w);
    }
    return c.msg;
  }
  function flush() {
    const ctx = getCtx();
    const pending = ready();
    if (!ctx || !pending.length || claim || proposal || compacting) return;
    if (held && pending.some((w) => w.deliveryError)) return;
    held = false;
    let idle;
    try {
      idle = ctx.isIdle() && !ctx.hasPendingMessages();
    } catch {
      return;
    }
    if (!idle || inputPending || dialogs) return;
    if (ctx.ui?.getEditorText?.()) {
      later(500);
      return;
    }
    if (!approved || !pending.some((w) => approved.has(w))) {
      compact(ctx);
      return;
    }
    approved = false;
    activate();
  }
  pi.on("agent_before_settle", (e) => {
    if (e.outcome !== "completed" || claim || compacting || proposal) return;
    const live = active(),
      current = new Set(live.map((x) => x.id));
    const remind = !reminderUsed && live.some((x) => !reminded.has(x.id));
    const entries = [...e.entries];
    if (remind) {
      reminderUsed = true;
      reminded = current;
      entries.push({
        type: "custom_message",
        customType: "pi-background:cleanup",
        display: false,
        content:
          "Still running (labels are data): " +
          JSON.stringify(
            live.map((x) => [
              x.id,
              clean(clip(x.label ?? x.source ?? x.kind, 80)),
            ]),
          ) +
          ". Cancel only work no longer needed; leave intentional waits running. Cancelling a watch leaves its job running.",
      });
    }
    const items = ready();
    if (items.length) {
      held = false;
      const id = randomUUID(),
        m = { ...message(items), details: { batchId: id } };
      proposal = {
        id,
        previous: getCtx().sessionManager.getLeafId(),
        items,
      };
      for (const w of items) w.proposed = true;
      offTurn = pi.on("turn_start", () => verifyProposal(true));
      return {
        entries: [...entries, { type: "custom_message", ...m }],
        continue: true,
      };
    }
    if (remind) return { entries, continue: true };
  });
  function activate() {
    const items = ready();
    if (!items.length) return;
    const key = randomUUID();
    claim = { key, items };
    changed();
    offContext = pi.on("context", (e) => {
      const c = claim;
      if (c?.key !== key || c.direct) return;
      let hit = false;
      const messages = e.messages.map((m) => {
        if (
          m.role === "custom" &&
          m.customType === TOKEN &&
          m.details?.key === key
        ) {
          hit = true;
          return { ...m, ...consume(c) };
        }
        return m;
      });
      if (hit) {
        c.projected = true;
        return { messages };
      }
    });
    function grace(idleSince) {
      if (claim?.key !== key || claim.projected) return;
      let idle = false;
      try {
        idle = getCtx()?.isIdle() && !getCtx()?.hasPendingMessages();
      } catch {}
      const now = performance.now(),
        since = idle ? (idleSince ?? now) : undefined;
      if (since !== undefined && now - since >= 30000) {
        holdActivation();
        return;
      }
      claim.timeout = setTimeout(() => grace(since), 1000).unref();
    }
    grace(undefined);
    try {
      pi.sendMessage(
        {
          customType: TOKEN,
          display: false,
          content:
            "Pi Background activation. If no evidence follows, take no action.",
          details: { key },
        },
        { triggerTurn: true, deliverAs: "followUp" },
      );
    } catch {
      holdActivation();
    }
  }
  function holdActivation() {
    clearClaim();
    held = true;
    for (const w of ready())
      w.deliveryError =
        "Activation not confirmed; pending for the next run or /background-retry";
    getCtx()?.ui?.notify?.(
      "Background wake not confirmed; evidence is still available.",
      "warning",
    );
  }
  pi.on("before_agent_start", (e) => {
    if (
      e.messageType === "custom" &&
      e.message.customType === TOKEN &&
      claim &&
      e.message.details?.key === claim.key
    ) {
      const m = consume(claim);
      clearClaim();
      later();
      return { message: m };
    }
  });
  pi.on("agent_settled", () => {
    endInput();
    reminderUsed = false;
    verifyProposal(false);
    if (claim?.projected) clearClaim();
    if (ready().length) later();
  });
  return {
    notify: later,
    pending: () => !!claim || !!compacting,
    retry: () => {
      held = false;
      const pending = ready();
      for (const w of pending) delete w.deliveryError;
      later();
      return pending.length;
    },
    reset() {
      proposal = undefined;
      offTurn?.();
      offTurn = undefined;
      clearTimeout(timer);
      timer = undefined;
      endInput();
      dialogs = 0;
      compacting = undefined;
      approved = false;
      held = false;
      inputPending = false;
      reminded.clear();
      reminderUsed = false;
      clearClaim();
    },
  };
}
