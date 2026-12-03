import { Container, getContainer } from "@cloudflare/containers";
import { DurableObject } from "cloudflare:workers";
import {
  checksum,
  jobNames,
  leaseMs,
  newRun,
  product,
  refresh,
  settle,
  variants,
} from "./state.js";
import type { CloudRun, JobName, Manifest, Variant } from "./state.js";

type Dispatch = { id: string; job: JobName };
interface Env {
  AGENTCI_TOKEN?: string;
  RUNS: DurableObjectNamespace<RunCoordinator>;
  EXECUTORS: DurableObjectNamespace<FixtureContainer>;
  DISPATCH: Queue<Dispatch>;
  OUTPUTS: R2Bucket;
}

export class FixtureContainer extends Container {
  defaultPort = 8080;
  sleepAfter = "15s";
  enableInternet = false;
}

const json = (body: unknown, status = 200) => Response.json(body, { status });
const done = (state: string) => state !== "QUEUED" && state !== "RUNNING";
const cacheKey = "fixture-cache/v1/prepared";

export class RunCoordinator extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS runs (singleton INTEGER PRIMARY KEY, content TEXT NOT NULL)",
    );
  }

  private read() {
    const row = this.ctx.storage.sql
      .exec<{ content: string }>("SELECT content FROM runs WHERE singleton=1")
      .toArray()[0];
    return row ? (JSON.parse(row.content) as CloudRun) : undefined;
  }

  private write(run: CloudRun) {
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO runs VALUES (1,?)",
      JSON.stringify(run),
    );
  }

  private async enqueue(run: CloudRun) {
    await Promise.all(
      jobNames
        .filter(
          (name) =>
            run.jobs[name].state === "READY" &&
            run.jobs[name].readyAt <= Date.now(),
        )
        .map((job) =>
          this.env.DISPATCH.send({ id: run.id, job }).catch(() => undefined),
        ),
    );
  }

  private async stopAttempt(attemptId: string) {
    try {
      await getContainer(this.env.EXECUTORS, attemptId).destroy();
      return true;
    } catch {
      return false;
    }
  }

  async submit(id: string, variant: Variant) {
    await this.ctx.storage.setAlarm(Date.now() + 1000);
    const run = this.ctx.storage.transactionSync(() => {
      const existing = this.read();
      if (existing) return existing;
      const created = newRun(id, variant);
      this.write(created);
      return created;
    });
    if (run.variant !== variant)
      return json({ code: "IDEMPOTENCY_CONFLICT" }, 409);
    await this.enqueue(run);
    return json({ run_id: run.id }, 202);
  }

  status() {
    const current = this.read();
    if (!current) return json({ code: "NOT_FOUND" }, 404);
    const jobs = Object.fromEntries(
      jobNames.map((name) => {
        const { state, attempts, outputs, cache } = current.jobs[name];
        return [
          name,
          {
            state,
            attempts,
            artifact: outputs ? { digest: outputs.digest } : undefined,
            cache,
          },
        ];
      }),
    );
    return json({
      run_id: current.id,
      state: current.state,
      required_checks_passed: current.state === "SUCCEEDED",
      jobs,
    });
  }

  async cancel() {
    const current = this.ctx.storage.transactionSync(() => {
      const run = this.read();
      if (!run || done(run.state)) return run;
      run.cancelled = true;
      for (const job of Object.values(run.jobs))
        if (job.state === "READY" || job.state === "BLOCKED")
          job.state = "CANCELLED";
      refresh(run);
      this.write(run);
      return run;
    });
    if (!current || done(current.state)) return this.status();
    await Promise.all(
      jobNames.map(async (name) => {
        const job = current.jobs[name];
        const attempt = job.attempts.at(-1);
        if (
          job.state !== "RUNNING" ||
          !attempt ||
          !(await this.stopAttempt(attempt.id))
        )
          return;
        this.accept(name, attempt.id, "CANCELLED");
      }),
    );
    return this.status();
  }

  private accept(
    name: JobName,
    attemptId: string,
    failure?: Parameters<typeof settle>[2],
    outputs?: Manifest,
    cache?: "HIT" | "MISS",
  ) {
    return this.ctx.storage.transactionSync(() => {
      const run = this.read();
      if (!run) return undefined;
      const job = run.jobs[name];
      const attempt = job.attempts.at(-1);
      if (
        job.state !== "RUNNING" ||
        attempt?.id !== attemptId ||
        attempt.expiresAt <= Date.now()
      )
        return undefined;
      settle(job, attempt, run.cancelled ? "CANCELLED" : failure);
      if (!run.cancelled && !failure) {
        job.outputs = outputs;
        job.cache = cache;
      }
      refresh(run);
      this.write(run);
      return run;
    });
  }

  async dispatch(name: JobName) {
    const claim = this.ctx.storage.transactionSync(() => {
      const run = this.read();
      if (!run || run.cancelled) return undefined;
      const job = run.jobs[name];
      if (job.state !== "READY" || job.readyAt > Date.now()) return undefined;
      const now = Date.now();
      const attempt = {
        id: crypto.randomUUID(),
        ordinal: job.attempts.length + 1,
        startedAt: now,
        expiresAt: now + leaseMs,
      };
      job.attempts.push(attempt);
      job.state = "RUNNING";
      run.started = true;
      refresh(run);
      this.write(run);
      return { attempt, variant: run.variant, source: run.jobs.build.outputs };
    });
    if (!claim) return;

    const { attempt, variant, source } = claim;
    let outputs: Manifest | undefined;
    let cache: "HIT" | "MISS" | undefined;
    let failure: Parameters<typeof settle>[2];
    let prepared: string | undefined;
    try {
      let input: string | undefined;
      if (name === "build") {
        const saved = await this.env.OUTPUTS.get(cacheKey).catch(() => null);
        const value =
          saved?.size === product.length
            ? await saved.text().catch(() => undefined)
            : undefined;
        if (value === product) input = value;
        cache = input ? "HIT" : "MISS";
      } else {
        const asset = source ? await this.env.OUTPUTS.get(source.key) : null;
        input = asset?.size === product.length ? await asset.text() : undefined;
        if (!input || (await checksum(input)) !== source?.digest)
          throw new Error("Missing verified dependency");
      }
      const current = this.read();
      if (
        current?.cancelled ||
        current?.jobs[name].attempts.at(-1)?.id !== attempt.id ||
        attempt.expiresAt <= Date.now()
      ) {
        this.accept(name, attempt.id, "CANCELLED");
        return;
      }
      const container = getContainer(this.env.EXECUTORS, attempt.id);
      const response = await container.fetch(
        new Request("http://container/verify", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            job: name,
            variant,
            ordinal: attempt.ordinal,
            input,
          }),
          signal: AbortSignal.timeout(
            Math.max(1, attempt.expiresAt - Date.now()),
          ),
        }),
      );
      if (!response.ok)
        throw new Error("Container did not return verification");
      const result = await response.json<{ ok?: boolean; product?: string }>();
      if (result.ok === false) failure = "TEST_FAILURE";
      else if (result.ok !== true) throw new Error("Invalid runner result");
      else if (name === "build") {
        if (result.product !== product)
          throw new Error("Invalid runner output");
        prepared = result.product;
        const key = "attempts/" + attempt.id + "/output";
        outputs = { key, digest: await checksum(prepared) };
        await this.env.OUTPUTS.put(key, prepared, {
          onlyIf: { etagDoesNotMatch: "*" },
        });
      }
    } catch (error) {
      console.warn(
        "AgentCI fixture execution error",
        error instanceof Error ? error.message : "unknown",
      );
      failure = "INFRASTRUCTURE";
    }

    const stopped = await this.stopAttempt(attempt.id);
    // Expiry remains the authority when shutdown cannot be confirmed.
    if (!stopped) return;
    const run = this.accept(name, attempt.id, failure, outputs, cache);
    if (!run) return;
    if (prepared && run.jobs[name].state === "SUCCEEDED" && cache === "MISS") {
      await this.env.OUTPUTS.put(cacheKey, prepared, {
        onlyIf: { etagDoesNotMatch: "*" },
      }).catch(() => undefined);
    }
    await this.enqueue(run);
  }

  async alarm() {
    const current = this.read();
    if (!current || done(current.state)) return;
    await this.ctx.storage.setAlarm(Date.now() + 1000);
    const { run, expired } = this.ctx.storage.transactionSync(() => {
      const state = this.read()!;
      const expired: string[] = [];
      for (const job of Object.values(state.jobs)) {
        const attempt = job.attempts.at(-1);
        if (
          job.state === "RUNNING" &&
          attempt &&
          attempt.expiresAt <= Date.now()
        ) {
          settle(job, attempt, state.cancelled ? "CANCELLED" : "LEASE_EXPIRED");
          expired.push(attempt.id);
        }
      }
      refresh(state);
      this.write(state);
      return { run: state, expired };
    });
    for (const id of expired) this.ctx.waitUntil(this.stopAttempt(id));
    await this.enqueue(run);
  }
}

