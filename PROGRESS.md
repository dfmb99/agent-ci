# AgentCI progress

## Phase 0

Read the complete specification and mapped business, functional and release requirements in PLANS.md. Docker Desktop started successfully and reports a Linux server. The repository already carried Apache-2.0, which is retained.

The installed TypeScript 7 compiler was incompatible with typescript-eslint. The lockfile pins TypeScript 6. The prescribed MinIO image could not be pulled from Docker Hub or Quay, so local Compose pins a real RustFS S3-compatible service by digest.

Verification on Windows with Linux Docker included build, lint, formatting and the ten TypeScript unit cases. Compose started PostgreSQL and RustFS on loopback. Vitest excludes compiled output to keep test counts accurate. The foundation review checked strict schemas, explicit package boundaries and the proposed one-tenant lock order.

## Phase 1

The CLI, Fastify API, PostgreSQL migrations, reconciler and Linux Docker worker now run a pinned Git commit to a terminal result. Post-workload logs, image digest, required-check outcome and attempt metadata are exposed. The real CLI/Docker/PostgreSQL test passed for one successful and one failing revision, including fail-fast execution, non-root execution and Docker socket absence.

The phase review found that cleanup failure must prevent worker acknowledgement, and a crash can leave a stopped Docker container. These findings are addressed and exercised in Phase 2. Broader security and performance evidence remains pending.

## Phase 2

The worker now stops on a conservative local lease deadline, withholds acknowledgement when Docker cleanup cannot be verified, and reaps containers carrying expired AgentCI deadline labels. Draining allows in-flight work to finish. Completion retransmission has a bounded deadline.

Build, lint, ten unit checks, three real PostgreSQL integration tests and two Docker end-to-end tests passed. The claim test used two engine instances, eight competing workers, four accepted leases per wave, 100 distinct jobs and simultaneous duplicate completions. A second test verified concurrent admission and idempotent replay. Another covered database-time expiry, stale heartbeat and completion, drain, retry exhaustion and both cancellation orderings. The Docker suite killed a real worker and scheduler, recovered on new processes, cancelled an active sandbox and enforced a timeout.

The review confirmed that tenant locking has a consistent order and keeps state changes and events in one transaction. Duplicate physical execution remains possible after a crash. The attempt fence is the authority for accepted results, and PID 1 and the worker janitor bound orphan lifetime subject to Docker availability.

## Phase 3

The worker transfers declared files and directories through validated tar envelopes. The API stages immutable attempt objects in RustFS and publishes manifests within the fenced acceptance transaction. Exact cache keys include repository, image, platform, commands and declared Git input bytes. A stale or abandoned stage cannot authorize downstream work. The garbage collector gives stages a 24-hour grace period and checks live manifests. Prometheus metrics and optional OpenTelemetry console spans expose local operations.

The output suite passed against Docker, PostgreSQL and RustFS with cold, warm and changed inputs, immutable artifact download, explicit DAG handoff, checksum mismatch detection and abandoned-object collection. It also checked symlink rejection, an unrelated branch after failure, enforced memory exhaustion and sandbox cgroup/network/privilege settings. An initial Windows run showed Git archive inheriting CRLF conversion. The archive command now normalizes Git defaults and the strict byte-level assertion passed.

A restart probe exposed an unhandled PostgreSQL idle-client error. The pool now treats idle disconnects as recoverable connection loss. The repeat API-load and PostgreSQL restart probe passed. The full benchmark run is recorded separately from probe runs.

## Phase 4

The MCP server exposes four structured tools through the user-authorized API. A real SDK client over stdio consumed a failing JUnit report and verified a corrected Git revision. A zero-exit check with declared JUnit failures remains failed. JUnit rejects DTDs, excessive depth and oversized payloads.

The signed GitHub push integration verifies raw bytes, matches the policy repository and branch, pins the immutable Git object and deduplicates both delivery IDs and identical signed payloads in PostgreSQL. The end-to-end suite rejected a bad signature and an unapproved branch, checked delivery conflicts and ran the signed fixture through a real worker. GitHub check-status publishing is optional and currently deferred.

The phase review checked stable result snapshots, credential separation, raw-body signature order, capped excerpts and cancellation access. MCP receives repository data through the same HTTP read paths as the CLI. This design places execution authority in the allowlist and worker protocol.

## Phase 5

The local Cloudflare adapter was verified with Wrangler 4.170.0, local workerd bindings and real Linux Docker. The test covered idempotent and duplicate dispatch, explicit R2 handoff, cache reuse, required-check failure, bounded retries, lease expiry recovery, active cancellation and persistence across a Worker restart. Native Windows Wrangler rejected Containers, so the verified path used the disposable Linux Docker harness through `pnpm cloudflare:local`. The fixture executes baked commands only. Its local runtime requested additional Docker capabilities, which are documented separately from the general-purpose worker's controls.

The full benchmark recorded ten timing trials per ordinary workload. Four slots took 3.41 s at the median versus 10.64 s for one slot, a 3.12× speedup. With capacity available, steady READY-to-claim p95 was 88.20 ms. The saturated 100-job burst accepted 100 terminal job results in 34.46 s. Cold and warm cache runs both succeeded, with a median 688.59 ms saved on the synthetic dependency fixture. The 1-, 10- and 50-client bursts recorded no HTTP errors in 610 submissions and 610 status requests. The fault run measured worker death with scheduler restart, cancellation under load, API and PostgreSQL restart and a real object-store outage. See the [benchmark summary](docs/results/2026-12-03/summary.md), [raw JSON](docs/results/2026-12-03/results.json), [CSV](docs/results/2026-12-03/samples.csv) and [timing plots](docs/results/2026-12-03/timings.svg).

Verified the frozen install, strict build, both runtime type checks, lint, formatting, 24 unit tests, three integration tests, five main end-to-end tests, and the separate Cloudflare suite. The production dependency audit reported no known advisories. The [recorded example](docs/demo-transcript.txt) shows a failing and a passing immutable revision, an explicit build artifact and roughly three seconds of child-attempt overlap on both runs.

The release review checked that documentation distinguishes observed local results from hosted behavior and captures the remaining operational boundaries. Hosted Cloudflare validation, branding clearance and external GitHub check-status publishing remain deferred. The optional Grafana configuration includes a local datasource and query examples. The suite validates the metrics endpoint, and the Grafana UI was outside the local verification run.
