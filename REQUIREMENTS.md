# AgentCI — Business and Technical Requirements

**Version:** 1.0 · Proposed specification · 2 December 2026\
**Project type:** Open-source portfolio project\
**Primary language:** TypeScript\
**Status:** Design proposal; no features or performance results are claimed to be implemented.

## 1. Executive summary

AgentCI is a distributed continuous integration engine designed for developers and AI coding agents. It accepts a repository revision and a declarative verification workflow, schedules dependent jobs across isolated execution workers, captures logs and artifacts, and returns deterministic, machine-readable verification results.

The project addresses a practical bottleneck: code generation can become faster than build, test and security verification. AgentCI should shorten feedback loops through parallel execution, reusable caches, asynchronous submission and reliable execution, without weakening verification or security.

The portfolio objective is to demonstrate systems engineering rather than merely configuring an existing CI product: implement the workflow state machine, dependency scheduler, worker protocol, failure recovery, cache semantics and measurement harness. Use established infrastructure libraries where appropriate; do not reinvent storage engines or container runtimes.

## 2. Business requirements

| ID | Requirement | Priority | Business acceptance criterion |
|---|---|---|---|
| BR-01 | Developers can submit a revision for verification without manually provisioning a worker. | Must | A CLI or API submission returns a run ID and eventually a terminal result. |
| BR-02 | AI agents can request and consume verification programmatically. | Must | An MCP client can submit a run, inspect status and receive structured failures without parsing console output. |
| BR-03 | Independent verification jobs execute concurrently. | Must | A controlled DAG demonstrates overlap and shorter elapsed time than sequential execution under equal resource constraints. |
| BR-04 | Execution is reproducible and traceable. | Must | Each run records commit SHA, normalized workflow digest, image digest, job attempts and result metadata. |
| BR-05 | Worker failures do not permanently strand jobs. | Must | Killing a worker results in lease expiration and bounded recovery or a documented terminal failure. |
| BR-06 | Results are trustworthy and do not bypass required checks. | Must | A failed required check cannot produce a successful run; infrastructure errors are distinguished from test failures. |
| BR-07 | Execution is constrained and secrets protected. | Must | Resource limits, timeouts, restricted privileges and scoped credentials are tested; the MVP rejects untrusted submissions. |
| BR-08 | Repeated builds can reuse valid outputs. | Should | Controlled warm/cold benchmarks and invalidation tests demonstrate correct cache reuse. |
| BR-09 | Engineers can diagnose execution bottlenecks. | Should | Metrics expose queue delay, duration, throughput, retries and cache hits. |
| BR-10 | The system can demonstrate a Cloudflare-native deployment path. | Should | A documented adapter executes a representative workflow using supported Cloudflare services, subject to verified availability and cost. |
| BR-11 | Operators can cancel runs and prevent runaway costs. | Must | Cancellation, concurrency quotas and maximum execution durations are enforced. |
| BR-12 | External repositories can trigger CI automatically. | Should | A signed GitHub webhook triggers a deduplicated run for an immutable revision. |

### 2.1 Users and use cases

- **Developer:** submit a commit, inspect status and logs, retrieve artifacts, cancel a run.
- **AI coding agent:** submit a verification job, continue other work, retrieve structured failures and retry after changing code. The agent cannot mark its own checks as passed.
- **Platform operator:** configure worker capacity, inspect bottlenecks, quarantine workers and investigate failed runs.
- **Repository maintainer:** define required checks, permitted images, resource budgets and trusted submission policies.

### 2.2 Scope and non-goals

MVP: one trusted tenant, explicit repository allowlist, Linux execution, TypeScript control plane, PostgreSQL durable state, multiple Docker-backed workers, a small YAML workflow language, CLI/API, MCP, logs, artifacts and benchmark suite.

Later: content-addressable caching, GitHub integration, Cloudflare adapter, richer policies and observability. No production-grade public multi-tenancy, arbitrary untrusted pull request execution, full GitHub Actions compatibility, hosted UI marketplace, deployment automation, automatic merge, or autonomous code generation is required. A dashboard is optional; the CLI and API are sufficient.

