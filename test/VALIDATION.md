# Checking a release

`npm test` uses real Pi sessions with scripted providers and fixture tools. It requires Bash and jq, not model credentials. CI tests both the checkout and the package archive on Linux and macOS. SDK scenarios cover nested tool execution, cleanup of an obsolete job while an intentional one survives, managed evaluation after a job exits, and a real Pi compaction supplied by a fixture extension before the idle wake. Unit tests cover busy delivery, draft and input priority, batched notices, no-op/cancelled/failed compaction, stale callbacks, cancellation and nested control calls. `node test/stress.mjs` measures the scheduler at capacity, not provider latency.

## Optional real-manager evaluation

These commands spend provider quota. They use synthetic read-only build fixtures and an isolated session, never production tools or an actual CI service. Set the path to the installed `pi-claude-code` provider extension; it uses its normal Claude Code login. Do not copy tokens into the test directory.

```sh
export BACKGROUND_EVAL_EXTENSION=/path/to/pi-claude-code/src/index.ts
node test/manager-eval.mjs
node test/manager-eval.mjs --holdout
```

The manager is `claude-code/claude-haiku-5-5` at high effort for this evaluation only. The first suite tests eight outcomes, including retrying a runner, interpreting a rollback, handling lost access, ignoring instruction-like log text, and finishing quietly on job success. The second suite tests four cases where it must inspect build details, not just status. For rearmed probes the harness executes the actual jq predicate on both unchanged evidence and a later actionable state. `blocked` is a distinct decision that also notifies the creator. Output includes model request and token counts. A model can vary between runs: report failures too. These small fixtures do not establish a production error rate or dollar savings.

## Known limits

Pi 1.9 exposes compaction no-ops as error messages, not typed outcomes. An unrecognized error pauses idle delivery. A user cancellation and an extension declining compaction are indistinguishable; neither authorizes an uncompacted idle wake. Pi does not offer an atomic compact-only-if-idle operation. The extension checks Pi state immediately before calling, defers during observed input, drafts and dialogs, and rechecks before sending a wake. Other extensions can consume input without starting a run; a guard releases that reservation and rechecks state. RPC clients still have to handle Pi's own refusal of input during compaction. Manager tools have the creator's privileges; inspection instructions and evidence framing are not access control.
