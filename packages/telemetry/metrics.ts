import { Registry, Histogram } from "@prometheus-io/client";
import type { FastifyInstance } from "fastify";
import type { Engine } from "../persistence/engine.js";
import { tracer } from "./tracing.js";

export function metrics(app: FastifyInstance, engine: Engine) {
  const registry = new Registry();
  const http = new Histogram({
    registers: [registry],
    name: "agentci_http_seconds",
    help: "HTTP request time by route and status",
    labelNames: ["method", "route", "status"],
  });
  app.addHook("onResponse", async (request, reply) => {
    const route = request.routeOptions.url;
    if (route && route !== "/metrics")
      http.observe(
        { method: request.method, route, status: String(reply.statusCode) },
        reply.elapsedTime / 1000,
      );
  });
  const spans = new WeakMap<object, ReturnType<typeof tracer.startSpan>>();
  app.addHook("onRequest", async (request) => {
    spans.set(
      request,
      tracer.startSpan(
        request.method + " " + (request.routeOptions.url ?? "unknown"),
      ),
    );
  });
  app.addHook("onResponse", async (request, reply) => {
    const span = spans.get(request);
    span?.setAttribute("http.response.status_code", reply.statusCode);
    span?.end();
  });

  app.get("/metrics", async (_request, reply) => {
    const [durable, workers] = await Promise.all([
      engine.db.query<{
        state: string;
        n: number;
        dimension: string;
      }>(`SELECT 'job' AS dimension,state,count(*)::float8 AS n FROM jobs GROUP BY state
      UNION ALL SELECT 'run',state,count(*)::float8 FROM runs GROUP BY state
      UNION ALL SELECT 'cache',cache_result,count(*)::float8 FROM attempts WHERE cache_result IS NOT NULL GROUP BY cache_result
      UNION ALL SELECT 'retry','all',count(*)::float8 FROM events WHERE event_type='JOB_RETRY_SCHEDULED'
      UNION ALL SELECT 'artifact','bytes',coalesce(sum(bytes),0)::float8 FROM artifacts WHERE expires_at>clock_timestamp()
      UNION ALL SELECT 'throughput','last_minute',count(*)::float8 FROM runs WHERE completed_at > clock_timestamp()-interval '1 minute'`),
      engine.liveWorkers(),
    ]);
    const {
      rows: [times],
    } = await engine.db.query<{
      queued: number | null;
      execution: number | null;
      attempts: number;
    }>(`SELECT percentile_cont(0.95) WITHIN GROUP (ORDER BY EXTRACT(epoch FROM claimed_at-ready_at)) AS queued,
      percentile_cont(0.95) WITHIN GROUP (ORDER BY EXTRACT(epoch FROM completed_at-started_at)) AS execution,
      count(*)::int AS attempts FROM attempts WHERE claimed_at > clock_timestamp()-interval '1 day'`);
    const labels = durable.rows.map(
      ({ dimension, state, n }) =>
        'agentci_state{dimension="' +
        dimension +
        '",state="' +
        state +
        '"} ' +
        n,
    );
    return reply
      .type(registry.contentType)
      .send(
        (await registry.metrics()) +
          "# TYPE agentci_state gauge\n" +
          labels.join("\n") +
          "\n" +
          "agentci_workers_live " +
          workers +
          "\n" +
          "agentci_claim_p95_seconds " +
          (times.queued ?? "NaN") +
          "\n" +
          "agentci_execution_p95_seconds " +
          (times.execution ?? "NaN") +
          "\n" +
          "agentci_attempts_last_day " +
          times.attempts +
          "\n",
      );
  });
}