## 3. Architecture

```mermaid
flowchart TD
  A[Developer CLI / GitHub webhook] --> API[TypeScript API]
  B[AI agent / MCP server] --> API
  API --> DB[(PostgreSQL: runs, jobs, leases, events)]
  S[Scheduler / reconciler] <--> DB
  W1[Worker A] <--> API
  W2[Worker B] <--> API
  W1 --> C1[Isolated job container]
  W2 --> C2[Isolated job container]
  W1 --> O[(Object storage: logs, artifacts, cache)]
  W2 --> O
  API --> O
  S --> M[Metrics and tracing]
  API --> M
  W1 --> M
  W2 --> M
```

### 3.1 Technology choices

| Component | Proposed implementation | Reason |
|---|---|---|
| Monorepo | pnpm workspaces, TypeScript strict mode | Shared contracts and end-to-end types |
| API | Fastify, schema validation with Zod or JSON Schema | Lightweight typed HTTP control plane |
| Scheduler | TypeScript service + PostgreSQL transactions | Durable, inspectable state and atomic claims |
| Database | PostgreSQL, migrations | Authoritative run/job state |
| Worker | TypeScript process, Docker Engine adapter | Local reproducible execution |
| Object storage | S3-compatible MinIO locally; R2 adapter later | Portable artifacts and logs |
| CLI | Node.js CLI | Developer and scripting interface |
| MCP | TypeScript MCP SDK | Agent-accessible tools |
| Observability | OpenTelemetry, Prometheus, Grafana | Measurable system behavior |
| Tests | Vitest, integration tests against real services | Deterministic unit and failure-path tests |
| Local infrastructure | Docker Compose | Reproducible development environment |

Redis is optional for notifications or a future queue adapter. The MVP uses PostgreSQL as the single durable source of truth; introducing Redis as an additional authoritative queue would require solving cross-store consistency. Dependency versions and Cloudflare APIs must be verified against current official documentation during implementation.

### 3.2 Execution flow

1. Authenticate submission; authorize repository and enforce quotas.
2. Resolve and pin a commit SHA; retrieve the workflow from that revision under trusted policy.
3. Validate schema, DAG, resource limits and allowed images; persist run and jobs transactionally.
4. Mark dependency-free jobs READY. Workers poll/long-poll the API for eligible jobs.
5. Atomically claim a job, create an attempt and lease token; worker starts an isolated container.
6. Fetch source at the pinned revision; restore valid cache; execute commands in order; stream or upload logs.
7. Collect declared outputs, upload artifacts, report exit status and structured test results.
8. Reconcile dependent jobs; finalize run once required jobs are terminal; expose results to CLI, MCP and GitHub.

## 4. Functional requirements

| ID | Feature | Implementation and acceptance |
|---|---|---|
| FR-01 | Submit run | POST accepts repository, SHA, workflow path and optional idempotency key. Identical authorized replay returns same run; different payload with same key returns conflict. |
| FR-02 | Workflow parser | Strict schema, unique job IDs, bounded job count, valid dependency references, cycle rejection, unknown field rejection. |
| FR-03 | DAG scheduling | Only jobs whose required dependencies succeeded become READY; failed dependencies cause SKIPPED jobs; unrelated branches can continue. |
| FR-04 | Distributed claim | Atomic transaction using row locking or equivalent; no two valid active leases for one job. |
| FR-05 | Worker lifecycle | Registration, heartbeat, capacity advertisement, claim, renew, complete, graceful drain. |
| FR-06 | Failure recovery | Expired lease is reconciled; retry infrastructure failures up to a bounded budget; stale attempt completion rejected. |
| FR-07 | Execution | Fresh workspace and container per attempt, explicit working directory, ordered commands, nonzero exit failure, enforced timeout. |
| FR-08 | Artifacts | Declared paths only; bounded uploads, checksums, immutable attempt-specific keys, authorized download. |
| FR-09 | Logs | Timestamped stdout/stderr with size limits, redaction and pagination; correlate with attempt. |
| FR-10 | Cache | Exact-key restore; validated inputs and namespace; atomic publish; verify content digest; cache failure never falsely passes a check. |
| FR-11 | Cancellation | Reject new claims, stop active containers, reconcile run to CANCELLED only after active work is resolved or fenced. |
| FR-12 | Status and result | Run/job/attempt status, timing, exit code, failure category, test summary and artifact references. |
| FR-13 | MCP | Submit, status, result and cancel tools invoke same authorization and validation as HTTP API. |
| FR-14 | GitHub | Verify webhook HMAC on raw body; deduplicate delivery; pin revision; optionally publish check status with scoped credentials. |
| FR-15 | Operational limits | Per-tenant active run and job quotas, worker slots, max attempts, log/artifact limits and admission backpressure. |
| FR-16 | Metrics | Export scheduling latency, queue depth, execution duration, worker count, retries, terminal outcomes and cache metrics. |
| FR-17 | Test reports | Optional JUnit XML parsing with safe parser and size limits; report failed test names and bounded error details. |
| FR-18 | Cloudflare adapter | Implement equivalent backend contracts and validate semantics with integration tests; document differences rather than claiming parity. |

