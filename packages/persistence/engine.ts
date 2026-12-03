import { randomBytes, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import type { Submission, JobSpec } from "../contracts/workflow.js";
import type {
  AttemptIdentity,
  Claim,
  Completion,
  WorkerIdentity,
} from "../contracts/worker.js";
import type { Policy } from "../core/config.js";
import { dependencyState, retryDelayMs, runState } from "../core/state.js";
import { canonical, sha256 } from "../core/workflow.js";
import { tenant, transaction } from "./database.js";
import type { Database } from "./database.js";

const token = () => randomBytes(32).toString("hex");

export class HttpError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}
export const missing = () =>
  new HttpError(404, "NOT_FOUND", "Resource not found");
const stale = () =>
  new HttpError(409, "STALE_ATTEMPT", "Attempt no longer holds a valid lease");

interface Run {
  id: string;
  state: string;
  started_at: Date | null;
  completed_at: Date | null;
  cancel_requested_at: Date | null;
  repository: string;
  total_jobs: number;
  terminal_jobs: number;
}

export type Staged = { key: string; digest: string; bytes: number };
export type StagedArtifact = Staged & { name: string };
export type Delivery = { id: string; hash: string };

export class Engine {
  constructor(
    public db: Database,
    public policy: Policy,
  ) {}

  async seed() {
    await transaction(this.db, async (db) => {
      await db.query(
        `INSERT INTO tenants VALUES ($1,$2,$3)
        ON CONFLICT (id) DO UPDATE SET max_runs=excluded.max_runs,max_jobs=excluded.max_jobs`,
        [tenant, this.policy.maxRuns, this.policy.maxJobs],
      );
      for (const [id, repo] of Object.entries(this.policy.repositories)) {
        await db.query(
          `INSERT INTO repositories (tenant_id,id,git_path,workflow_paths) VALUES ($1,$2,$3,$4)
          ON CONFLICT (tenant_id,id) DO UPDATE SET git_path=excluded.git_path,workflow_paths=excluded.workflow_paths`,
          [tenant, id, repo.path, repo.workflows],
        );
      }
    });
  }

  private fingerprint(request: Submission) {
    return sha256(
      canonical([
        request.repository,
        request.commit_sha,
        request.workflow_path,
      ]),
    );
  }

  private async replay(
    db: PoolClient,
    request: Submission,
    delivery?: Delivery,
  ) {
    const found = delivery
      ? await db.query<{ run_id: string; request_hash: string }>(
          `SELECT run_id,request_hash FROM webhook_deliveries
          WHERE provider='github' AND (delivery_id=$1 OR request_hash=$2)
          ORDER BY (delivery_id=$1) DESC LIMIT 1`,
          [delivery.id, delivery.hash],
        )
      : request.idempotency_key
        ? await db.query<{ run_id: string; request_hash: string }>(
            `SELECT run_id,request_hash FROM idempotency_keys
            WHERE tenant_id=$1 AND key=$2`,
            [tenant, request.idempotency_key],
          )
        : undefined;
    const saved = found?.rows[0];
    if (
      saved &&
      saved.request_hash !== (delivery?.hash ?? this.fingerprint(request))
    ) {
      throw new HttpError(
        409,
        "IDEMPOTENCY_CONFLICT",
        "Key already belongs to a different request",
      );
    }
    return saved?.run_id;
  }

  async existing(request: Submission, delivery?: Delivery) {
    if (!request.idempotency_key && !delivery) return undefined;
    return transaction(this.db, (db) => this.replay(db, request, delivery));
  }

