# Local observability

The API exposes `/metrics` on its loopback listener. Run a local Prometheus process with `prometheus --config.file=infra/monitoring/prometheus.yml --web.listen-address=127.0.0.1:9090`. Set the scrape target in the YAML if you use a different API port. The sample Grafana datasource under `infra/monitoring/grafana/provisioning` can be loaded by a local Grafana server through its provisioning configuration.

Examples for Prometheus or Grafana Explore:

- `agentci_claim_p95_seconds` and `agentci_execution_p95_seconds` track recent observed latency.
- `agentci_workers_live` displays workers with a recent heartbeat.
- `agentci_state{dimension="job",state="READY"}` displays ready backlog when present.
- `agentci_state{dimension="throughput",state="last_minute"}` shows recently completed runs.
- `agentci_state{dimension="retry"}` and `agentci_state{dimension="cache"}` expose retry counts and cache outcomes.

Set `AGENTCI_TRACE=console` for named OpenTelemetry spans from the API, scheduler or worker. PostgreSQL events retain state-transition evidence even when console spans are disabled.
