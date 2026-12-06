import test from "node:test";
import assert from "node:assert/strict";
import { visibleWidth } from "@earendil-works/pi-tui";
import { inspect } from "../src/inspect.mjs";
test("inspection respects width, reuses frames and does not stop work on close", async () => {
  let off = 0,
    stops = 0,
    view,
    repaints = 0,
    listener;
  const sessionManager = { getSessionId: () => "t" };
  const ctx = {
    sessionManager,
    ui: {
      custom: (fn) => {
        view = fn(
          { requestRender: () => repaints++ },
          { fg: (_, v) => v },
          { matches: (s, k) => s === k },
          () => {},
        );
      },
    },
  };
  await inspect(
    ctx,
    {
      list: () => ({
        items: [
          {
            id: "job_a",
            kind: "job",
            state: "finished",
            label: "猫".repeat(30),
          },
        ],
      }),
      read: () => ({
        output: "\x1b]52;c;danger\x07hello",
        cursor: 5,
        state: "finished",
      }),
      cancel: () => {
        stops++;
      },
    },
    {
      on: (_, fn) => {
        listener = fn;
        return () => off++;
      },
    },
  );
  const n = repaints;
  for (const w of [12, 24, 43, 120]) {
    const rows = view.render(w);
    assert(rows.every((r) => visibleWidth(r) <= w));
    assert.equal(view.render(w), rows);
  }
  assert.equal(n, repaints);
  listener({ sessionId: "wrong" });
  assert.equal(n, repaints);
  view.handleInput("tui.select.confirm");
  assert(!view.render(43).join("").includes("\x07"));
  view.handleInput("tui.select.cancel");
  view.handleInput("tui.select.cancel");
  assert.equal(stops, 0);
  assert.equal(off, 1);
});
