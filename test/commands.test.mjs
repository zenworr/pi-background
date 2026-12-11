import test from "node:test";
import assert from "node:assert/strict";
import extension from "../src/index.ts";

test("background menu and direct commands share status and model actions", async () => {
  const commands = new Map();
  extension({
    events: { on() {} },
    on() {},
    registerTool() {},
    registerCommand: (name, spec) => commands.set(name, spec),
  });
  const cmd = commands.get("background");
  assert.deepEqual(
    cmd.getArgumentCompletions("s").map((a) => a.value),
    ["status"],
  );
  assert.equal(cmd.getArgumentCompletions("").length, 4);
  // A complete subcommand must not keep a completion open; Pi would apply it instead of running.
  assert.equal(cmd.getArgumentCompletions("status"), null);
  assert.equal(cmd.getArgumentCompletions("model openai/"), null);
  let choice,
    inspected = 0;
  const prompts = [];
  const ctx = {
    mode: "tui",
    hasUI: true,
    modelRegistry: { getAvailable: () => [] },
    ui: {
      select: (title, items) => {
        prompts.push(title);
        if (title === "Background") return items[choice];
      },
      custom: () => {
        inspected++;
      },
      notify: assert.fail,
    },
  };
  await cmd.handler("", ctx); // dismiss menu
  assert.equal(inspected, 0);
  choice = 0;
  await cmd.handler("", ctx);
  await cmd.handler("status", ctx);
  assert.equal(inspected, 2);
  choice = 1;
  await cmd.handler("", ctx);
  await cmd.handler("model", ctx);
  assert.equal(inspected, 4); // both model entry points opened a TUI picker
  assert.deepEqual(prompts, ["Background", "Background", "Background"]);
  await cmd.handler("model", { ...ctx, mode: "rpc" });
  assert.equal(prompts.at(-1), "Background manager model");
  await assert.rejects(
    cmd.handler("model invalid", ctx),
    /Usage: \/background model/,
  );
});
