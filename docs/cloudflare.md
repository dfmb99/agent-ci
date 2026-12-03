# Cloudflare representative adapter

The optional adapter runs a fixed build → unit/integration fixture through Workers, a SQLite Durable Object per run, Queues, R2 and a Docker-backed Container. The queue is a notification path. The Durable Object atomically claims and settles each numbered attempt. An alarm recovers missed notifications and expired attempts. A successful build stages immutable bytes in R2, then releases downstream checks through its fenced manifest. A fixed cache entry accelerates preparation and every job still invokes the runner.

Run the suite from the repository root on Linux or macOS with Docker and system CA certificates.

```sh
pnpm --filter @agentci/cloudflare typecheck
pnpm --filter @agentci/cloudflare test
```

With a Linux Docker Engine on Docker Desktop, build first and use `pnpm cloudflare:local`. This runs Wrangler inside a disposable Linux harness. It requires local host networking and access to the Docker socket. The harness mounts a filtered, read-only source snapshot and keeps the Docker socket in the harness. Workerd may grant additional capabilities to fixture Containers on Docker Desktop, so use the fixed repository fixture on a disposable VM. The general-purpose PostgreSQL path has its own execution controls.

For interactive local use, add a random `AGENTCI_TOKEN` to `adapters/cloudflare/.dev.vars`, then run `pnpm --filter @agentci/cloudflare dev`. Post `{"idempotency_key":"example","variant":"pass"}` to `http://127.0.0.1:8790/v1/runs` with that bearer token. Read `/v1/runs/<id>/result` or post to `/v1/runs/<id>/cancel`. The built-in fixture variants exercise success, required-check failure, transient execution failure, cancellation and expiry. The test removes its own local state. Stop the interactive session to release its processes.

## Hosted availability and constraints

On 3 December 2026, the official Containers pricing page listed a Workers Paid base plan at $5 USD per month with usage allowances and overage rates. Instance sizes and account limits vary. The fixture config uses the `lite` profile and at most four instances. These are configuration values. Actual account limits, costs, isolation and hosted results are unverified. [Containers pricing](https://developers.cloudflare.com/containers/platform/pricing/) · [Instance types and limits](https://developers.cloudflare.com/containers/platform/limits/)

Cloudflare Queues supplies at-least-once delivery. Keep authority in Durable Object storage and tolerate duplicate and late messages. The test exercises locally simulated bindings in workerd and actual Docker containers. The fixture API is narrower than the general-purpose API. It uses baked commands and a fixed DAG and has no Git ingestion, aggregate tenant quota, general cache key language, MCP or webhook interface. [Queues delivery guarantees](https://developers.cloudflare.com/queues/reference/delivery-guarantees/) · [Workers local development](https://developers.cloudflare.com/workers/local-development/) · [Containers local development](https://developers.cloudflare.com/containers/guides/local-dev/)

Wrangler's hosted routes and preview URLs are disabled in this configuration. A hosted evaluation requires explicit authorization and account-specific limits, a spend budget, a private ingress plan, service credentials and teardown of the Worker, Container application, Queue, R2 bucket contents and Durable Object state. No hosted resources were created for the local release.
