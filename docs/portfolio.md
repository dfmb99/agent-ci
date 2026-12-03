# Portfolio description

Built a distributed TypeScript CI engine with PostgreSQL-backed DAG scheduling, lease-fenced Linux Docker workers, immutable artifacts, dependency caching and structured MCP verification. Verified worker-crash recovery, concurrent claims and duplicate delivery with real local services. Reduced median wall time from 10.64 s to 3.41 s in a controlled four-job comparison from one slot to four and measured 88 ms p95 READY-to-claim with available worker capacity. Built and tested a representative Cloudflare adapter in the local Workers runtime.

The measurements apply to the documented local fixtures and host. See the [method](../benchmarks/README.md), [results](results/2026-12-03/summary.md) and [demo](demo.md).
