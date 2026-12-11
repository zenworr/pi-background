# Pi Background

Let your Pi agent run work in the background and get woken up when it needs to act.

```sh
pi install git:github.com/zenworr/pi-background@main
```

Requires Pi 1.9+, Node 24+, Bash, and `jq`. Linux or macOS.

## Run a command

```js
background_run({ command: "npm test", wakeOnExit: true })
```

## Wait for something

Check a tool every 30 seconds and wake the agent when the filter matches:

```js
background_watch({
  tool: "build_status", args: { build: 42 },
  filter: 'select(.state == "failed")',
  intervalSeconds: 30
})
```

Or wake it when a job exits:

```js
background_watch({ jobId: "job_…" })
```

## Let a cheaper model decide

Describe what matters. A manager model watches and wakes the agent only when needed:

```js
background_watch({
  intent: "Watch build 42 in acme/api. Wake me for a real failure; ignore runner retries."
})
```

Choose the manager model first with `/background model`.

## Check, read, cancel

```js
background_list({})
background_read({ id })
background_cancel({ id })
```

Large output is saved to a file; the result gives its path.

## Commands

| Command | Does |
|---|---|
| `/background status` | Show jobs and watches |
| `/background model` | Choose the manager model |
| `/background compaction on\|off` | Compact before waking the agent (default on) |
| `/background retry` | Retry a held wake |

## License

MIT
