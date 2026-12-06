# Pi Background

Run a command once and let Pi continue when it exits. To wait for something outside the shell, watch a Pi or MCP tool until it returns the value you need. Neither kind of wait needs a model turn to check for completion.

```sh
pi install git:github.com/zenworr/pi-background@main
```

Requires Pi 1.8 or later and Node.js 24 or later. Shell jobs use Bash on Linux or macOS. Tool watches need `jq` on `PATH`.

## Run a job

```js
// Pi Code Mode: start the tests, keep the handles, and leave the turn free.
return await tools.background_run({ command: 'npm test', wakeOnExit: true });
```

The result contains a job `id` and a `watchId`. Pi gets the exit status and an output excerpt when the job finishes. Omit `wakeOnExit` to run silently. To request a wake later, call `background_watch({ jobId: id })`. Both forms use the exit event; there is no need to poll the job.

## Watch a tool result

For example, if `build_status` returns `{state, url}`, select the terminal result with `jq`:

```js
return await tools.background_watch({
  tool: 'build_status', args: { build: 42 },
  filter: 'select(.state == "passed" or .state == "failed") | {state, url}',
  intervalSeconds: 15, timeoutSeconds: 900
});
```

Watch a tool that **reads** the result, not one that starts the build. The first check runs promptly. Later checks wait for the previous one to finish, then wait the interval (60 seconds by default). The filter receives structured content when available, otherwise text. For a native MCP tool, inspect its result envelope to find the field to select. `empty` or `null` keeps waiting; the first other value, including `false`, wakes Pi once. A check error or deadline ends the watch.

## Inspect or stop work

- `background_list({})` lists active work. Pass `includeFinished: true` to see recent results. Use `/background` for the interactive view.
- `background_read({ id })` returns job output and exit status, or a watch’s outcome and evidence. Pass the last `cursor` to read only new output. Jobs retain the last 16,384 UTF-16 units of combined stdout and stderr; redirect output to a file if you need a full log.
- `background_cancel({ id: watchId })` cancels an unsent notice and leaves the job running. Passing a **job ID** instead stops its process group and cancels its pending exit watch.

Jobs and watches have no deadline unless you set `timeoutSeconds`. A job deadline stops the process group; a watch deadline stops only the wait. Both belong to the current session branch: switching branches, reloading Pi, or quitting clears the handles and stops managed work.
