import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { digest } from "../../packages/contracts/workflow.js";
import {
  attemptIdentity,
  completion,
  id,
  maxObjectBytes,
} from "../../packages/contracts/worker.js";
import { InputError } from "../../packages/core/workflow.js";
import {
  validatePayload,
  writeArchive,
} from "../../packages/execution/archive.js";
import { redact } from "../../packages/execution/logs.js";
import { HttpError } from "../../packages/persistence/engine.js";
import type { Engine } from "../../packages/persistence/engine.js";
import type { ObjectStore } from "../../packages/storage/s3.js";

const byId = z.strictObject({ id });
const maxUpload = 4 * 1024 * 1024;

export function outputRoutes(
  app: FastifyInstance,
  engine: Engine,
  store: ObjectStore,
  auth: {
    user: (request: FastifyRequest) => Promise<void>;
    worker: (request: FastifyRequest) => Promise<void>;
  },
  tokens: { user: string; worker: string },
) {
  app.get(
    "/v1/artifacts/:id",
    { onRequest: auth.user },
    async (request, reply) => {
      const artifact = await engine.artifact(byId.parse(request.params).id);
      const data = await store.read(artifact);
      return reply
        .type("application/octet-stream")
        .header("x-content-sha256", artifact.digest)
        .header(
          "content-disposition",
          'attachment; filename="' + artifact.name + '.tar"',
        )
        .header("x-content-type-options", "nosniff")
        .send(data);
    },
  );

  app.post(
    "/v1/attempts/:id/inputs/:artifact",
    { onRequest: auth.worker },
    async (request) => {
      const { id: attempt, artifact } = z
        .strictObject({ id, artifact: id })
        .parse(request.params);
      const output = await engine.artifact(artifact, {
        id: attempt,
        fence: attemptIdentity.parse(request.body),
      });
      return {
        data: (await store.read(output)).toString("base64"),
        digest: output.digest,
      };
    },
  );

  app.post(
    "/v1/attempts/:id/cache/:key",
    { onRequest: auth.worker },
    async (request) => {
      const { id: attempt, key } = z
        .strictObject({ id, key: digest })
        .parse(request.params);
      const artifact = await engine.lookupCache(
        key,
        attempt,
        attemptIdentity.parse(request.body),
      );
      if (!artifact) return { result: "MISS" };
      try {
        return {
          result: "HIT",
          data: (await store.read(artifact)).toString("base64"),
          digest: artifact.digest,
        };
      } catch {
        return { result: "UNAVAILABLE" };
      }
    },
  );

  app.post(
    "/v1/attempts/:id/complete",
    { onRequest: auth.worker, bodyLimit: 7 * 1024 * 1024 },
    async (request) => {
      const body = completion.parse(request.body);
      const attempt = byId.parse(request.params).id;
      const secrets = [
        tokens.user,
        tokens.worker,
        body.identity.workerToken,
        body.identity.leaseToken,
      ];
      for (const line of body.logs)
        line.text = redact(line.text, secrets).slice(0, 4096);
      for (const failure of body.report?.failures ?? []) {
        failure.name = redact(failure.name, secrets).slice(0, 512);
        failure.detail = redact(failure.detail, secrets).slice(0, 2048);
      }

      const current = await engine.inspectFence(attempt, body.identity);
      if (current.cancel_requested_at) return engine.complete(attempt, body);
      if (body.outcome.state === "SUCCEEDED" && body.report?.failed)
        body.outcome = {
          state: "FAILED",
          exitCode: 0,
          failure: "TEST_FAILURE",
        };
      if (
        body.outcome.state === "SUCCEEDED" &&
        current.spec.reports &&
        !body.report
      )
        throw new InputError("Expected declared JUnit report");
      const received = body.artifacts ?? [];
      const provided = new Set(received.map((item) => item.name));
      if (
        provided.size !== received.length ||
        received.some(
          (item) =>
            !current.spec.artifacts.some(
              (expected) => expected.name === item.name,
            ),
        )
      ) {
        throw new InputError("Undeclared or duplicate artifact");
      }
      if (
        body.outcome.state === "SUCCEEDED" &&
        provided.size !== current.spec.artifacts.length
      ) {
        throw new InputError(
          "Successful jobs must publish all declared artifacts",
        );
      }
      if (body.cache && !current.spec.cache)
        throw new InputError("Cache is disabled for this job");
      let aggregate = 0;
      async function unpack(data: string) {
        const bytes = Buffer.from(data, "base64");
        aggregate += bytes.length;
        if (aggregate > maxUpload || bytes.length > maxObjectBytes) {
          throw new HttpError(
            413,
            "OUTPUT_TOO_LARGE",
            "Attempt object budget exceeded",
          );
        }
        try {
          return await writeArchive(await validatePayload(bytes));
        } catch {
          throw new InputError("Invalid bounded tar payload");
        }
      }

      const payloads = await Promise.all(
        received.map(async (item) => ({
          name: item.name,
          data: await unpack(item.data),
        })),
      );
      const cacheBytes = body.cache?.data
        ? await unpack(body.cache.data)
        : undefined;
      let staged;
      try {
        staged = await Promise.all(
          payloads.map(async ({ name, data }) => ({
            name,
            ...(await store.stage(attempt, data)),
          })),
        );
      } catch {
        const fallback =
          body.outcome.state === "FAILED"
            ? body.outcome
            : { state: "ERROR" as const, failure: "INFRASTRUCTURE" as const };
        return engine.complete(attempt, {
          ...body,
          outcome: fallback,
          logs: [
            ...body.logs.slice(0, 1023),
            {
              at: new Date().toISOString(),
              stream: "system",
              text: "Artifact store unavailable",
            },
          ],
        });
      }
      const cache =
        cacheBytes &&
        body.outcome.state === "SUCCEEDED" &&
        body.cache?.result !== "HIT"
          ? await store.stage(attempt, cacheBytes).catch(() => undefined)
          : undefined;
      return engine.complete(attempt, body, staged, cache);
    },
  );
}