  async submit(
    request: Submission,
    parsed: { jobs: Record<string, JobSpec>; digest: string },
    delivery?: Delivery,
  ) {
    return transaction(this.db, async (db) => {
      const existing = await this.replay(db, request, delivery);
      if (existing) return existing;
      const {
        rows: [{ allowed }],
      } = await db.query<{ allowed: boolean }>(
        `SELECT count(*) <
        (SELECT max_runs FROM tenants WHERE id=$1) AS allowed FROM runs WHERE tenant_id=$1 AND completed_at IS NULL`,
        [tenant],
      );
      if (!allowed)
        throw new HttpError(429, "RUN_QUOTA", "Active run quota reached");
      const run = randomUUID();
      await db.query(
        `INSERT INTO runs (id,tenant_id,repository,commit_sha,workflow_path,workflow_digest,state)
        VALUES ($1,$2,$3,$4,$5,$6,'QUEUED')`,
        [
          run,
          tenant,
          request.repository,
          request.commit_sha,
          request.workflow_path,
          parsed.digest,
        ],
      );
      const ids = new Map(
        Object.keys(parsed.jobs).map((name) => [name, randomUUID()]),
      );
      for (const [name, job] of Object.entries(parsed.jobs)) {
        await db.query(
          "INSERT INTO jobs (id,run_id,name,spec,state) VALUES ($1,$2,$3,$4,$5)",
          [
            ids.get(name),
            run,
            name,
            job,
            job.needs.length ? "BLOCKED" : "READY",
          ],
        );
      }
      for (const [name, job] of Object.entries(parsed.jobs)) {
        for (const dep of job.needs) {
          await db.query("INSERT INTO job_dependencies VALUES ($1,$2)", [
            ids.get(name),
            ids.get(dep),
          ]);
        }
      }
      if (request.idempotency_key)
        await db.query("INSERT INTO idempotency_keys VALUES ($1,$2,$3,$4)", [
          tenant,
          request.idempotency_key,
          this.fingerprint(request),
          run,
        ]);
      if (delivery)
        await db.query(
          `INSERT INTO webhook_deliveries (provider,delivery_id,request_hash,run_id)
        VALUES ('github',$1,$2,$3)`,
          [delivery.id, delivery.hash, run],
        );
      await this.event(db, run, null, "RUN_SUBMITTED");
      return run;
    });
  }

  async register(capacity: { slots: number; cpu: number; memoryMiB: number }) {
    const workerId = randomUUID();
    const workerToken = token();
    await this.db.query(
      "INSERT INTO workers (id,token_hash,slots,cpu,memory_mib) VALUES ($1,$2,$3,$4,$5)",
      [
        workerId,
        sha256(workerToken),
        capacity.slots,
        capacity.cpu,
        capacity.memoryMiB,
      ],
    );
    return { workerId, workerToken };
  }

  async drain(identity: WorkerIdentity) {
    return transaction(this.db, async (db) => {
      const result = await db.query(
        "UPDATE workers SET draining=true WHERE id=$1 AND token_hash=$2",
        [identity.workerId, sha256(identity.workerToken)],
      );
      if (!result.rowCount) throw missing();
    });
  }

