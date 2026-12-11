import { Type as T } from "typebox";
import { Text, stripTerminalSequences } from "@earendil-works/pi-tui";
import { controller } from "./controller.ts";
import { clean } from "./notices.ts";
import { capResult } from "./output.ts";
const str = T.String({ minLength: 1 }),
  opt = T.Optional,
  sec = opt(T.Integer({ minimum: 1 })),
  label = opt(T.String());
const object = (p) => T.Object(p, { additionalProperties: false }),
  kind = T.Union([T.Literal("job"), T.Literal("watch")]);
const namespace = {
  name: "background",
  description: "Session-local jobs and one-shot result watches.",
};
const meta = {
  id: str,
  kind,
  state: str,
  startedAt: T.Number(),
  linkedJobId: opt(str),
  endedAt: opt(T.Number()),
  noticeState: opt(str),
  outcome: opt(str),
  label,
};
const nullable = (s) => T.Union([s, T.Null()]);
const outputs = {
  background_run: object({ id: str, watchId: opt(str) }),
  background_watch: object({ id: str }),
  background_cancel: object({
    id: str,
    kind,
    changed: T.Boolean(),
    state: str,
  }),
  background_list: object({
    items: T.Array(object(meta)),
    warning: opt(str),
    omitted: opt(T.Integer()),
  }),
  background_read: T.Object({
    ...meta,
    output: opt(T.String()),
    cursor: opt(T.Integer()),
    truncated: opt(T.Boolean()),
    outputFile: opt(str),
    outputFileError: opt(str),
    evidenceFile: opt(str),
    evidenceFileError: opt(str),
    outputIncomplete: opt(T.Boolean()),
    exitCode: opt(nullable(T.Integer())),
    signal: opt(nullable(str)),
    durationMs: opt(T.Number()),
    error: opt(str),
    reason: opt(str),
    source: opt(str),
    noticeState: opt(str),
    outcome: opt(str),
    evidence: opt(T.String()),
  }),
};
function display(text) {
  return clean(stripTerminalSequences(text));
}
export default function background(pi) {
  const c = controller(pi);
  function register(
    name,
    title,
    snippet,
    description,
    parameters,
    fn,
    extras = {},
  ) {
    pi.registerTool({
      name,
      namespace,
      label: title,
      description,
      promptSnippet: snippet,
      outputSchema: outputs[name],
      renderResult(result, options, theme, context) {
        const component = context.lastComponent ?? new Text("", 0, 0),
          v = result.structuredContent;
        const summary = v?.items
          ? `${v.items.length} activities`
          : v?.id
            ? `${v.id} · ${v.reason ?? v.outcome ?? v.state ?? "registered"}`
            : undefined;
        const raw = result.content?.find((b) => b.type === "text")?.text ?? "";
        component.setText(
          options.expanded || !summary
            ? display(raw)
            : theme.fg("muted", display(summary)),
        );
        return component;
      },
      parameters,
      ...extras,
      async execute(_, p, signal, _update, ctx) {
        signal?.throwIfAborted();
        if (p.label && clean(p.label) !== p.label)
          throw Error("invalid: plain text label required");
        // Reads answer from memory. Yield to the event loop first so a Code Mode script that polls in a
        // loop lets process exits, output and timers advance instead of starving the whole session.
        if (name === "background_read" || name === "background_list")
          await new Promise((r) => setImmediate(r));
        const value = capResult(await fn(p, ctx, signal));
        return {
          content: [{ type: "text", text: JSON.stringify(value) }],
          details: {},
          structuredContent: value,
        };
      },
    });
  }
  register(
    "background_run",
    "Start a background Bash job",
    "Run Bash without blocking this turn; optionally wake on exit",
    "Run once in the session directory. Optional wakeOnExit creates an event-driven completion watch. No stdin or terminal.",
    object({
      command: str,
      label,
      wakeOnExit: opt(T.Boolean()),
      timeoutSeconds: sec,
    }),
    c.start,
    {
      promptGuidelines: [
        "Use background_run with wakeOnExit for a finite job whose result should resume this session; omit it for no exit wake. For a managed exit check, omit wakeOnExit and use background_watch {jobId, intent}. Use ordinary Bash when you need the result now.",
      ],
    },
  );
  register(
    "background_watch",
    "Wake on a job exit or a matching tool result",
    "Wake this session when a job exits, a checked result matches, or a manager judges it needed",
    "Watch a fact with tool, args and jq filter (false matches; null waits), or delegate judgment with intent. A managed watch investigates and selects its own model-free rearm condition. jobId delays checking until the job exits. Polls never overlap; default interval 60 s.",
    object({
      jobId: opt(str),
      intent: opt(
        T.String({
          minLength: 1,
          description:
            "Self-contained goal: name the resource and when to wake you. The manager does not see this conversation.",
        }),
      ),
      tool: opt(str),
      args: opt(T.Object({}, { additionalProperties: true })),
      filter: opt(str),
      label,
      intervalSeconds: sec,
      timeoutSeconds: opt(
        T.Integer({
          minimum: 1,
          description:
            "Watch deadline from registration; does not stop the job.",
        }),
      ),
    }),
    (p, ctx, s) => {
      if (p.intent !== undefined) {
        if (
          p.tool !== undefined ||
          p.args !== undefined ||
          p.filter !== undefined
        )
          throw Error("invalid: choose intent or a deterministic probe");
      } else if (
        p.jobId
          ? p.tool !== undefined ||
            p.args !== undefined ||
            p.filter !== undefined ||
            p.intervalSeconds !== undefined
          : !p.tool || !p.args || !p.filter
      )
        throw Error("invalid: choose jobId or tool, args and filter");
      return c.watch(p, ctx, s);
    },
    {
      reachesTools: (p) =>
        p.intent !== undefined
          ? "all"
          : typeof p.tool === "string"
            ? [p.tool]
            : [],
      promptGuidelines: [
        "Use background_watch by default for waits expected to end soon and predictably; watch open-ended waits (reviews, other people) only when the user asks. Watch a repeatable result reader, not the action that starts work.",
        "Use background_watch intent when judging the result needs a model; a manager model the user picked with /background model checks it and wakes you only if needed. If no manager is set, ask the user or use {jobId} or {tool, args, filter}.",
        "A background_watch wake with outcome blocked means the watch stopped; its evidence gives the reason (such as a manager quota or auth error) and intent. Once the cause is fixed, recreate it; otherwise use a model-free watch or tell the user. When a wake or background_read is shortened, read or search the file it names.",
      ],
    },
  );
  register(
    "background_list",
    "List background activities",
    "List this branch's background jobs and watches",
    "List this branch’s jobs and watches. Finished records are opt-in.",
    object({ kind: opt(kind), includeFinished: opt(T.Boolean()) }),
    c.list,
    { annotations: { readOnlyHint: true } },
  );
  register(
    "background_read",
    "Read a background result",
    "Read job output or watch evidence (large results point to a file)",
    "Read job output and exit state, or watch evidence. Like bash, a result shows at most 50 KB / 2000 lines (the end of job output, the start of evidence); when truncated, outputFile or evidenceFile holds all of it. Pass the last cursor to read only newer job output.",
    object({
      id: str,
      cursor: opt(T.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
    }),
    c.read,
    { annotations: { readOnlyHint: true } },
  );
  register(
    "background_cancel",
    "Stop a job or cancel an unsent wake",
    "Stop a job or a watch that is no longer needed",
    "A watch ID stops waiting, not the job. A job ID stops its process group and suppresses its unsent exit wake.",
    object({ id: str }),
    c.cancel,
  );
  pi.registerMessageRenderer?.(
    "pi-background:notice:v1",
    (message, options, theme) => {
      const rows = String(message.content).split("\n"); // first line is provenance
      const text = options.expanded
        ? String(message.content)
        : rows
            .slice(1)
            .map((row) => {
              try {
                const v = JSON.parse(row);
                return `Background · ${v.id} · ${v.outcome}`;
              } catch {
                return "Background · result";
              }
            })
            .join("\n");
      return new Text(
        theme.fg(options.expanded ? "text" : "accent", display(text)),
        0,
        0,
      );
    },
  );
  const actions = [
    { value: "status", label: "Status — inspect jobs and watches" },
    { value: "model", label: "Model — configure manager model and effort" },
    { value: "compaction", label: "Compaction — compact before waking" },
    { value: "retry", label: "Retry — deliver results held after compaction" },
  ];
  async function compaction(arg, ctx) {
    const { settings, update } = await import("./settings.ts");
    const current = settings().compactBeforeWake;
    let next;
    if (arg === "on" || arg === "off") next = arg === "on";
    else if (!arg && ctx.mode === "tui") {
      const choice = await ctx.ui.select(
        `Compact before waking the agent (now ${current ? "on" : "off"})`,
        ["on", "off"],
      );
      if (!choice) return;
      next = choice === "on";
    } else if (!arg) next = !current;
    else return say(ctx, "Use /background compaction [on|off]");
    await update({ compactBeforeWake: next });
    say(ctx, `Compaction before background wakes: ${next ? "on" : "off"}`);
  }
  function say(ctx, text) {
    if (ctx.mode === "print") process.stdout.write(text + "\n");
    else ctx.ui.notify(text, "info");
  }
  function retry(ctx) {
    const n = c.retry();
    const text = n
      ? `Retrying delivery of ${n} background result${n === 1 ? "" : "s"}`
      : "No background results are waiting for delivery";
    if (ctx.mode === "print") process.stdout.write(text + "\n");
    else ctx.ui.notify(text, "info");
  }
  // Text summary for modes without the TUI inspector.
  function summary() {
    const { items, warning } = c.list({ includeFinished: false });
    const rows = items.map(
      (x) =>
        `${x.kind} ${x.state} ${x.label ? clean(x.label) + " " : ""}${x.id}`,
    );
    return [
      warning,
      rows.length ? rows.join("\n") : "No activity on this branch",
    ]
      .filter(Boolean)
      .join("\n");
  }
  pi.registerCommand("background", {
    description: "Background status and manager settings",
    // Offer only unfinished subcommand names. Pi applies a visible completion on Enter instead of running
    // the command, so a fully typed `/background status` must not show one.
    getArgumentCompletions: (prefix) => {
      const matches = actions.filter(
        (a) => a.value.startsWith(prefix) && a.value !== prefix,
      );
      return /\s/.test(prefix) || !matches.length
        ? null
        : matches.map((a) => ({
            value: a.value,
            label: a.value,
            description: a.label.split(" — ")[1],
          }));
    },
    handler: async (args, ctx) => {
      let [action, ...rest] = args.trim().split(/\s+/);
      if (!action && ctx.mode === "tui") {
        const choice = await ctx.ui.select(
          "Background",
          actions.map((a) => a.label),
        );
        if (!choice) return;
        action = actions.find((a) => a.label === choice)?.value;
      }
      if (action === "model") {
        const { configure } = await import("./manager.ts");
        return configure(rest.join(" "), ctx);
      }
      if (action === "retry" && !rest.length) return retry(ctx);
      if (action === "compaction" && rest.length <= 1)
        return compaction(rest[0] ?? "", ctx);
      if (action !== "status" || rest.length) {
        const usage =
          "Use /background status, /background model [provider/model effort], /background compaction [on|off] or /background retry";
        if (ctx.mode === "print") process.stderr.write(usage + "\n");
        else ctx.ui.notify(usage, "info");
        return;
      }
      if (ctx.mode !== "tui") {
        // Print mode has no notification surface; write the summary where the user sees it.
        if (ctx.mode === "print") process.stdout.write(summary() + "\n");
        else ctx.ui.notify(summary(), "info");
        return;
      }
      const { inspect } = await import("./inspect.ts");
      await inspect(ctx, c, pi.events);
    },
  });
}