## 5. Workflow language

Example `.agentci/workflow.yml` (illustrative schema to implement):

```yaml
version: 1
name: verification
jobs:
  build:
    image: node:22
    commands:
      - npm ci
      - npm run build
    timeoutSeconds: 300
    resources: { cpu: 2, memoryMiB: 2048 }
    artifacts:
      - name: dist
        path: dist/
  unit:
    needs: [build]
    image: node:22
    commands:
      - npm ci
      - npm run test:unit
    timeoutSeconds: 300
    reports:
      junit: reports/unit.xml
  integration:
    needs: [build]
    image: node:22
    inputs:
      - job: build
        artifact: dist
        destination: dist/
    commands:
      - npm ci
      - npm run test:integration
    timeoutSeconds: 600
```

Tags are resolved to approved immutable image digests before execution; store the digest with the run. Each job has a fresh workspace: dependencies establish ordering, not filesystem sharing. Explicit artifact inputs transfer outputs. No arbitrary expression evaluation or dynamic job graph in MVP. Commands are executed inside the sandbox, not interpolated into host shell commands. Define shell semantics explicitly (e.g. a generated script with fail-fast behavior).

## 6. State model and correctness

**Run:** QUEUED → RUNNING → SUCCEEDED / FAILED / CANCELLED / ERROR. A run may move from QUEUED directly to a terminal state if cancelled before execution. Track cancellation intent separately until reconciliation finishes.

**Job:** BLOCKED → READY → LEASED → RUNNING → SUCCEEDED / FAILED / ERROR / CANCELLED; BLOCKED may become SKIPPED. Infrastructure failure may return an eligible job to READY after backoff, creating a new attempt on the next claim.

**Attempt:** unique ID, monotonically increasing attempt number, lease token, worker ID, lease expiry, start/end timestamps, output manifest and failure classification.

Required invariants:

- A job has at most one current valid lease; all completion and renewal updates compare its token/attempt ID.
- A stale worker cannot overwrite terminal state, publish a canonical artifact manifest or authorize downstream execution. Stage outputs under attempt-specific keys and promote only through an accepted state transition.
- External execution is at-least-once under failures, not exactly-once. Jobs must be safe to repeat; deploys and irreversible side effects are outside MVP scope.
- Job readiness and terminal run reconciliation are idempotent and recoverable after scheduler restarts.
- Dependency cycles and missing references are rejected before execution.
- Test failures are not retried automatically by default; infrastructure errors may be retried with exponential backoff and jitter.
- Cancellation wins against later completion if its state transition commits first; terminal states are immutable.
- Use database time for lease comparisons. Suggested defaults: 10 s heartbeat, 45 s lease, 3 attempts total, configurable.

### 6.1 Scheduling algorithm

Within a transaction select READY jobs whose `available_at` has elapsed, ordered by priority then age, respecting worker capabilities and tenant quotas. Use `SELECT ... FOR UPDATE SKIP LOCKED` or equivalent guarded atomic claim, create attempt, update job lease, commit. Ensure quota admission is also atomic (e.g. lock tenant quota row in a consistent order); test multiple schedulers. Worker polls with jitter and bounded backoff. A periodic reconciler expires leases, releases dependent jobs and finalizes runs. Prefer simple FIFO with bounded priorities initially; document starvation and later fair scheduling options.