const validId = /^[a-f0-9]{64}$/;

async function boundedBody(request: Request): Promise<unknown> {
  const reader = request.body?.getReader();
  if (!reader) throw new Error("Missing body");
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
  let length = 0;
  let text = "";
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      length += part.value.length;
      if (length > 1024) throw new Error("Payload too large");
      text += decoder.decode(part.value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}
export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname === "/healthz") return json({ status: "ok" });
    if (!env.AGENTCI_TOKEN || env.AGENTCI_TOKEN.length < 24)
      return json({ code: "UNAUTHORIZED" }, 401);
    const provided = await checksum(request.headers.get("authorization") ?? "");
    const expected = await checksum("Bearer " + env.AGENTCI_TOKEN);
    let mismatch = 0;
    for (let i = 0; i < 64; i++)
      mismatch |= provided.charCodeAt(i) ^ expected.charCodeAt(i);
    if (mismatch) return json({ code: "UNAUTHORIZED" }, 401);
    if (request.method === "POST" && pathname === "/v1/runs") {
      let body: unknown;
      try {
        body = await boundedBody(request);
      } catch {
        return json({ code: "INVALID_JSON" }, 400);
      }
      if (
        !body ||
        typeof body !== "object" ||
        Object.keys(body).some(
          (key) => key !== "idempotency_key" && key !== "variant",
        )
      ) {
        return json({ code: "INVALID_REQUEST" }, 400);
      }
      const { idempotency_key, variant } = body as {
        idempotency_key?: string;
        variant?: Variant;
      };
      if (
        typeof idempotency_key !== "string" ||
        !/^[a-zA-Z0-9_-]{1,128}$/.test(idempotency_key) ||
        !variants.includes(variant!)
      ) {
        return json({ code: "INVALID_REQUEST" }, 400);
      }
      const id = await checksum("fixture-v1:" + idempotency_key);
      return env.RUNS.getByName(id).submit(id, variant!);
    }
    const [, , runs, id, action, ...other] = pathname.split("/");
    if (
      runs !== "runs" ||
      !validId.test(id ?? "") ||
      !pathname.startsWith("/v1/") ||
      other.length
    )
      return json({ code: "NOT_FOUND" }, 404);
    const stub = env.RUNS.getByName(id);
    if (request.method === "GET" && (!action || action === "result"))
      return stub.status();
    if (request.method === "POST" && action === "cancel") return stub.cancel();
    return json({ code: "NOT_FOUND" }, 404);
  },
  async queue(batch, env) {
    await Promise.all(
      batch.messages.map(async (message) => {
        const { id, job } = message.body;
        if (!validId.test(id) || !jobNames.includes(job)) {
          message.ack();
          return;
        }
        try {
          await env.RUNS.getByName(id).dispatch(job);
          message.ack();
        } catch {
          message.retry();
        }
      }),
    );
  },
} satisfies ExportedHandler<Env, Dispatch>;
