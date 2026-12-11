import {
  truncateToWidth,
  stripTerminalSequences,
} from "@earendil-works/pi-tui";
import { CHANGED } from "./status.mjs";
const safe = (x) =>
  stripTerminalSequences(String(x)).replace(
    /[\x00-\x09\x0b-\x1f\x7f-\x9f]/g,
    " ",
  );
export async function inspect(ctx, c, events) {
  await ctx.ui.custom((tui, theme, keys, done) => {
    let items = [],
      selected,
      warning,
      detail = false,
      confirm = false,
      follow = true,
      scroll = 0,
      body = [],
      stamp,
      lines,
      width,
      timer,
      disposed = false;
    function invalidate() {
      lines = undefined;
    }
    function paint() {
      invalidate();
      tui.requestRender();
    }
    function update() {
      if (disposed) return;
      ({ items, warning } = c.list({ includeFinished: true }));
      if (!items.some((x) => x.id === selected)) {
        selected = items[0]?.id;
        detail = false;
        confirm = false;
      }
      refresh();
      paint();
    }
    function refresh() {
      if (!detail || !selected || !follow) return;
      const v = c.read({ id: selected }),
        s = [v.cursor, v.state, v.evidence, v.reason].join("|");
      if (s === stamp) return;
      stamp = s;
      body = [
        ...(v.truncated && (v.outputFile || v.evidenceFile)
          ? [
              `[Showing the latest part. Full output: ${v.outputFile ?? v.evidenceFile}]`,
            ]
          : []),
        ...safe(v.output || v.evidence || "(no output)").split("\n"),
      ];
      if (follow) scroll = Math.max(0, body.length - 12);
      paint();
    }
    function retime() {
      clearInterval(timer);
      if (
        detail &&
        selected &&
        items.some(
          (x) =>
            x.id === selected && x.kind === "job" && x.state !== "finished",
        )
      )
        timer = setInterval(() => {
          try {
            refresh();
          } catch {
            update();
          }
        }, 250).unref();
    }
    function dispose() {
      disposed = true;
      clearInterval(timer);
      off();
    }
    function leave() {
      dispose();
      done();
    }
    const off = events.on(CHANGED, (s) => {
      if (s.sessionId === ctx.sessionManager.getSessionId()) {
        update();
        retime();
      }
    });
    update();
    return {
      dispose,
      invalidate,
      render(w) {
        if (lines && width === w) return lines;
        width = w;
        const i = items.findIndex((x) => x.id === selected),
          item = items[i],
          start = Math.max(0, i - 8);
        const rows =
          detail && item
            ? [
                `${item.kind} · ${item.state} · ${item.id}`,
                ...body.slice(scroll, scroll + 12),
              ]
            : items
                .slice(start, start + 12)
                .map(
                  (x) =>
                    `${x.id === selected ? "›" : " "} ${x.kind} · ${x.state} · ${safe(x.label || x.id)}`,
                );
        lines = [
          theme.fg("accent", "Background"),
          ...(warning ? [theme.fg("warning", warning)] : []),
          ...(rows.length ? rows : ["No activity on this branch"]),
          theme.fg(
            "dim",
            confirm
              ? "Stop process group? y / n"
              : detail
                ? "↑↓ scroll · f follow · x stop · Esc back"
                : "↑↓ select · Enter inspect · Esc close",
          ),
        ].map((t) => truncateToWidth(t, w));
        return lines;
      },
      handleInput(data) {
        if (confirm) {
          confirm = false;
          if (data === "y" && selected) c.cancel({ id: selected });
          paint();
          return;
        }
        if (keys.matches(data, "tui.select.cancel")) {
          if (!detail) return leave();
          detail = false;
          retime();
          paint();
          return;
        }
        const delta = keys.matches(data, "tui.select.up")
          ? -1
          : keys.matches(data, "tui.select.down")
            ? 1
            : 0;
        if (detail) {
          if (delta) {
            follow = false;
            scroll = Math.max(0, Math.min(body.length - 1, scroll + delta));
          } else if (data === "f") {
            follow = true;
            refresh();
            scroll = Math.max(0, body.length - 12);
          } else if (data === "x" && selected) {
            if (items.find((x) => x.id === selected)?.kind === "job")
              confirm = true;
            else c.cancel({ id: selected });
          }
        } else if (delta) {
          const i = items.findIndex((x) => x.id === selected);
          selected =
            items[Math.max(0, Math.min(items.length - 1, i + delta))]?.id;
        } else if (selected && keys.matches(data, "tui.select.confirm")) {
          detail = true;
          follow = true;
          stamp = undefined;
          refresh();
          retime();
        }
        paint();
      },
    };
  });
}