### 6.2 Data model

| Table | Key fields |
|---|---|
| tenants | id, limits, policy |
| repositories | id, tenant_id, URL, allowed workflow paths |
| runs | id, tenant_id, repo_id, SHA, workflow_digest, status, cancel_requested_at, created_at, completed_at |
| jobs | id, run_id, name, spec, state, priority, available_at, current_attempt_id |
| job_dependencies | job_id, dependency_job_id |
| attempts | id, job_id, number, worker_id, lease_token_hash, lease_expires_at, status, timings, exit_code, failure_kind |
| workers | id, capabilities, slots, last_heartbeat, drain_state |
| artifacts | id, attempt_id, name, object_key, digest, bytes |
| cache_entries | namespace, key, object_key, digest, created_at, expires_at |
| events | id, run_id, job_id, event_type, payload, timestamp |
| idempotency_keys | tenant_id, key, request_hash, run_id |
| webhook_deliveries | provider, delivery_id, received_at |

Add foreign keys, unique constraints (job name per run, attempt number per job, idempotency key per tenant), indexes for ready jobs/expired leases/run lookup, and transactional event recording. Never store raw secrets in event payloads.

## 7. API and agent integration

### 7.1 HTTP API

| Method | Path | Purpose |
|---|---|---|
| POST | /v1/runs | Submit run; 202 with ID |
| GET | /v1/runs/{id} | Run summary and state |
| GET | /v1/runs/{id}/jobs | Job and attempt list |
| GET | /v1/runs/{id}/result | Structured verification result |
| POST | /v1/runs/{id}/cancel | Idempotent cancellation |
| GET | /v1/jobs/{id}/logs | Paginated logs |
| GET | /v1/artifacts/{id} | Authorized artifact retrieval |
| POST | /v1/workers/register | Register worker |
| POST | /v1/workers/claim | Claim eligible job |
| POST | /v1/attempts/{id}/heartbeat | Renew lease |
| POST | /v1/attempts/{id}/complete | Fenced completion |
| POST | /v1/webhooks/github | Signed webhook ingress |
| GET | /healthz, /readyz | Health and readiness |

Use separate worker and user credentials, typed errors, request IDs, pagination, request size limits and OpenAPI documentation. Return 409 for conflicting idempotency keys or stale attempt updates; 429 for exhausted admission quotas. Do not expose other tenants' existence or secrets.

### 7.2 MCP tools

- `submit_verification(repository, commit_sha, workflow_path, idempotency_key)` → run ID.
- `get_verification_status(run_id)` → state, progress, timestamps.
- `get_verification_result(run_id)` → summary, required checks, failures, test report and bounded log excerpts.
- `cancel_verification(run_id)` → cancellation status (authorized run owner/operator only).

No arbitrary shell execution MCP tool. Tool output and repository logs are untrusted data; do not treat them as agent instructions. Agents should use asynchronous polling with bounded backoff and retain the commit SHA. A run result only applies to its exact revision, workflow and execution context.

Example result:

```json
{
  "run_id": "run_123",
  "commit_sha": "<immutable commit SHA>",
  "status": "FAILED",
  "jobs": [{"name":"unit","status":"FAILED","failure_kind":"TEST_FAILURE","exit_code":1,"failed_tests":["scheduler rejects cycles"]}],
  "required_checks_passed": false,
  "retryable": false
}
```

## 8. Execution security and threat model

Treat repository contents, commands, logs, artifacts and MCP output as potentially hostile. MVP is **trusted single-tenant execution only**. Docker alone is not a robust hostile multi-tenant isolation boundary; do not accept public untrusted PRs or arbitrary internet submissions.

