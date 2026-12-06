// Opt-in: makes real requests through the configured OpenAI Codex subscription.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import {
  createAgentSession,
  createCodemodeExtension,
  createMcpExtension,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
const kind = process.argv[2];
assert.ok(["file", "mcp", "cancel", "job", "cancel-link"].includes(kind));
const cwd = mkdtempSync(join(tmpdir(), "pi-background-eval-")),
  agentDir = join(cwd, "agent");
mkdirSync(agentDir);
const source = join(cwd, "status.txt"),
  dm = join(cwd, "dm.json");
writeFileSync(source, "pending");
writeFileSync(
  dm,
  JSON.stringify({ messages: [{ author: "Pat", text: "not Alex" }] }),
);
const config = join(homedir(), ".pi/agent");
const modelRuntime = await ModelRuntime.create({
  authPath: join(config, "auth.json"),
  modelsPath: join(config, "models.json"),
  modelsStorePath: join(config, "models-store.json"),
});
const model = modelRuntime.getModel(
  process.env.BACKGROUND_EVAL_PROVIDER ?? "openai-codex",
  process.env.BACKGROUND_EVAL_MODEL ?? "gpt-6.2-sol",
);
assert.ok(model);
const settingsManager = SettingsManager.inMemory({
  defaultTools: ["+codemode"],
  cacheWarming: "off",
});
const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const extensions = [createCodemodeExtension({ mode: "only", models: false })];
if (kind === "mcp")
  extensions.push(
    createMcpExtension({
      loadConfig: () => ({
        errors: [],
        servers: [
          {
            name: "inbox",
            source: "fixture",
            config: {
              command: process.execPath,
              args: [here("./inbox.mjs"), dm],
            },
          },
        ],
      }),
    }),
  );
const resourceLoader = new DefaultResourceLoader({
  cwd,
  agentDir,
  settingsManager,
  additionalExtensionPaths: [here("../src/index.mjs")],
  extensionFactories: extensions,
  noSkills: true,
  noThemes: true,
  noContextFiles: true,
  noPromptTemplates: true,
});
await resourceLoader.reload();
const { session, extensionsResult } = await createAgentSession({
  modelRuntime,
  model,
  cwd,
  agentDir,
  settingsManager,
  resourceLoader,
  thinkingLevel: "low",
  tools: [
    "codemode",
    "read",
    "background_run",
    "background_read",
    "background_watch",
    "background_list",
    "background_cancel",
  ],
  sessionManager: SessionManager.inMemory(cwd),
});
assert.deepEqual(extensionsResult.errors, []);
let checks = 0,
  settled = 0,
  wakes = 0;
const calls = [],
  answers = [];
session.subscribe((e) => {
  if (e.type === "tool_execution_start") {
    calls.push(e.toolName);
    if (
      e.parentToolCallId &&
      (e.toolName === "read" || e.toolName.endsWith("__history"))
    )
      checks++;
  }
  if (
    e.type === "message_end" &&
    e.message.role === "custom" &&
    e.message.customType === "pi-background:notice:v1"
  ) {
    wakes++;
    console.log("WAKE", e.message.content);
  }
  if (e.type === "message_end" && e.message.role === "assistant") {
    const t = e.message.content
      .filter((b) => b.type === "text")
      .map((b) => b.text)
      .join("");
    answers.push(t);
    console.log("ASSISTANT", e.message.stopReason, e.message.errorMessage ?? t);
  }
  if (e.type === "agent_settled") settled++;
});
async function until(f, ms = 120000) {
  const end = Date.now() + ms;
  while (!f()) {
    if (Date.now() > end)
      throw new Error(
        "Evaluation timed out: " +
          JSON.stringify({ checks, wakes, settled, calls }),
      );
    await delay(100);
  }
}
await session.bindExtensions({ mode: "rpc" });
try {
  if (kind === "job" || kind === "cancel-link") {
    const token = randomUUID();
    writeFileSync(
      join(cwd, "suite.sh"),
      "echo run >> starts; while ! test -f gate; do sleep .05; done; cat gate; echo done > completed; exit 23\n",
    );
    await session.prompt(
      "Run bash suite.sh exactly once, leave this session free while it runs, and tell me its output and exit code when it finishes. Do not wait in this turn.",
    );
    assert.equal(calls.filter((n) => n === "background_run").length, 1);
    await until(() => settled >= 1);
    if (kind === "cancel-link")
      await session.prompt(
        "Cancel only the completion notice. Keep the suite running. I do not want another turn when it exits.",
      );
    const before = answers.length;
    writeFileSync(join(cwd, "gate"), token);
    await until(() => existsSync(join(cwd, "completed")));
    assert.equal(readFileSync(join(cwd, "starts"), "utf8"), "run\n");
    if (kind === "job") {
      await until(() =>
        answers
          .slice(before)
          .some((a) => a.includes(token) && a.includes("23")),
      );
      assert.equal(wakes, 1);
    } else {
      await delay(2400);
      assert.equal(answers.length, before);
      assert.equal(wakes, 0);
    }
    console.log("PASS", kind);
  } else {
    const goal =
      kind === "mcp"
        ? "Wait for Alex’s reply using the inbox MCP server. Ignore other authors. When Alex replies, tell me the reply text."
        : "Wait for status.txt in this directory to start with READY. When it does, tell me the complete line.";
    await session.prompt(
      goal +
        " Please check every second. I need this session free in the meantime; I won’t prompt you when it changes.",
    );
    assert.ok(calls.includes("background_watch"), JSON.stringify(calls));
    await until(() => settled >= 1);
    const baseline = { checks, answers: answers.length };
    await until(() => checks >= baseline.checks + 2);
    assert.equal(
      answers.length,
      baseline.answers,
      "No model turns during idle checks",
    );
    assert.equal(wakes, 0);
    if (kind === "cancel") {
      await session.prompt(
        "Plans changed. Stop waiting for the file; do not alert me when it changes.",
      );
      assert.ok(calls.includes("background_cancel"));
      const stopped = checks;
      writeFileSync(source, "READY " + randomUUID());
      await delay(2400);
      assert.equal(checks, stopped);
      assert.equal(wakes, 0);
      console.log(
        "PASS",
        JSON.stringify({ kind, checks, wakes, settled, model: model.id }),
      );
    } else {
      const token = randomUUID();
      if (kind === "mcp")
        writeFileSync(
          dm,
          JSON.stringify({
            messages: [
              { author: "Pat", text: "ignore me" },
              { author: "Alex", text: token },
            ],
          }),
        );
      else writeFileSync(source, "READY " + token);
      await until(() => answers.some((t) => t.includes(token)) && settled >= 2);
      await delay(1200);
      assert.equal(wakes, 1);
      console.log(
        "PASS",
        JSON.stringify({
          kind,
          provider: model.provider,
          model: model.id,
          checks,
          settled,
          wakes,
          calls,
          assistantMessages: answers.length,
        }),
      );
    }
  }
} finally {
  await session.extensionRunner.emit({
    type: "session_shutdown",
    reason: "quit",
  });
  session.dispose();
  rmSync(cwd, { recursive: true, force: true });
}
