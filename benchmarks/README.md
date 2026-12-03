# Reproduce local benchmarks

Prepare a disposable stack with `pnpm local:up` and stop any other AgentCI workers. Run `pnpm benchmark --samples 10 --output benchmark-results/local`. Add `--compose agentci-local` to allow the harness to restart PostgreSQL and stop and start the object store in that dedicated Compose project. The run can take several minutes. Use `--scenarios one-slot,four-slots,cache,api,recovery` to select workloads.

Each trial uses Git snapshots, approved digest-pinned images and real Docker workers. The speedup comparison runs four independent jobs with equal per-job limits. It changes available slots from one to four. The steady case measures queue time with capacity available. The 100-job burst stresses end-to-end terminal-result cardinality at saturation.

The cold/warm pair uses deterministic synthetic offline dependency preparation and verifies the prepared bytes on every run. Each pair uses a distinct seed and lockfile, so the first run must miss and the second must hit. This measures a controlled cache workload. Network-bound package registries are outside the comparison.

API bursts use 1, 10 and 50 concurrent clients for each repeat. Requests include normal authorization, workflow retrieval from Git, validation and durable submission. Status results come from the corresponding submitted runs. The harness cleans them up between bursts. Errors have explicit counts in JSON and remain in latency samples. Fault cases use a single sample for each invocation.

Wall time uses the client monotonic clock. Claim, queue and execution timing use PostgreSQL timestamps. Report medians and interpolated percentiles with sample counts. Host CPU, RAM, Engine and Node versions, fixture SHAs, image digest and the source manifest hash are captured in JSON. Only the local workloads are measured. No dollar cost is assigned to local CPU or storage, and no cloud resources are needed.

Generate the timing plots with Python and Matplotlib 3.11.2. Run `python benchmarks/plot.py benchmark-results/local/results.json benchmark-results/local/timings.svg`.