| Threat | Required mitigation |
|---|---|
| Host compromise | Dedicated disposable worker host/VM, non-root job user, no privileged mode, no host Docker socket or host-sensitive mounts in jobs, drop capabilities, seccomp/AppArmor where supported. |
| Resource exhaustion | CPU, memory, PID, disk, wall-time and concurrency limits; kill entire job process tree; enforce retention and upload quotas. |
| Credential theft | Scoped short-lived repository/object credentials; no control-plane credentials inside jobs; redact logs; avoid secrets in PR jobs. |
| Network abuse | Default restricted egress; allow only necessary trusted dependency endpoints where feasible; block metadata and private control-plane endpoints. |
| Path traversal / artifact escape | Canonical path checks, reject unsafe symlinks and archive traversal, bounded extraction; never extract untrusted archives onto control-plane host. |
| Cache poisoning | Scope by repository/trust domain, immutable keys, checksums, authorized publishers; do not reuse untrusted outputs in trusted jobs. |
| Malicious workflow edits | Trusted policy independent of repository workflow; approved images, resource caps and repository allowlist. |
| Webhook spoofing / replay | Signature verification, delivery deduplication, bounded payload and event allowlist. |
| Stale workers | Lease fencing, attempt-specific outputs, cleanup and reconciliation. |
| Agent prompt injection | Treat logs as data; no auto-execution of suggested commands; keep authorization outside model decisions. |

Production-grade multi-tenancy would require separate threat modeling, stronger isolation (e.g. dedicated VMs or vetted microVM sandboxing), security review and abuse controls. Do not publish a public execution endpoint for this portfolio MVP.

## 9. Caching, artifacts and performance

Cache key = hash of canonical input manifest including cache schema version, repository/trust namespace, image digest, platform, relevant lockfiles/source inputs, command and non-secret environment inputs. Build outputs must include all relevant inputs; start with dependency-download caching before attempting general remote build caching. Never cache secrets, mutable shared workspaces or incomplete outputs. Disable caching when inputs cannot be reliably enumerated. Cache misses and storage outages must fall back to normal verification or explicit infrastructure errors, not false success.

Artifacts are immutable, content-verified objects with metadata in PostgreSQL. Upload to attempt-specific keys; publish references only after accepted completion. Use a garbage collector for abandoned uploads, expiry policies and quotas. Suggested defaults: logs 7 days, artifacts 14 days, cache 30 days, configurable.

## 10. Non-functional requirements and benchmarks

Targets are proposed portfolio acceptance goals, not measured results or production SLAs. Record host CPU/RAM, worker slots, software versions, workload, commit and configuration for every result.

| Metric | Initial target / test |
|---|---|
| Correctness | All DAG, lease, cancellation, cache invalidation and authorization invariant tests pass. |
| Scheduling latency | P95 under 2 s for READY-to-claim with available worker slots, controlled local workload and polling configuration. |
| Concurrency | Execute 100 synthetic jobs with 4 worker slots; no lost terminal results or duplicate accepted completions. |
| Recovery | Worker kill recovered within lease expiry + reconciliation interval + available capacity, bounded by retry policy. |
| Parallel speedup | Four independent equal-duration jobs demonstrate at least 2x wall-time improvement with four slots versus one on a non-saturated host. |
| Cache | Warm-cache verification produces identical expected results and measurable improvement on a repeatable dependency workload; report actual gain. |
| API | Record p50/p95/p99 submit and status latency at 1, 10 and 50 concurrent clients; report errors and saturation. |
| Reliability | Restart API/scheduler/database (persistent volume) and verify recovery without losing committed runs. |
| Security | All negative tests in threat model pass within stated trusted-MVP boundary. |
| Cost | Measure compute time, storage bytes and optional cloud cost per successful workflow; disclose assumptions. |

Benchmark scenarios: sequential vs parallel; cold vs warm cache; burst submission; steady-state throughput; worker crash during execution; stale completion race; scheduler restart; artifact store unavailable; cancellation under load. Use fixed seeds where applicable, repeat runs (e.g. 10+ for timing scenarios), report median and tail percentiles with sample counts, distinguish queue time from execution time, and publish raw CSV/JSON plus reproducible scripts. Never fabricate performance numbers.

## 11. Cloudflare deployment track