  async claim(identity: WorkerIdentity): Promise<Claim | null> {
    return transaction(this.db, async (db) => {
      const worker = (
        await db.query<{
          slots: number;
          cpu: number;
          memory_mib: number;
          draining: boolean;
        }>(
          `UPDATE workers
        SET last_heartbeat=clock_timestamp() WHERE id=$1 AND token_hash=$2 RETURNING *`,
          [identity.workerId, sha256(identity.workerToken)],
        )
      ).rows[0];
      if (!worker) throw missing();
      if (worker.draining) return null;
      const {
        rows: [{ allowed }],
      } = await db.query<{ allowed: boolean }>(
        `SELECT
        count(*) < (SELECT max_jobs FROM tenants WHERE id=$1) AND count(*) FILTER (WHERE a.worker_id=$2) < $3 AS allowed
        FROM attempts a JOIN jobs j ON j.id=a.job_id JOIN runs r ON r.id=j.run_id
        WHERE r.tenant_id=$1 AND a.state IN ('LEASED','RUNNING')`,
        [tenant, identity.workerId, worker.slots],
      );
      if (!allowed) return null;
      const item = (
        await db.query<{
          id: string;
          run_id: string;
          repository: string;
          commit_sha: string;
          spec: JobSpec;
          available_at: Date;
        }>(
          `SELECT j.id,j.run_id,r.repository,r.commit_sha,j.spec,j.available_at FROM jobs j JOIN runs r ON r.id=j.run_id
        WHERE j.state='READY' AND j.available_at<=clock_timestamp() AND r.tenant_id=$1 AND r.cancel_requested_at IS NULL
          AND (j.spec->'resources'->>'cpu')::real <= $2 AND (j.spec->'resources'->>'memoryMiB')::int <= $3
        ORDER BY j.priority DESC,j.available_at,j.id LIMIT 1 FOR UPDATE OF j SKIP LOCKED`,
          [tenant, worker.cpu, worker.memory_mib],
        )
      ).rows[0];
      if (!item) return null;
      const attemptId = randomUUID();
      const leaseToken = token();
      const {
        rows: [{ number }],
      } = await db.query<{ number: number }>(
        `INSERT INTO attempts
        (id,job_id,number,worker_id,lease_token_hash,lease_expires_at,state,ready_at)
        SELECT $1,$2,coalesce(max(number),0)+1,$3,$4,clock_timestamp()+($5::int * interval '1 ms'),'LEASED',$6
        FROM attempts WHERE job_id=$2 RETURNING number`,
        [
          attemptId,
          item.id,
          identity.workerId,
          sha256(leaseToken),
          this.policy.leaseMs,
          item.available_at,
        ],
      );
      await db.query(
        "UPDATE jobs SET state='LEASED',current_attempt_id=$2 WHERE id=$1",
        [item.id, attemptId],
      );
      await db.query(
        "UPDATE runs SET state='RUNNING',started_at=coalesce(started_at,clock_timestamp()) WHERE id=$1",
        [item.run_id],
      );
      await this.event(db, item.run_id, item.id, "JOB_CLAIMED", {
        attemptId,
        number,
      });
      const inputs: Claim["inputs"] = [];
      for (const input of item.spec.inputs) {
        const {
          rows: [artifact],
        } = await db.query<Claim["inputs"][number]["artifact"]>(
          `SELECT a.id,a.name,a.digest,a.bytes FROM artifacts a JOIN jobs j ON a.attempt_id=j.current_attempt_id
           WHERE j.run_id=$1 AND j.name=$2 AND a.name=$3 AND a.expires_at>clock_timestamp()`,
          [item.run_id, input.job, input.artifact],
        );
        if (artifact) inputs.push({ artifact, destination: input.destination });
      }
      return {
        attemptId,
        leaseToken,
        number,
        leaseMs: this.policy.leaseMs,
        jobId: item.id,
        runId: item.run_id,
        repository: item.repository,
        commitSha: item.commit_sha,
        spec: item.spec,
        inputs,
      };
    });
  }

  private async fenced(db: PoolClient, id: string, fence: AttemptIdentity) {
    const result = await db.query<{
      job_id: string;
      number: number;
      run_id: string;
      cancel_requested_at: Date | null;
      spec: JobSpec;
      repository: string;
    }>(
      `SELECT a.job_id,a.number,j.run_id,j.spec,r.cancel_requested_at,r.repository
      FROM attempts a JOIN workers w ON w.id=a.worker_id JOIN jobs j ON a.job_id=j.id JOIN runs r ON r.id=j.run_id
      WHERE a.id=$1 AND a.worker_id=$2 AND w.token_hash=$3 AND a.lease_token_hash=$4
      AND a.state IN ('LEASED','RUNNING') AND j.current_attempt_id=a.id AND a.lease_expires_at>clock_timestamp()`,
      [id, fence.workerId, sha256(fence.workerToken), sha256(fence.leaseToken)],
    );
    if (!result.rows[0]) throw stale();
    return result.rows[0];
  }

  async inspectFence(id: string, fence: AttemptIdentity) {
    return transaction(this.db, (db) => this.fenced(db, id, fence));
  }

  async heartbeat(id: string, fence: AttemptIdentity) {
    return transaction(this.db, async (db) => {
      const attempt = await this.fenced(db, id, fence);
      if (attempt.cancel_requested_at) return { cancel: true, leaseMs: 0 };
      await db.query(
        `UPDATE attempts SET state='RUNNING',started_at=coalesce(started_at,clock_timestamp()),
        lease_expires_at=clock_timestamp()+($2::int * interval '1 ms') WHERE id=$1`,
        [id, this.policy.leaseMs],
      );
      await db.query("UPDATE jobs SET state='RUNNING' WHERE id=$1", [
        attempt.job_id,
      ]);
      await db.query(
        "UPDATE workers SET last_heartbeat=clock_timestamp() WHERE id=$1",
        [fence.workerId],
      );
      return { cancel: false, leaseMs: this.policy.leaseMs };
    });
  }

