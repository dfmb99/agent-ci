CREATE TABLE tenants (
  id text PRIMARY KEY,
  max_runs integer NOT NULL CHECK (max_runs > 0),
  max_jobs integer NOT NULL CHECK (max_jobs > 0)
);

CREATE TABLE repositories (
  tenant_id text NOT NULL REFERENCES tenants,
  id text NOT NULL,
  git_path text NOT NULL,
  workflow_paths text[] NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE TABLE runs (
  id uuid PRIMARY KEY,
  tenant_id text NOT NULL,
  repository text NOT NULL,
  commit_sha text NOT NULL,
  workflow_path text NOT NULL,
  workflow_digest text NOT NULL,
  state text NOT NULL CHECK (state IN ('QUEUED','RUNNING','SUCCEEDED','FAILED','CANCELLED','ERROR')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  started_at timestamptz,
  completed_at timestamptz,
  cancel_requested_at timestamptz,
  FOREIGN KEY (tenant_id, repository) REFERENCES repositories
);
CREATE INDEX runs_active ON runs (tenant_id, created_at) WHERE completed_at IS NULL;

CREATE TABLE jobs (
  id uuid PRIMARY KEY,
  run_id uuid NOT NULL REFERENCES runs ON DELETE CASCADE,
  name text NOT NULL,
  spec jsonb NOT NULL,
  state text NOT NULL CHECK (state IN ('BLOCKED','READY','LEASED','RUNNING','SUCCEEDED','FAILED','ERROR','CANCELLED','SKIPPED')),
  priority integer NOT NULL DEFAULT 0 CHECK (priority BETWEEN -2 AND 2),
  available_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  current_attempt_id uuid,
  UNIQUE (run_id, name)
);
CREATE INDEX jobs_ready ON jobs (priority DESC, available_at, id) WHERE state = 'READY';
CREATE INDEX jobs_active ON jobs (run_id) WHERE state IN ('LEASED','RUNNING');

CREATE TABLE job_dependencies (
  job_id uuid NOT NULL REFERENCES jobs ON DELETE CASCADE,
  dependency_job_id uuid NOT NULL REFERENCES jobs ON DELETE CASCADE,
  PRIMARY KEY (job_id, dependency_job_id),
  CHECK (job_id <> dependency_job_id)
);

CREATE TABLE workers (
  id uuid PRIMARY KEY,
  token_hash text NOT NULL,
  slots integer NOT NULL CHECK (slots BETWEEN 1 AND 32),
  cpu real NOT NULL,
  memory_mib integer NOT NULL,
  last_heartbeat timestamptz NOT NULL DEFAULT clock_timestamp(),
  draining boolean NOT NULL DEFAULT false
);

CREATE TABLE attempts (
  id uuid PRIMARY KEY,
  job_id uuid NOT NULL REFERENCES jobs ON DELETE CASCADE,
  number integer NOT NULL CHECK (number > 0),
  worker_id uuid NOT NULL REFERENCES workers,
  lease_token_hash text NOT NULL,
  lease_expires_at timestamptz NOT NULL,
  state text NOT NULL CHECK (state IN ('LEASED','RUNNING','SUCCEEDED','FAILED','ERROR','CANCELLED')),
  ready_at timestamptz NOT NULL,
  claimed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  started_at timestamptz,
  completed_at timestamptz,
  exit_code integer,
  failure_kind text,
  logs jsonb NOT NULL DEFAULT '[]',
  report jsonb,
  cache_result text,
  UNIQUE (job_id, number),
  UNIQUE (job_id, id)
);
ALTER TABLE jobs ADD CONSTRAINT current_attempt_for_job
  FOREIGN KEY (id, current_attempt_id) REFERENCES attempts (job_id, id) DEFERRABLE;
CREATE UNIQUE INDEX attempts_one_active ON attempts (job_id) WHERE state IN ('LEASED','RUNNING');
CREATE INDEX attempts_expiry ON attempts (lease_expires_at) WHERE state IN ('LEASED','RUNNING');
CREATE INDEX attempts_worker_active ON attempts (worker_id) WHERE state IN ('LEASED','RUNNING');

CREATE TABLE artifacts (
  id uuid PRIMARY KEY,
  attempt_id uuid NOT NULL REFERENCES attempts ON DELETE CASCADE,
  name text NOT NULL,
  object_key text NOT NULL UNIQUE,
  digest text NOT NULL,
  bytes integer NOT NULL CHECK (bytes > 0),
  expires_at timestamptz NOT NULL,
  UNIQUE (attempt_id, name)
);

CREATE TABLE cache_entries (
  namespace text NOT NULL,
  key text NOT NULL,
  object_key text NOT NULL UNIQUE,
  digest text NOT NULL,
  bytes integer NOT NULL CHECK (bytes > 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (namespace, key)
);

CREATE TABLE events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id uuid NOT NULL REFERENCES runs ON DELETE CASCADE,
  job_id uuid REFERENCES jobs ON DELETE CASCADE,
  event_type text NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX events_run ON events (run_id, id);

CREATE TABLE idempotency_keys (
  tenant_id text NOT NULL REFERENCES tenants,
  key text NOT NULL,
  request_hash text NOT NULL,
  run_id uuid NOT NULL REFERENCES runs ON DELETE CASCADE,
  PRIMARY KEY (tenant_id, key)
);

CREATE TABLE webhook_deliveries (
  provider text NOT NULL,
  delivery_id text NOT NULL,
  request_hash text NOT NULL,
  run_id uuid NOT NULL REFERENCES runs ON DELETE CASCADE,
  received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (provider, delivery_id)
);
