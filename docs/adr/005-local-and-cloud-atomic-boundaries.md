# 005 Local and Cloudflare atomic boundaries

Keep PostgreSQL and the Docker worker as the general-purpose release. Local transitions lock one tenant row and mutate jobs, attempts, quotas and events together. The optional Cloudflare track uses one SQLite Durable Object per fixture run. It claims and settles jobs atomically within that run. It uses Queues as a notification path and a durable alarm to reschedule work after failed notifications.

The Cloudflare fixture uses fixed commands baked into a Container and caps its configured instance count. It records attempt-specific R2 outputs and publishes a manifest only after the Durable Object accepts the attempt. A separate account-wide quota, single-tenant private Git ingestion, general-purpose isolated workspaces and PostgreSQL API parity would require further design and hosted validation.
