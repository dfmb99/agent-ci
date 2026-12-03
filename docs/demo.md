# Local demo

The [recorded CLI session](demo-transcript.txt) shows both revisions, exact job results and measured overlap between the DAG's two child attempts.

Start the local services and create the example commits with `pnpm local:up`. The output includes `failing_commit` and `passing_commit`. Start `pnpm api`, `pnpm scheduler` and two copies of `pnpm worker` in separate terminals.

1. Run `pnpm cli submit demo <failing_commit> .agentci/workflow.yml --wait`. The API returns a failing `arithmetic.addition` check with a JUnit message. The independent integration job still finishes.
2. Run `pnpm cli submit demo <passing_commit> .agentci/workflow.yml --wait`. Inspect the two child attempts' overlapping timestamps. Both receive the build artifact under a fresh destination.
3. For automatic playback of worker failure and recovery, use `pnpm exec vitest run tests/e2e/reliability.test.ts`. It waits for a live job container, kills the worker, restarts the reconciler and checks that attempt 2 succeeds. It also checks active cancellation and timeout.
4. For automatic playback of MCP, run `pnpm exec vitest run tests/e2e/agent.test.ts`. It uses an actual SDK client over stdio and reads the failing check before verifying a corrected commit. An interactive MCP host can use the integration settings in the README.
