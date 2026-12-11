# Pi Background

Run a shell job, wait for a fact, or delegate a judgment. A job executes once. A watch decides when the creating agent needs another turn. Polling a tool with a jq filter does not call a model.

```sh
pi install git:github.com/zenworr/pi-background@main
```

Requires Pi 1.9+, Node 24+, and Bash on Linux or macOS. Tool probes require `jq`.

### Run a job

```js
return await tools.background_run({ command: 'npm test', wakeOnExit: true });
```

This returns a job `id` and an exit `watchId`. Omit `wakeOnExit` to run silently. Attach `background_watch({jobId})` later, including after a retained job has exited. Direct exit watches wake on any exit code.

### Wait for a fact

```js
return await tools.background_watch({
  tool: 'build_status', args: { build: 42 },
  filter: 'select(.state == "failed") | {state, url}',
  intervalSeconds: 30, timeoutSeconds: 900
});
```

Use a result reader, not the action that starts work. The first check runs promptly. Later checks wait for the previous one, then the interval (60 s by default). The filter receives structured content when available, otherwise text. Check the result envelope for native MCP tools. `null` or no output keeps waiting; the first other output, including `false`, wakes Pi once.

### Delegate a judgment

First select a manager model **and** effort with **Model** in the `/background` menu, `/background model`, or `/background model provider/model effort`. In the TUI, type to filter models as in Pi's `/model` picker, then choose the manager effort. This does not change the main session model. No default or fallback model is used: without a selection, or if the selected model is no longer available, `intent` is refused with an error that names the model-free alternatives, and nothing is created. The selection is user-local in `background-manager.json` in Pi's agent directory. Deterministic watches and jobs do not require it.

```js
return await tools.background_watch({
  intent: 'Watch build 42 in acme/api. Wake me for a code regression. If a runner retry is underway, keep watching. Finish quietly if it passes.',
  label: 'API build 42'
});
```

The manager gets the intent, relevant tool evidence and a short previous observation, not the creator's conversation. It can inspect using the creator's callable tools. It calls tools directly rather than through Code Mode; it cannot start or cancel its own jobs or watches. Its mandate is to investigate, not to change work; this is **not a read-only sandbox**. A managed watch sends that evidence to the selected provider. It can finish quietly, escalate, report that it is blocked, or set a jq probe that calls **the manager**, not the creator, when a result matches. It can also watch for a change in a small result it already inspected, or schedule a timed reevaluation. A blocked watch ends and wakes the creator once with JSON evidence: `reason` (including the provider's own error, such as a quota limit), `intent`, the manager's `lastNote` and `lastProbe`, and `jobId` if any. The creator can recreate the watch, switch to a model-free watch, or tell the user. There are no automatic retries. Manager requests are recorded as `background_manager` usage; model-free probes do not call the manager.

Use `{jobId, intent}` to have the manager evaluate an exit, without model polling while the process runs. One job has one completion watch; don't add `wakeOnExit` first if you want managed evaluation. Give jobs and watches descriptive labels, and include stable resource identifiers in intents.

### Delivery and cleanup

Ready results join an active run at settlement. Before starting a new idle turn the extension asks Pi to compact using its configured compactor, then delivers the batch. Already compacted or too small means proceed. A cancelled or failed compaction keeps evidence pending for the next run; use `/background retry` to try idle delivery again. Turn this off with **Compaction** in the `/background` menu or `/background compaction off` (on by default; stored in `background.json` in Pi's agent directory). If another extension stops the run before the notice reaches the model, the result stays pending and is delivered on the next idle wake. The extension's cache-warming vote is unchanged.

Before a run settles, a changed set of still-running work can prompt one cleanup step. Cancel only work no longer needed. There is no automatic turn-end cancellation.

- `background_list({})` or `/background status`: inspect this branch (in print and RPC modes, `/background status` returns a text summary). `includeFinished: true` includes recent finished records.
- `background_read({id})`: get the result and outcome. Evidence is stored whole. A wake shows each item in full when it fits a share of the model's context window; otherwise the notice says so and `background_read` returns all of it. One read returns up to 1 Mi UTF-16 units; when `more` is true, pass the returned `cursor` to continue. Jobs keep the last 16 Mi UTF-16 units of combined stdout/stderr; redirect to a file for a complete log of a larger output.
- `background_cancel({id})`: cancelling a watch stops its wait, **not** its job. Cancelling a job stops its process group and suppresses its pending exit watch, even after the job has exited.

Jobs and watches have no overall deadline unless you set `timeoutSeconds`. Switching branches, reloading Pi, quitting, or disposing an SDK session clears the handles and stops managed work. `/reload` loads changed extension code.
