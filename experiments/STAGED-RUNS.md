# Controlled request comparisons

Run `npm run build:dev` in the adapter checkout. Import `runStage` from
`dist/experiments/stage.js`. Deploy both `dist/src` and `dist/experiments/stage.js`
with the adapter dependencies. The npm product omits the experimental runner.

```js
import { runStage } from "./dist/experiments/stage.js"

const common = ["--loop-id", loopId, "--workspace", workspace, "--loopforge-cli", core,
  "--unattended", "--terminal-input", "--lifecycle-log", eventFile]
const args = index === 1 ? ["start", "--task", original, ...common] : ["resume", ...common]
process.exitCode = await runStage(args, { index, count, original })
```

Supply only the current original. Indices start at one. When the issuer
provides a separate immutable task, use that task on start and supply
`request` with the remaining trusted request fields including a new source
key. The first relation must be `new`. Replay an interrupted delivery using
the exact same source identity and content.

Each external request gets one committed round. A nonfinal submission must
continue with a fresh conversation. Only advance after checking the recorded
`stage_yield`, commit receipt and paused successor. A real blocker can end the
loop. The final step can request completion. This comparison constrains
decisions and cannot measure autonomous scheduling. Historical experiments
pin their own source revisions and audit contracts.

For a scripted check set `LOOPFORGE_CLI` to the core CLI and run
`node --test dist/test/stage.test.js dist/test/e2e/stage.test.js`.