  async complete(
    id: string,
    request: Completion,
    artifacts: StagedArtifact[] = [],
    cache?: Staged,
  ) {
    return transaction(this.db, async (db) => {
      const attempt = await this.fenced(db, id, request.identity);
      const outcome = attempt.cancel_requested_at
        ? { state: "CANCELLED" as const, failure: "CANCELLED" }
        : request.outcome;
      const retry =
        outcome.state === "ERROR"
          ? retryDelayMs(attempt.number, this.policy.maxAttempts)
          : null;
      await db.query(
        `UPDATE attempts SET state=$2,completed_at=clock_timestamp(),exit_code=$3,failure_kind=$4,
        logs=$5,report=$6,cache_result=$7 WHERE id=$1`,
        [
          id,
          outcome.state,
          "exitCode" in outcome ? outcome.exitCode : null,
          "failure" in outcome ? outcome.failure : null,
          JSON.stringify(request.logs),
          request.report ?? null,
          request.cache?.result ?? null,
        ],
      );
      await this.finishJob(
        db,
        attempt.run_id,
        attempt.job_id,
        outcome.state,
        retry,
        id,
      );
      if (outcome.state === "SUCCEEDED" || outcome.state === "FAILED") {
        for (const item of artifacts)
          await db.query(
            `INSERT INTO artifacts VALUES
          ($1,$2,$3,$4,$5,$6,clock_timestamp()+$7::int*interval '1 day')`,
            [
              randomUUID(),
              id,
              item.name,
              item.key,
              item.digest,
              item.bytes,
              this.policy.artifactDays,
            ],
          );
      }
      if (outcome.state === "SUCCEEDED" && cache && request.cache) {
        await db.query(
          `INSERT INTO cache_entries (namespace,key,object_key,digest,bytes,expires_at)
          VALUES ($1,$2,$3,$4,$5,clock_timestamp()+$6::int*interval '1 day')
          ON CONFLICT (namespace,key) DO UPDATE SET object_key=excluded.object_key,digest=excluded.digest,
            bytes=excluded.bytes,created_at=excluded.created_at,expires_at=excluded.expires_at
          WHERE cache_entries.expires_at<=clock_timestamp()`,
          [
            attempt.repository,
            request.cache.key,
            cache.key,
            cache.digest,
            cache.bytes,
            this.policy.cacheDays,
          ],
        );
      }
      await this.refresh(db, attempt.run_id);
      return { state: outcome.state, retry: retry !== null };
    });
  }

  async cancel(id: string) {
    return transaction(this.db, async (db) => {
      const run = await this.getRun(id, db);
      if (run.completed_at || run.cancel_requested_at) return run;
      await db.query(
        "UPDATE runs SET cancel_requested_at=clock_timestamp() WHERE id=$1",
        [id],
      );
      await db.query(
        "UPDATE jobs SET state='CANCELLED' WHERE run_id=$1 AND state IN ('READY','BLOCKED')",
        [id],
      );
      await this.event(db, id, null, "CANCEL_REQUESTED");
      await this.refresh(db, id);
      return this.getRun(id, db);
    });
  }

  async reconcile() {
    return transaction(this.db, async (db) => {
      const { rows } = await db.query<{
        id: string;
        job_id: string;
        number: number;
        run_id: string;
        cancel_requested_at: Date | null;
      }>(
        `SELECT a.id,a.job_id,a.number,j.run_id,r.cancel_requested_at
         FROM attempts a JOIN jobs j ON j.id=a.job_id JOIN runs r ON r.id=j.run_id
         WHERE a.state IN ('LEASED','RUNNING') AND a.lease_expires_at <= clock_timestamp()
         ORDER BY a.lease_expires_at LIMIT 100`,
      );
      const runs = new Set<string>();
      for (const row of rows) {
        const state = row.cancel_requested_at ? "CANCELLED" : "ERROR";
        await db.query(
          "UPDATE attempts SET state=$2,failure_kind=$3,completed_at=clock_timestamp() WHERE id=$1",
          [
            row.id,
            state,
            row.cancel_requested_at ? "CANCELLED" : "LEASE_EXPIRED",
          ],
        );
        await this.finishJob(
          db,
          row.run_id,
          row.job_id,
          state,
          row.cancel_requested_at
            ? null
            : retryDelayMs(row.number, this.policy.maxAttempts),
          row.id,
        );
        runs.add(row.run_id);
      }
      for (const run of runs) await this.refresh(db, run);
      return rows.length;
    });
  }

