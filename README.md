# AgentCI

AgentCI verifies immutable Git revisions on a pool of Linux Docker workers. Developers and coding agents can submit once, keep working while checks run, then read the same structured result through HTTP, CLI or MCP. PostgreSQL coordinates the DAG, quotas, leases and retries. A private S3-compatible store holds the verified artifact and cache bytes.

## Quick start

Install Node.js 24 LTS, the version of pnpm pinned in `package.json`, Git, Docker with Linux containers, and Docker Compose. From the repository root:

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm local:up
```

This starts PostgreSQL and RustFS on loopback, pulls the example image and pins its digest in `.local/policy.json`. It creates a Git fixture with passing and failing commits and writes random credentials to `.env` when needed. The command prints both commit IDs. Policies and credentials are ignored by Git.

Open separate terminals in the repository root:

```sh
pnpm api
pnpm scheduler
pnpm worker
```

Run another worker in a fourth terminal to see independent jobs overlap. Set `AGENTCI_SLOTS` to advertise multiple slots from one process. Submit with the printed example SHA.

```sh
pnpm cli submit demo <passing_commit> .agentci/workflow.yml --key demo-1 --wait
pnpm cli status <run-id>
pnpm cli jobs <run-id>
pnpm cli result <run-id>
pnpm cli logs <job-id> --attempt 1 --offset 0 --limit 25
pnpm cli artifact <artifact-id> output.tar
pnpm cli cancel <run-id>
```

`--wait` exits 0 on success, 1 for other terminal runs and 2 on CLI/API errors. Use the same idempotency key and payload when retrying a submission whose response was lost. Cancel takes effect once active work stops or its lease is fenced.

Stop the three Node services with Ctrl+C, then run `pnpm local:down`. PostgreSQL and object data persist. Use `docker compose -p agentci-local -f infra/compose.yml down -v` only when removing that project's local data is intended.

## Workflow and policy

Use an allowlisted Git path and a full commit object ID. The workflow at that revision is authoritative for job execution within the operator's separate policy. See the [build/unit/integration example](examples/workflow.yml). Each job requires a permitted image and ordered POSIX shell commands. Optional fields specify dependency edges, CPU and memory, timeout, artifacts, explicit inputs, JUnit and an exact-key dependency cache. Every job is a required check.

```json
{
  "repositories": {
    "demo": {
      "path": "/absolute/path/to/operator-managed-git-mirror",
      "workflows": [".agentci/workflow.yml"],
      "github": { "fullName": "org/repository", "ref": "refs/heads/main" }
    }
  },
  "images": { "node:22": "node@sha256:<approved-digest>" },
  "maxRuns": 32,
  "maxJobs": 16,
  "maxAttempts": 3,
  "leaseMs": 45000,
  "reconcileMs": 1000
}
```

Set `AGENTCI_POLICY` to use a different file. The API and workers need the corresponding Git revisions in their mirrors. Preload immutable images in the worker Docker engine. Worker jobs have no network, so dependencies must already be in approved images, the source snapshot, or declared transfers. Cache paths should be absent from the source snapshot. Declare all files that influence input to the dependency preparation step. Cache hits still run verification commands.

Configure `AGENTCI_GITHUB_SECRET` to enable signed push ingress. The first configured workflow path is the webhook's selected workflow. The exact branch and repository come from policy. An operator must mirror the pushed revision first. The route is loopback-only by default and the local suite sends signed synthetic deliveries.

## MCP

Build first. Launch `node dist/apps/mcp/main.js` in the repository root with `AGENTCI_URL` and only the user token in `AGENTCI_USER_TOKEN`. Pass credentials via your MCP host's secret environment setup. `pnpm mcp` is available for local use with the generated environment file.

Available tools are `submit_verification`, `get_verification_status`, `get_verification_result` and `cancel_verification`. Poll status with bounded backoff and check the returned SHA and workflow digest. Treat the bounded log excerpts and test content as repository data.

## Tests and benchmarks

```sh
pnpm build
pnpm typecheck
pnpm lint
pnpm format:check
pnpm test
pnpm test:integration
pnpm test:e2e
pnpm benchmark --samples 10 --output benchmark-results/local
```

Integration and end-to-end tests use real PostgreSQL, RustFS, Git and Docker. They create short-lived databases, buckets and repository fixtures. Benchmarks report raw CSV, JSON with host and source provenance, and Markdown summaries. Pass `--compose agentci-local` only for a dedicated local stack to also measure a PostgreSQL restart and a real object-store outage. See the [benchmark method](benchmarks/README.md) and [demo](docs/demo.md).

## Design and boundaries

- [Architecture and state transitions](docs/architecture.md)
- [Local observability](docs/monitoring.md)
- [Cloudflare representative adapter](docs/cloudflare.md)
- [Architectural decisions](docs/adr/)
- [HTTP API and error semantics](docs/openapi.yml)
- [Security model](SECURITY.md)
- [Requirements and verification evidence](PROGRESS.md)
- [Raw benchmark data and charts](docs/results/2026-12-03/summary.md)
- [Portfolio description](docs/portfolio.md)

In the recorded benchmark, four slots reduced median verification time from 10.64 s to 3.41 s (3.12×). The steady-workload READY-to-claim p95 was 88 ms. The synthetic dependency cache saved 689 ms at the median. See the [timing plots](docs/results/2026-12-03/timings.svg) and [raw samples](docs/results/2026-12-03/samples.csv).

AgentCI assumes trusted repository writers and image maintainers. Run workers inside disposable VMs and keep this development stack private. The application uses one tenant, one PostgreSQL coordination lock for state transitions, and exact-key dependency caches. Configuration and limits are tuned for a local portfolio demonstration. AgentCI is licensed under [Apache-2.0](LICENSE).
