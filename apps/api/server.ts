import { timingSafeEqual } from "node:crypto";
import Fastify from "fastify";
import type { FastifyRequest } from "fastify";
import { z, ZodError } from "zod";
import { submission } from "../../packages/contracts/workflow.js";
import {
  attemptIdentity,
  id,
  registration,
  workerIdentity,
} from "../../packages/contracts/worker.js";
import type { Submission } from "../../packages/contracts/workflow.js";
import {
  InputError,
  parseWorkflow,
  sha256,
} from "../../packages/core/workflow.js";
import { git, workflowAt } from "../../packages/execution/git.js";
import { HttpError, missing } from "../../packages/persistence/engine.js";
import type { Engine, Delivery } from "../../packages/persistence/engine.js";
import type { ObjectStore } from "../../packages/storage/s3.js";
import { outputRoutes } from "./outputs.js";
import { metrics } from "../../packages/telemetry/metrics.js";
import { githubRoutes } from "./github.js";

const byId = z.strictObject({ id });
const logQuery = z.strictObject({
  attempt: z.coerce.number().int().min(1).max(5).optional(),
  offset: z.coerce.number().int().min(0).max(1024).default(0),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

export function authorize(request: FastifyRequest, token: string) {
  const actual = sha256(request.headers.authorization ?? "");
  const expected = sha256("Bearer " + token);
  if (!timingSafeEqual(Buffer.from(actual), Buffer.from(expected)))
    throw new HttpError(401, "UNAUTHORIZED", "Authentication required");
}

export function createServer(
  engine: Engine,
  tokens: { user: string; worker: string },
  store: ObjectStore,
  githubSecret?: string,
) {
  const app = Fastify({
    bodyLimit: 512 * 1024,
    requestTimeout: 15_000,
    logger: false,
  });
  metrics(app, engine);
  const user = async (request: FastifyRequest) =>
    authorize(request, tokens.user);
  const worker = async (request: FastifyRequest) =>
    authorize(request, tokens.worker);
  app.addHook("onRequest", (request, reply, done) => {
    reply.header("x-request-id", request.id);
    done();
  });
  app.setErrorHandler((error, request, reply) => {
    if (error instanceof HttpError)
      return reply.code(error.status).send({
        code: error.code,
        message: error.message,
        request_id: request.id,
      });
    if (error instanceof InputError || error instanceof ZodError) {
      const message =
        error instanceof ZodError
          ? error.issues
              .map((issue) => issue.path.join(".") + " " + issue.message)
              .join("; ")
          : error.message;
      return reply
        .code(400)
        .send({ code: "INVALID_REQUEST", message, request_id: request.id });
    }
    const status = (error as { statusCode?: number }).statusCode;
    if (status && status >= 400 && status < 500)
      return reply
        .code(status)
        .send({ code: "INVALID_HTTP_REQUEST", request_id: request.id });
    console.error(
      "AgentCI server error",
      request.id,
      error instanceof Error ? error.name : "unknown",
    );
    return reply
      .code(503)
      .send({ code: "SERVICE_UNAVAILABLE", request_id: request.id });
  });
  app.setNotFoundHandler((request, reply) =>
    reply.code(404).send({ code: "NOT_FOUND", request_id: request.id }),
  );

  async function submit(input: Submission, delivery?: Delivery) {
    const repo = Object.hasOwn(engine.policy.repositories, input.repository)
      ? engine.policy.repositories[input.repository]
      : undefined;
    if (!repo?.workflows.includes(input.workflow_path)) throw missing();
    const previous = await engine.existing(input, delivery);
    if (previous) return previous;
    const yaml = await workflowAt(
      repo.path,
      input.commit_sha,
      input.workflow_path,
    );
    // Verify the exact Git object ID before authorizing workload execution.
    const resolved = (
      await git(repo.path, [
        "rev-parse",
        "--verify",
        input.commit_sha + "^{commit}",
      ])
    )
      .toString()
      .trim();
    if (resolved !== input.commit_sha)
      throw new InputError("Expected full commit ID");
    const parsed = parseWorkflow(yaml, engine.policy.images);
    return engine.submit(input, parsed, delivery);
  }

  app.get("/healthz", async () => ({ status: "ok" }));
  app.get("/readyz", async () => {
    await engine.db.query("SELECT 1 FROM tenants LIMIT 1");
    await store.ready();
    return { status: "ready" };
  });
  app.post("/v1/runs", { onRequest: user }, async (request, reply) => {
    const runId = await submit(submission.parse(request.body));
    return reply.code(202).send({ run_id: runId });
  });
  app.get("/v1/runs/:id", { onRequest: user }, async (request) =>
    engine.getRun(byId.parse(request.params).id),
  );
  app.get("/v1/runs/:id/jobs", { onRequest: user }, async (request) => ({
    jobs: await engine.listJobs(byId.parse(request.params).id),
  }));
  app.get("/v1/runs/:id/result", { onRequest: user }, async (request) => {
    return engine.result(byId.parse(request.params).id);
  });
  app.post("/v1/runs/:id/cancel", { onRequest: user }, async (request) =>
    engine.cancel(byId.parse(request.params).id),
  );
  app.get("/v1/jobs/:id/logs", { onRequest: user }, async (request) => {
    const query = logQuery.parse(request.query);
    return engine.logs(
      byId.parse(request.params).id,
      query.attempt,
      query.offset,
      query.limit,
    );
  });

  app.post("/v1/workers/register", { onRequest: worker }, async (request) =>
    engine.register(registration.parse(request.body)),
  );
  app.post("/v1/workers/drain", { onRequest: worker }, async (request) => {
    await engine.drain(workerIdentity.parse(request.body));
    return { draining: true };
  });
  app.post("/v1/workers/claim", { onRequest: worker }, async (request) => ({
    claim: await engine.claim(workerIdentity.parse(request.body)),
  }));
  app.post(
    "/v1/attempts/:id/heartbeat",
    { onRequest: worker },
    async (request) =>
      engine.heartbeat(
        byId.parse(request.params).id,
        attemptIdentity.parse(request.body),
      ),
  );
  outputRoutes(app, engine, store, { user, worker }, tokens);
  githubRoutes(app, engine, githubSecret, submit);
  return app;
}
