# Contributing to AgentCI

Use Node.js 24 LTS, the pinned pnpm version and Linux Docker. See [the README](README.md) for the local stack and test commands. Keep changes small enough to exercise one consistency boundary at a time.

Include a reproduction and the observed result for changes to claims, leases, scheduling, persistence or the sandbox. Use disposable PostgreSQL, S3 and Linux Docker in integration or end-to-end coverage. Add a migration for changes to live schema, and record decisions that change the trust or atomicity model in an ADR. Keep repository content, credentials and benchmark captures free of private data.

Contributions are covered by [Apache-2.0](LICENSE).