  async getRun(id: string, db: Database | PoolClient = this.db) {
    const {
      rows: [run],
    } = await db.query<Run>(
      `SELECT r.id,r.repository,r.commit_sha,r.workflow_path,r.workflow_digest,r.state,
      r.created_at,r.started_at,r.completed_at,r.cancel_requested_at,s.total_jobs,s.terminal_jobs
      FROM runs r CROSS JOIN LATERAL (SELECT count(*)::int AS total_jobs,
       count(*) FILTER (WHERE state IN ('SUCCEEDED','FAILED','ERROR','CANCELLED','SKIPPED'))::int AS terminal_jobs
       FROM jobs WHERE run_id=r.id) s WHERE r.id=$1 AND r.tenant_id=$2`,
      [id, tenant],
    );
    if (!run) throw missing();
    return run;
  }

  private async event(
    db: PoolClient,
    run: string,
    job: string | null,
    kind: string,
    payload = {},
  ) {
    await db.query(
      "INSERT INTO events (run_id,job_id,event_type,payload) VALUES ($1,$2,$3,$4)",
      [run, job, kind, payload],
    );
  }

  private async finishJob(
    db: PoolClient,
    run: string,
    job: string,
    state: string,
    delay: number | null,
    attempt: string,
  ) {
    if (delay === null)
      await db.query("UPDATE jobs SET state=$2 WHERE id=$1", [job, state]);
    else
      await db.query(
        `UPDATE jobs SET state='READY',current_attempt_id=NULL,
      available_at=clock_timestamp()+($2::int*interval '1 ms') WHERE id=$1`,
        [job, delay],
      );
    await this.event(
      db,
      run,
      job,
      delay === null ? "JOB_FINALIZED" : "JOB_RETRY_SCHEDULED",
      { state, attempt },
    );
  }

  private async refresh(db: PoolClient, runId: string) {
    const run = await this.getRun(runId, db);
    if (run.completed_at) return;
    const { rows } = await db.query<{
      id: string;
      state: string;
      deps: string[];
    }>(
      `SELECT j.id,j.state,
      ARRAY(SELECT dependency_job_id FROM job_dependencies WHERE job_id=j.id) AS deps FROM jobs j WHERE j.run_id=$1`,
      [runId],
    );
    const states = new Map(rows.map((row) => [row.id, row.state]));
    if (!run.cancel_requested_at) {
      let changed: boolean;
      do {
        changed = false;
        for (const row of rows) {
          if (states.get(row.id) !== "BLOCKED") continue;
          const state = dependencyState(
            row.deps.map((id) => states.get(id) ?? "BLOCKED"),
          );
          if (state === "BLOCKED") continue;
          states.set(row.id, state);
          await db.query(
            "UPDATE jobs SET state=$2,available_at=clock_timestamp() WHERE id=$1",
            [row.id, state],
          );
          await this.event(db, runId, row.id, "DEPENDENCY_" + state);
          changed = true;
        }
      } while (changed);
    }
    const state = runState(
      [...states.values()],
      Boolean(run.cancel_requested_at),
      Boolean(run.started_at),
    );
    if (state !== "RUNNING" && state !== "QUEUED") {
      await db.query(
        "UPDATE runs SET state=$2,completed_at=clock_timestamp() WHERE id=$1",
        [runId, state],
      );
      await this.event(db, runId, null, "RUN_FINALIZED", { state });
    }
  }

  async listJobs(id: string, db: Database | PoolClient = this.db) {
    await this.getRun(id, db);
    return (
      await db.query(
        `SELECT j.id,j.name,j.state,j.spec->>'image' AS image_digest,j.spec->'needs' AS needs,
      coalesce((SELECT jsonb_agg(to_jsonb(a) ORDER BY a.number)
        FROM (SELECT id,number,worker_id,state,ready_at,claimed_at,started_at,completed_at,exit_code,failure_kind,report,cache_result,
          (SELECT coalesce(jsonb_agg(left(line->>'text',256) ORDER BY position),'[]')
           FROM (SELECT line,position FROM jsonb_array_elements(logs) WITH ORDINALITY AS l(line,position)
            WHERE l.line->>'stream' IN ('stderr','system') ORDER BY position DESC LIMIT 4) excerpt) AS log_excerpt
          FROM attempts WHERE job_id=j.id) a),'[]') AS attempts,
      coalesce((SELECT jsonb_agg(to_jsonb(o) ORDER BY o.name)
        FROM (SELECT id,name,digest,bytes FROM artifacts WHERE attempt_id=j.current_attempt_id AND expires_at>clock_timestamp()) o),'[]') AS artifacts
      FROM jobs j WHERE j.run_id=$1 ORDER BY j.name`,
        [id],
      )
    ).rows;
  }

