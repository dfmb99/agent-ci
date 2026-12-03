# Architecture

```mermaid
flowchart LR
  CLI[CLI and MCP] --> API[Fastify API]
  Webhook[Signed GitHub push] --> API
  API --> PG[(PostgreSQL)]
  Scheduler --> PG
  API --> S3[(Private S3-compatible store)]
  Scheduler --> S3
  WorkerA[Worker A] --> API
  WorkerB[Worker B] --> API
  WorkerA --> SandboxA[Linux job container]
  WorkerB --> SandboxB[Linux job container]
  API --> Prometheus[Prometheus scrape]
```

Submission resolves a full object ID in an operator-managed Git mirror. The API reads the workflow from that commit, validates it and pins policy-approved images before writing the run, jobs, dependencies, submission fingerprint and event in one transaction. Workers read the same pinned revision from their configured mirrors. The API retains the workflow digest and each job's image digest even when mirror policy changes.

## Coordination

Every transition that touches quotas, an active lease, a job state or a run's cancellation intent locks the tenant row first. Claims additionally lock their candidate job row. PostgreSQL time controls lease expiry and backoff eligibility. A monotonic timer on the worker uses the earlier client request start as its conservative local lease deadline. The PostgreSQL partial unique index prevents two active attempt rows for one job. Attempt numbers increase even when an infrastructure failure requeues the job.

```mermaid
stateDiagram-v2
  [*] --> BLOCKED
  [*] --> READY
  BLOCKED --> READY: dependencies passed
  BLOCKED --> SKIPPED: dependency failed
  READY --> LEASED: atomic claim
  LEASED --> RUNNING: first heartbeat
  LEASED --> READY: infrastructure retry
  RUNNING --> READY: infrastructure retry
  RUNNING --> SUCCEEDED
  RUNNING --> FAILED
  RUNNING --> ERROR
  RUNNING --> CANCELLED
  READY --> CANCELLED
  BLOCKED --> CANCELLED
```

Cancellation first records durable intent and removes unclaimed work from eligibility. The worker aborts on a cancellation heartbeat and removes its container before acknowledging. Reconciliation can finalize after expiry fences an unreachable worker. A completion that wins the transaction before cancellation remains final. Dependent jobs unblock only after a successful accepted attempt. Infra failures retry with jitter, while test failures settle immediately. DAG evaluation and run finalization happen with the originating state change, so periodic reconciliation only needs to settle expired leases.

## Outputs and operations

Docker receives a Git tar snapshot through stdin. The shell reads an ordered fail-fast script from inside the container. POSIX shell exceptions to `-e` apply inside conditionals and pipelines. Use explicit error checks when a pipeline's earlier command is required. Each attempt starts with a new workspace. Artifact and cache transfers use safe tar payloads with verified content. Inputs explicitly name an upstream artifact and an unused destination.

Objects stage under random attempt-specific keys. A later fenced PostgreSQL transaction decides which manifests are visible and which jobs may progress. API crashes can leave objects without references. The scheduled scan applies a 24-hour grace period and checks live references before deleting objects. Failed optional cache uploads keep ordinary verification valid. Required artifact-store failures surface as infrastructure errors. Bounded logs stay in PostgreSQL for simpler paginated diagnostics. Retention clears log bodies after their configured period.

Workers poll with bounded jitter. All user jobs have equal priority, so eligibility is ordered by ready time and ID. Per-tenant limits and worker slots are atomic. Workers advertise per-job CPU and memory capability, not a reservation of the host's aggregate CPU. Use suitable worker VM capacities and slots. Per-run and worker rows can accumulate until operator maintenance. The MVP retention job focuses on output bytes.

The API exposes Prometheus timing and state metrics. Optional OpenTelemetry console spans contain operation names and status. They provide process-local traces. There is no cross-process trace-context propagation in the local release.

See the [threat model](../SECURITY.md), [HTTP contract](openapi.yml), [plan](../PLANS.md) and [verification trace](../PROGRESS.md).