This is a proposed adapter, not a verified deployment. Confirm current product availability, limits, pricing, SDK contracts and execution constraints using official Cloudflare documentation before implementation.

| Local responsibility | Candidate Cloudflare primitive |
|---|---|
| HTTP API | Workers |
| Durable coordination | Durable Objects (e.g. per-run coordinator) |
| Long-running orchestration | Workflows, where appropriate |
| Asynchronous dispatch | Queues |
| Job execution | Containers / supported Sandbox runtime |
| Logs, artifacts and caches | R2 |
| Telemetry | Workers observability plus exported metrics |

Define backend interfaces for execution, artifact storage and state coordination; keep domain rules independent of vendor SDKs. Start with one representative workflow, then test duplicate delivery, retry, cancellation, execution limits and cache behavior. Avoid assuming PostgreSQL transactional semantics map directly onto Durable Objects/Queues; redesign atomic boundaries and document the alternative state model. Apply account-level cost limits where supported, quotas and explicit teardown instructions. Do not require paid infrastructure for local tests.

Official documentation entry points to consult: https://developers.cloudflare.com/workers/ , https://developers.cloudflare.com/durable-objects/ , https://developers.cloudflare.com/workflows/ , https://developers.cloudflare.com/queues/ , https://developers.cloudflare.com/containers/ , https://developers.cloudflare.com/r2/ .

## 12. Repository structure

```text
agentci/
  apps/
    api/                 # HTTP endpoints, authentication
    scheduler/           # DAG reconciliation and lease recovery
    worker/              # Worker protocol and local execution
    cli/                 # Developer interface
    mcp/                 # MCP tools
  packages/
    contracts/           # Schemas, API and event types
    core/                # State machine, DAG, domain rules
    persistence/         # PostgreSQL repositories and migrations
    execution/           # Execution interface, Docker adapter
    storage/             # Artifact/cache interfaces and adapters
    telemetry/           # Metrics and tracing
  adapters/cloudflare/   # Optional deployment backend
  examples/              # Sample workflows and repositories
  tests/integration/     # Real database and worker tests
  tests/e2e/             # CLI and MCP scenarios
  benchmarks/           # Load, recovery and cache harnesses
  infra/                 # Compose, monitoring and provisioning
  docs/                  # Architecture, ADRs, threat model, results
  README.md
  LICENSE
  SECURITY.md
  CONTRIBUTING.md
```

## 13. Implementation backlog and release gates

### Phase 0 — Foundations

- [ ] Initialize strict TypeScript monorepo, formatting, lint, test scripts and GitHub Actions for AgentCI itself.
- [ ] Write ADRs for PostgreSQL scheduling, lease semantics, isolation boundary and cache design.
- [ ] Create Docker Compose with PostgreSQL and object storage; document one-command startup and teardown.
- [ ] Implement shared schemas and domain state-machine tests.

**Exit gate:** clean checkout builds, lints and tests; architecture decisions documented.

### Phase 1 — Local CI engine

- [ ] Implement workflow validation, DAG cycle detection and dependency resolution.
- [ ] Add database migrations, run submission, status API and CLI.
- [ ] Implement scheduler, single Docker worker, revision checkout and resource/time limits.
- [ ] Persist logs, exit codes and final run result.
- [ ] Demonstrate successful and failing sample workflows.

**Exit gate:** CLI submission to terminal result, failed checks cannot pass, unsafe workflows rejected.

### Phase 2 — Distributed reliability

- [ ] Add multiple worker registration, capability matching and atomic claims.
- [ ] Implement leases, heartbeat, fencing, retries, reconciliation and graceful drain.
- [ ] Add parallel DAG execution, cancellation, quotas and admission backpressure.
- [ ] Test crashes, concurrent claims, duplicate requests and stale results.

**Exit gate:** 100-job concurrency test and recovery scenarios pass; no duplicate accepted completion.

### Phase 3 — Artifacts, cache and observability

- [ ] Add immutable artifacts and explicit dependency input transfer.
- [ ] Implement dependency cache, exact-key validation and namespace isolation.
- [ ] Add retention, garbage collection, metrics and tracing.
- [ ] Run baseline, parallel, cached and failure benchmarks; publish results.

