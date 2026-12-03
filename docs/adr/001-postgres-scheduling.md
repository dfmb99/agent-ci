# 001 PostgreSQL scheduling

Use PostgreSQL as the authoritative queue and state store. Claim, attempt creation and events share a transaction. Tenant-scoped transitions take the same row lock before touching jobs. This also serializes admission, worker slots and cancellation across service instances. Keep the claim query ordered by priority, ready time and ID. MVP submissions have equal priority. High sustained priority could starve lower priorities if enabled later. The single lock limits admission and scheduling throughput and will be benchmarked.
