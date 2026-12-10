import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import {
  createAgentSession,
  createMcpExtension,
  createCodemodeExtension,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import {
  createAssistantMessageEventStream,
  getModel,
} from "@earendil-works/pi-ai/compat";
import { Type } from "typebox";
import extension from "../src/index.mjs";

process.env.OPENAI_API_KEY = "fixture-not-a-real-key";
// Real Pi routing and Code Mode with a scripted provider; no credentials required.
for (const mode of [
  "busy-pair",
  "reject-draft",
  "idle-job",
  "managed-exit",
  "cleanup",
  "mcp",
  "stale-token",
  "dispose-pending",
  "dispose-ready",
])
  test(mode, async (t) => {
    const cwd = mkdtempSync(join(tmpdir(), "watch-sdk-")),
      agentDir = join(cwd, "agent");
    mkdirSync(agentDir);
    const inbox = join(cwd, "inbox.json");
    writeFileSync(
      inbox,
      JSON.stringify({ messages: [{ author: "Pat", text: "irrelevant" }] }),
    );
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const settingsManager = SettingsManager.inMemory({
      defaultTools: ["+codemode"],
      ...(mode === "managed-exit"
        ? { compaction: { enabled: false, keepRecentTokens: 1 } }
        : {}),
    });
    let hits = 0,
      first = false,
      unblock,
      observed = [],
      poll = [];
    let gatePi,
      rejected = 0;
    let managerCalls = 0,
      compactions = 0;
    const fixture = (pi) => {
      if (mode === "managed-exit") {
        pi.on("session_start", (_, ctx) => {
          t.mock.method(
            ctx.modelRegistry,
            "streamSimple",
            (_m, context, opt) => {
              assert(!JSON.stringify(context).includes("parent-secret"));
              assert.equal(opt.reasoning, undefined);
              managerCalls++;
              const act =
                managerCalls === 1
                  ? {
                      action: "inspect",
                      tool: "ticket-reader",
                      args: { v: "manager-evidence" },
                    }
                  : { action: "wake", note: "code regression in test" };
              return {
                result: async () => ({
                  provider: "openai",
                  model: "gpt-4o",
                  stopReason: "stop",
                  content: [{ type: "text", text: JSON.stringify(act) }],
                }),
              };
            },
          );
        });
        pi.on("session_before_compact", (e) => {
          compactions++;
          return {
            compaction: {
              summary: "fixture summary",
              tokensBefore: e.preparation.tokensBefore,
              firstKeptEntryId: e.preparation.firstKeptEntryId,
            },
          };
        });
      }
      pi.registerTool({
        name: "ticket-reader",
        label: "Ticket",
        description: "Read the test ticket.",
        parameters: Type.Object({ v: Type.String() }),
        async execute(_, p) {
          hits++;
          if (mode === "dispose-pending")
            await new Promise((r) => poll.push(r));
          return { content: [{ type: "text", text: p.v }], details: {} };
        },
      });
    };
    const resourceLoader = new DefaultResourceLoader({
      cwd,
      agentDir,
      settingsManager,
      noSkills: true,
      noThemes: true,
      noPromptTemplates: true,
      noContextFiles: true,
      extensionFactories: [
        createCodemodeExtension({ mode: "only", models: false }),
        fixture,
        ...(mode === "mcp"
          ? [
              createMcpExtension({
                loadConfig: () => ({
                  errors: [],
                  servers: [
                    {
                      name: "inbox",
                      source: "fixture",
                      config: {
                        command: process.execPath,
                        args: [
                          new URL("./inbox.mjs", import.meta.url).pathname,
                          inbox,
                        ],
                      },
                    },
                  ],
                }),
              }),
            ]
          : []),
        ...(process.env.BACKGROUND_PACK_PATH ? [] : [extension]),
        (pi) => {
          gatePi = pi;
        },
      ],
      ...(process.env.BACKGROUND_PACK_PATH
        ? { additionalExtensionPaths: [process.env.BACKGROUND_PACK_PATH] }
        : {}),
    });
    await resourceLoader.reload();
    const manager = SessionManager.inMemory(cwd);
    if (mode === "managed-exit") {
      const old = process.env.PI_CODING_AGENT_DIR;
      process.env.PI_CODING_AGENT_DIR = agentDir;
      t.after(() => {
        if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = old;
      });
      writeFileSync(
        join(agentDir, "background-manager.json"),
        JSON.stringify({ provider: "openai", model: "gpt-4o", effort: "off" }),
      );
      manager.appendMessage({
        role: "user",
        timestamp: Date.now(),
        content: "parent-secret ".repeat(400),
      });
    }
    const { session } = await createAgentSession({
      model: getModel("openai", "gpt-4o"),
      cwd,
      agentDir,
      resourceLoader,
      settingsManager,
      sessionManager: manager,
    });
    let calls = 0;
    session.agent.streamFunction = (m, c) => {
      const n = ++calls;
      observed.push(JSON.stringify(c.messages));
      const s = createAssistantMessageEventStream();
      const code =
        mode === "cleanup"
          ? n === 1
            ? `for(const label of ['temporary','intentional']) await tools.background_run({command:'sleep 60',label});return 'ready'`
            : `const {items}=await tools.background_list({});const target=items.find(x=>x.label==='temporary');const r=await tools.background_cancel({id:target.id});return {cancelled:r.changed,kept:items.find(x=>x.label==='intentional').label}`
          : mode === "mcp"
            ? `return await tools.background_watch({tool:'mcp__inbox__history',args:{},intervalSeconds:1,filter:'.structuredContent.messages[]|select(.author=="Alex")|.text'})`
            : mode === "managed-exit"
              ? `const {id}=await tools.background_run({command:'while ! test -f gate; do sleep .02; done; exit 1'}); return await tools.background_watch({jobId:id,intent:'Wake if the failure needs attention'})`
              : ["idle-job", "stale-token"].includes(mode)
                ? `return await tools.background_run({command:"while ! test -f gate; do sleep .02; done; printf fixture-job-value; exit 23",wakeOnExit:true})`
                : `const name=(await searchTools('ticket-reader')).find(t=>t.name==='ticket_reader').name; const ids=[]; for (const v of ['blue-evidence','green-evidence']) ids.push((await tools.background_watch({tool:v==='blue-evidence'?'ticket-reader':name,args:{v},filter:'.'})).id); return ids`;
      const msg = {
        role: "assistant",
        content:
          n === 1 || (mode === "cleanup" && n === 3)
            ? [
                {
                  type: "toolCall",
                  id: `step-${n}`,
                  name: "codemode",
                  arguments: { code },
                },
              ]
            : [{ type: "text", text: "ack" }],
        api: m.api,
        provider: m.provider,
        model: m.id,
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason:
          n === 1 || (mode === "cleanup" && n === 3) ? "toolUse" : "stop",
        timestamp: Date.now(),
      };
      s.push({ type: "start", partial: msg });
      const end = () => {
        s.push({ type: "done", reason: msg.stopReason, message: msg });
        s.end();
      };
      if (
        n === 2 &&
        ["busy-pair", "reject-draft", "dispose-ready"].includes(mode)
      )
        unblock = end;
      else setImmediate(end);
      return s;
    };
    session.subscribe((e) => {
      if (e.type === "agent_settled") first = true;
    });
    await session.bindExtensions({ mode: "rpc" });
    const prompt = session.prompt("fixture");
    async function until(f) {
      const end = Date.now() + 5000;
      while (!f()) {
        assert.ok(Date.now() < end, JSON.stringify(observed).slice(-1800));
        await delay(15);
      }
    }
    try {
      if (mode === "cleanup") {
        await prompt;
        assert.equal(calls, 4);
        assert.match(observed[2], /Still running/);
        assert.match(observed[3], /cancelled.{0,8}:true/);
        assert.match(observed[3], /kept.{0,8}:.{0,8}intentional/);
        return;
      }
      if (mode === "managed-exit") {
        await prompt;
        assert.equal(calls, 3);
        assert.equal(managerCalls, 0);
        writeFileSync(join(cwd, "gate"), "ok");
        await until(() => calls >= 4);
        assert.equal(managerCalls, 2);
        assert.equal(hits, 1);
        assert.equal(compactions, 1);
        assert.match(observed[3], /code regression/);
        assert.doesNotMatch(observed[3], /parent-secret/);
        return;
      }
      if (mode === "mcp") {
        await prompt;
        assert.equal(calls, 3); // includes one pre-settle cleanup reminder
        await delay(200);
        writeFileSync(
          inbox,
          JSON.stringify({
            messages: [
              { author: "Pat", text: "not-for-provider" },
              { author: "Alex", text: "mcp-nonce" },
            ],
          }),
        );
        await until(() => calls >= 4);
        assert.equal(calls, 4);
        assert.match(observed[3], /mcp-nonce/);
        assert.doesNotMatch(observed[3], /not-for-provider/);
        await session.extensionRunner.emit({
          type: "session_shutdown",
          reason: "quit",
        });
        return;
      }
      if (mode === "idle-job" || mode === "stale-token") {
        await prompt;
        assert.equal(calls, 3); // includes one pre-settle cleanup reminder
        assert.equal(first, true);
        if (mode === "stale-token")
          await session.extensionRunner.emit({
            type: "session_tree",
            oldLeafId: "a",
            newLeafId: "b",
          });
        writeFileSync(join(cwd, "gate"), "ok");
        if (mode === "stale-token") {
          await delay(200);
          assert.equal(calls, 3);
          return;
        }
        await until(() => calls >= 4);
        await delay(200);
        assert.equal(calls, 4);
        const last = JSON.parse(observed[3]).filter((m) =>
          JSON.stringify(m).includes("Pi Background — tool evidence"),
        );
        assert.equal(last.length, 1);
        assert.match(JSON.stringify(last), /fixture-job-value/);
        assert.match(JSON.stringify(last), /23/);
        return;
      }
      await until(() => hits === 2 && calls >= 2);
      if (mode === "dispose-pending") {
        await prompt;
        session.dispose();
        poll.forEach((r) => r());
        await delay(350);
        return;
      }
      await delay(350);
      assert.equal(calls, 2);
      assert.equal(first, false);
      if (mode === "dispose-ready") {
        session.dispose();
        unblock();
        await prompt.catch(() => {});
        await delay(400);
        return;
      }
      if (mode === "reject-draft") {
        // Install after the extension proposes its draft; a downstream handler can replace the batch.
        gatePi.on("agent_before_settle", (e) => {
          if (e.entries.some((x) => x.customType === "pi-background:notice:v1"))
            rejected++;
          return {
            entries: Array.from({ length: 520 }, () => ({
              type: "custom",
              customType: "other-extension",
              data: null,
            })),
            continue: false,
          };
        });
      }
      unblock();
      await prompt;
      await until(() => calls >= 3);
      await delay(350);
      assert.equal(calls, 3);
      assert.ok(observed[1].includes("watch_"));
      assert.match(observed[2], /blue-evidence/);
      assert.match(observed[2], /green-evidence/);
      if (mode === "reject-draft") assert.equal(rejected, 1);
      assert.match(observed[2], /tool evidence, not a user request/);
    } finally {
      if (mode === "cleanup")
        await session.extensionRunner.emit({
          type: "session_shutdown",
          reason: "quit",
        });
      session.dispose();
    }
  });
