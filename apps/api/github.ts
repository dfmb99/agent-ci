import { createHmac, timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { sha } from "../../packages/contracts/workflow.js";
import type { Submission } from "../../packages/contracts/workflow.js";
import { sha256 } from "../../packages/core/workflow.js";
import { HttpError, missing } from "../../packages/persistence/engine.js";
import type { Delivery, Engine } from "../../packages/persistence/engine.js";

const push = z.object({
  ref: z.string().max(512),
  after: sha,
  deleted: z.boolean().default(false),
  repository: z.object({ full_name: z.string().max(256) }),
});
const deliveryId = z.string().regex(/^[A-Za-z0-9-]{1,128}$/);

export function githubRoutes(
  app: FastifyInstance,
  engine: Engine,
  secret: string | undefined,
  submit: (input: Submission, delivery: Delivery) => Promise<string>,
) {
  void app.register(async (scope) => {
    scope.removeContentTypeParser("application/json");
    scope.addContentTypeParser(
      "application/json",
      { parseAs: "buffer" },
      (_request, body, done) => done(null, body),
    );
    scope.post(
      "/v1/webhooks/github",
      { bodyLimit: 256 * 1024 },
      async (request, reply) => {
        if (!secret) throw missing();
        const raw = request.body;
        const signature = request.headers["x-hub-signature-256"];
        if (
          !Buffer.isBuffer(raw) ||
          typeof signature !== "string" ||
          !/^sha256=[0-9a-f]{64}$/.test(signature)
        ) {
          throw new HttpError(
            401,
            "INVALID_SIGNATURE",
            "Valid webhook signature required",
          );
        }
        const expected = createHmac("sha256", secret).update(raw).digest();
        if (
          !timingSafeEqual(expected, Buffer.from(signature.slice(7), "hex"))
        ) {
          throw new HttpError(
            401,
            "INVALID_SIGNATURE",
            "Valid webhook signature required",
          );
        }
        if (request.headers["x-github-event"] !== "push")
          return reply.code(204).send();
        let payload: unknown;
        try {
          payload = JSON.parse(raw.toString("utf8"));
        } catch {
          throw new HttpError(400, "INVALID_REQUEST", "Invalid webhook JSON");
        }
        const event = push.parse(payload);
        if (event.deleted || /^0+$/.test(event.after))
          return reply.code(204).send();
        const delivery = deliveryId.parse(request.headers["x-github-delivery"]);
        const target = Object.entries(engine.policy.repositories).find(
          ([, repo]) =>
            repo.github?.fullName === event.repository.full_name &&
            repo.github?.ref === event.ref,
        );
        if (!target) throw missing();
        const [repository, repo] = target;
        const run_id = await submit(
          {
            repository,
            commit_sha: event.after,
            workflow_path: repo.workflows[0],
          },
          { id: delivery, hash: sha256(raw) },
        );
        return reply.code(202).send({ run_id });
      },
    );
  });
}
