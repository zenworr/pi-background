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
export function delivery(pi, getCtx, ready, take, changed) {
  let timer, offBoundary, offContext, claim, proposal, offTurn;
  function verifyProposal() {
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
        if (found && w.state === "ready") take(w);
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
  function removeBoundary() {
    offBoundary?.();
    offBoundary = undefined;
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
            let evidence = clean(clip(w.evidence ?? "", 2048));
            while (Buffer.byteLength(JSON.stringify(evidence)) > 2048)
              evidence = clip(
                evidence,
                Math.max(32, Math.floor(Buffer.byteLength(evidence) * 0.75)),
              );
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
  function batch() {
    const ws = ready().slice(0, 8);
    if (!ws.length) return;
    const m = message(ws);
    for (const w of ws) take(w);
    return m;
  }
  function flush() {
    const ctx = getCtx();
    if (!ctx || !ready().length || claim || proposal) return;
    let idle;
    try {
      idle = ctx.isIdle() && !ctx.hasPendingMessages();
    } catch {
      return;
    }
    if (!idle) {
      if (!offBoundary)
        offBoundary = pi.on("agent_before_settle", (e) => {
          removeBoundary();
          if (e.outcome !== "completed" || claim) return;
          const items = ready().slice(0, 8);
          if (items.length) {
            const id = randomUUID(),
              m = { ...message(items), details: { batchId: id } };
            proposal = {
              id,
              previous: getCtx().sessionManager.getLeafId(),
              items,
            };
            for (const w of items) w.proposed = true;
            offTurn = pi.on("turn_start", verifyProposal);
            return {
              entries: [...e.entries, { type: "custom_message", ...m }],
              continue: true,
            };
          }
        });
      later(500);
      return;
    }
    removeBoundary();
    const msg = batch();
    if (!msg) return;
    const key = randomUUID();
    claim = { key, msg };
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
          return { ...m, ...msg };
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
        clearClaim();
        later();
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
      clearClaim();
      later();
    }
  }
  pi.on("before_agent_start", (e) => {
    if (
      e.messageType === "custom" &&
      e.message.customType === TOKEN &&
      claim &&
      e.message.details?.key === claim.key
    ) {
      const m = claim.msg;
      clearClaim();
      later();
      return { message: m };
    }
  });
  pi.on("agent_settled", () => {
    verifyProposal();
    if (claim?.projected) clearClaim();
    if (ready().length) later();
  });
  return {
    notify: later,
    pending: () => !!claim,
    reset() {
      proposal = undefined;
      offTurn?.();
      offTurn = undefined;
      clearTimeout(timer);
      timer = undefined;
      removeBoundary();
      clearClaim();
    },
  };
}