**Exit gate:** invalidation and integrity tests pass; reproducible measured benchmark report exists.

### Phase 4 — AI integration and developer experience

- [ ] Implement MCP tools and structured test results.
- [ ] Demonstrate coding agent submits verification, reads failures and submits a corrected revision.
- [ ] Add signed GitHub webhooks and optional check status integration.
- [ ] Document authorization boundaries and agent prompt-injection considerations.

**Exit gate:** end-to-end agent demo with failing and passing commits, no model-controlled bypass.

### Phase 5 — Cloudflare adapter and portfolio release

- [ ] Verify current Cloudflare service contracts and cost limits.
- [ ] Implement a representative Cloudflare-backed workflow and test recovery semantics.
- [ ] Publish architecture diagrams, ADRs, limitations, security model and benchmark data.
- [ ] Record a short demo and finalize README, license and contribution guide.

**Exit gate:** reproducible local release; cloud demo and its limitations documented if implemented. Cloud availability or budget may defer this phase without blocking the local release.

## 14. Test matrix

| Test level | Required scenarios |
|---|---|
| Unit | Cycle detection, dependency transitions, retry classification, normalized cache keys, cancellation decisions, schema validation |
| Integration | Atomic competing claims, lease expiry, stale heartbeat/completion, quota races, idempotent submissions, artifact integrity |
| End-to-end | Successful/failed DAG, parallel jobs, explicit artifact handoff, CLI and MCP, signed webhook replay, cancel active run |
| Fault injection | Kill worker, restart scheduler, disconnect object store, delay heartbeat, duplicate completion, crash after upload before commit |
| Security | Unauthorized run access, unapproved repo/image, path traversal, secrets in logs, timeout, memory/PID limits, invalid webhook signatures |
| Performance | Controlled burst and steady load, one vs four slots, cold vs warm cache, tail latency, recovery time |

## 15. Definition of done

A feature is done when its acceptance criteria are met, unit/integration tests pass, error paths and security implications are documented, observability is adequate, and another developer can reproduce it from a clean checkout. No placeholder implementation should be presented as complete. CI must run lint, type checking and tests for every change. Record architectural trade-offs and limitations in ADRs rather than hiding them.

## 16. Portfolio deliverables

- Public repository containing original code only; no employer source, prompts, credentials, data or proprietary workflows.
- README with problem statement, quick start, architecture, demo, benchmark results and known limitations.
- ADRs describing scheduling, lease fencing, execution isolation, cache invalidation and local/cloud trade-offs.
- A runnable example with a DAG of build, unit and integration checks.
- Reproducible benchmark scripts, raw results and charts.
- Short demo showing parallel execution, worker failure recovery and MCP-driven verification.
- CV description **after implementation**: “Built a distributed CI engine in TypeScript with job scheduling, isolated execution, parallel testing, build caching and artifact management. Integrated MCP for AI-driven verification and benchmarked execution latency, scalability and failure recovery.” Remove any capabilities not actually delivered; add real measured results when available.

## 17. Design decisions, risks and open questions

| Decision / risk | Proposed handling |
|---|---|
| Scope creep | Prioritize a correct distributed scheduler and agent verification demo before UI or advanced caching. |
| Queue consistency | PostgreSQL authoritative scheduling for MVP; Redis optional, not mandatory. |
| Untrusted code | Trusted single-tenant MVP; production multi-tenant isolation explicitly deferred. |
| Cloud cost and changing APIs | Local-first, optional cloud adapter, verify service limits and costs before deploying. |
| Cache correctness | Conservative dependency cache first; full remote build cache only with complete input model. |
| AI-assisted implementation | Use agents to implement, but require deterministic tests, independent review and explainable ADRs. |
| Project branding | AgentCI is a working name; verify name/license conflicts before public release. |
| Open choices | Exact license, hosting budget, supported languages beyond Node examples, GitHub App versus limited token, cloud backend availability. |

These are proposed defaults chosen to make the project implementable and demonstrate the Cloudflare Systems Engineer – CI competencies. They are not employer requirements or claims about Cloudflare's internal architecture.