  async result(id: string) {
    return transaction(
      this.db,
      async (db) => {
        await db.query(
          "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY",
        );
        const run = await this.getRun(id, db);
        const jobs = await this.listJobs(id, db);
        return {
          ...run,
          run_id: run.id,
          status: run.state,
          jobs,
          required_checks_passed: run.state === "SUCCEEDED",
          retryable: run.state === "ERROR",
        };
      },
      false,
    );
  }

  async logs(
    job: string,
    number: number | undefined,
    offset: number,
    limit: number,
  ) {
    const {
      rows: [row],
    } = await this.db.query<{
      id: string;
      number: number;
      logs: Completion["logs"];
    }>(
      `SELECT a.id,a.number,a.logs
      FROM jobs j JOIN runs r ON j.run_id=r.id JOIN attempts a ON a.job_id=j.id WHERE j.id=$1 AND r.tenant_id=$2
      AND ($3::int IS NULL OR a.number=$3) ORDER BY a.number DESC LIMIT 1`,
      [job, tenant, number ?? null],
    );
    if (!row) throw missing();
    return {
      attempt_id: row.id,
      attempt_number: row.number,
      records: row.logs.slice(offset, offset + limit),
      next_offset: offset + limit < row.logs.length ? offset + limit : null,
    };
  }

  async liveWorkers() {
    const result = await this.db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM workers
      WHERE NOT draining AND last_heartbeat>clock_timestamp()-($1::int*interval '1 ms')`,
      [this.policy.leaseMs],
    );
    return result.rows[0].n;
  }

  async artifact(
    artifactId: string,
    attempt?: { id: string; fence: AttemptIdentity },
  ) {
    return transaction(
      this.db,
      async (db) => {
        const current = attempt
          ? await this.fenced(db, attempt.id, attempt.fence)
          : undefined;
        if (current?.cancel_requested_at) throw stale();
        const {
          rows: [asset],
        } = await db.query<Staged & { name: string; job: string }>(
          "SELECT o.object_key AS key,o.digest,o.bytes,o.name,j.name as job FROM artifacts o " +
            "JOIN jobs j ON j.current_attempt_id=o.attempt_id JOIN runs r ON r.id=j.run_id " +
            "WHERE o.id=$1 AND r.tenant_id=$2 AND o.expires_at>clock_timestamp() AND ($3::uuid IS NULL OR r.id=$3)",
          [artifactId, tenant, current?.run_id ?? null],
        );
        if (
          !asset ||
          (current &&
            !current.spec.inputs.some(
              (input) =>
                input.job === asset.job && input.artifact === asset.name,
            ))
        ) {
          throw missing();
        }
        return asset;
      },
      Boolean(attempt),
    );
  }

  async lookupCache(key: string, id: string, fence: AttemptIdentity) {
    return transaction(this.db, async (db) => {
      const current = await this.fenced(db, id, fence);
      if (current.cancel_requested_at) throw stale();
      if (!current.spec.cache) throw missing();
      const {
        rows: [item],
      } = await db.query<Staged>(
        "SELECT object_key AS key,digest,bytes FROM cache_entries " +
          "WHERE namespace=$1 AND key=$2 AND expires_at>clock_timestamp()",
        [current.repository, key],
      );
      return item;
    });
  }

  async expireRetention() {
    await this.db.query(
      "UPDATE attempts SET logs='[]' WHERE completed_at < clock_timestamp()-$1::int*interval '1 day'" +
        " AND logs<>'[]'",
      [this.policy.logDays],
    );
  }

  async stillReferenced(key: string) {
    const {
      rows: [item],
    } = await this.db.query<{ present: boolean }>(
      "SELECT EXISTS (SELECT 1 FROM artifacts " +
        "WHERE object_key=$1 AND expires_at>clock_timestamp()) OR EXISTS (SELECT 1 FROM cache_entries " +
        "WHERE object_key=$1 AND expires_at>clock_timestamp()) AS present",
      [key],
    );
    return item.present;
  }
}
