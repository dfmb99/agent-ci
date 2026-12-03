import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import pg from "pg";
import type { PoolClient } from "pg";

export const tenant = "local";
export function connect(
  url = process.env.DATABASE_URL ??
    "postgres://agentci:local-dev-only@127.0.0.1:55432/agentci",
) {
  const pool = new pg.Pool({
    connectionString: url,
    max: 24,
    connectionTimeoutMillis: 4_000,
    statement_timeout: 8_000,
    idle_in_transaction_session_timeout: 12_000,
  });
  pool.on("error", (error) =>
    console.error(
      "AgentCI idle PostgreSQL connection lost",
      (error as { code?: string }).code ?? error.name,
    ),
  );
  return pool;
}

export type Database = ReturnType<typeof connect>;

export async function transaction<T>(
  db: Database,
  work: (client: PoolClient) => Promise<T>,
  lockTenant = true,
) {
  const client = await db.connect();
  let discard = false;
  try {
    await client.query("BEGIN");
    if (lockTenant)
      await client.query("SELECT id FROM tenants WHERE id=$1 FOR UPDATE", [
        tenant,
      ]);
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      discard = true;
    }
    throw error;
  } finally {
    client.release(discard);
  }
}

export async function migrate(db: Database) {
  const files = ["001_initial.sql", "002_webhook_replay.sql"];
  const migrations = await Promise.all(
    files.map((file) =>
      readFile(resolve("packages/persistence/migrations", file), "utf8"),
    ),
  );
  await transaction(
    db,
    async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(174021550)");
      await client.query(
        "CREATE TABLE IF NOT EXISTS schema_versions (number integer PRIMARY KEY)",
      );
      for (let index = 0; index < migrations.length; index++) {
        const number = index + 1;
        if (
          !(
            await client.query(
              "SELECT 1 FROM schema_versions WHERE number=$1",
              [number],
            )
          ).rowCount
        ) {
          await client.query(migrations[index]);
          await client.query("INSERT INTO schema_versions VALUES ($1)", [
            number,
          ]);
        }
      }
    },
    false,
  );
}
