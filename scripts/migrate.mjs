import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import postgres from "postgres";
import dotenv from "dotenv";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
dotenv.config({ path: path.join(root, ".env") });

const url = process.env.DATABASE_URL_DIRECT ?? process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL_DIRECT ausente no .env");
  process.exit(1);
}

const sql = postgres(url, { max: 1, prepare: false, onnotice: () => undefined });
const MIGRATION_LOCK_ID = 72839104;

try {
  await sql`select pg_advisory_lock(${MIGRATION_LOCK_ID})`;

  await sql`
    create table if not exists schema_migrations (
      name text primary key,
      applied_at timestamptz not null default now()
    )
  `;

  const dir = path.join(root, "migrations");
  const all = await readdir(dir);
  const files = all.filter((name) => name.endsWith(".sql")).sort();

  const appliedRows = await sql`select name from schema_migrations`;
  const applied = new Set(appliedRows.map((r) => r.name));

  const existing = await sql`
    select table_name from information_schema.tables
    where table_schema = 'public'
  `;
  const tableSet = new Set(existing.map((r) => r.table_name));

  // Safe baseline for existing databases created before schema_migrations existed,
  // preventing 002_offy_contract.sql (DROP TABLE CASCADE) from wiping production data.
  if (applied.size === 0 && tableSet.has("users")) {
    const baseline = [];
    if (files.includes("001_init.sql")) baseline.push("001_init.sql");
    if (files.includes("002_offy_contract.sql"))
      baseline.push("002_offy_contract.sql");
    if (tableSet.has("presence_sessions") && files.includes("003_presence.sql"))
      baseline.push("003_presence.sql");
    if (tableSet.has("password_reset_codes") && files.includes("004_password_reset.sql"))
      baseline.push("004_password_reset.sql");
    if (tableSet.has("friendships") && files.includes("005_friends_and_profile.sql"))
      baseline.push("005_friends_and_profile.sql");

    for (const name of baseline) {
      await sql`
        insert into schema_migrations (name) values (${name})
        on conflict (name) do nothing
      `;
      applied.add(name);
    }
    console.log("baseline registrado:", baseline.join(", "));
  }

  for (const name of files) {
    if (applied.has(name)) {
      console.log("skip (já aplicada):", name);
      continue;
    }
    if (name === "002_offy_contract.sql" && tableSet.has("users")) {
      throw new Error(
        "Refusing to run destructive 002_offy_contract.sql on an existing database containing table 'users'.",
      );
    }
    const full = path.join(dir, name);
    const body = await readFile(full, "utf8");
    await sql.begin(async (tx) => {
      await tx.unsafe(body);
      await tx`insert into schema_migrations (name) values (${name})`;
    });
    console.log("ok:", name);
  }

  const tables = await sql`
    select table_name from information_schema.tables
    where table_schema = 'public' order by table_name
  `;
  console.log("migration ok:", tables.map((row) => row.table_name).join(", "));
} catch (error) {
  console.error("migration failed:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await sql`select pg_advisory_unlock(${MIGRATION_LOCK_ID})`.catch(() => undefined);
  await sql.end({ timeout: 5 }).catch(() => undefined);
}
