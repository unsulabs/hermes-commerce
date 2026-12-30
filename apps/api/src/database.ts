import pg from "pg";
import { readdir, readFile, lstat, realpath } from "node:fs/promises";
import { join, basename, isAbsolute } from "node:path";
import { createHash } from "node:crypto";
export type DatabasePurpose = "production" | "development" | "test" | "demo";

// Installed Desktop and disposable stores must never be relabelled by a flag.
// Check the original files on each start, including offline recovery.
export async function desktopState(root: string, instance: string) {
  if (!isAbsolute(root) || basename(root) !== "hc-desktop" ||
      !/^[a-f0-9]{32}$/.test(instance) || !process.getuid)
    throw Error("INVALID_DESKTOP_ROOT");
  const uid = process.getuid();
  async function guard(path: string, directory = false) {
    const s = await lstat(path);
    if (!(directory ? s.isDirectory() : s.isFile() && s.nlink === 1) ||
        s.uid !== uid || (s.mode & 0o077) !== 0 || await realpath(path) !== path)
      throw Error("PRIVATE_PATH_REQUIRED");
  }
  await guard(root, true);
  const marker = join(root, "desktop-production.id");
  const statePath = join(root, "state.json");
  await guard(marker);
  await guard(statePath);
  if ((await readdir(root)).includes("lab.id") ||
      await readFile(marker, "utf8") !== "hermes-comercio-desktop-v1")
    throw Error("INVALID_DESKTOP_ROOT");
  const state = JSON.parse(await readFile(statePath, "utf8"));
  if (state.ID !== instance) throw Error("INSTANCE_MISMATCH");
  const name: string = state.Recovery?.Name ?? "negocio";
  if (name !== "negocio" && !/^carniceria_restore_[a-f0-9]{32}$/.test(name))
    throw Error("INVALID_TARGET");
  const media = name === "negocio" ? join(root, "media") : join(root, "restored", name);
  return { name, media, port: state.Port, phase: state.Phase, inactive: state.Inactive, guard };
}

export async function desktopDatabase(
  root: string, instance: string, url: URL, role: "hc_owner" | "hc_runtime" | "hc_admin",
) {
  const state = await desktopState(root, instance);
  const socket = join(root, "socket");
  await state.guard(socket, true);
  const secret = join(root, role + ".secret");
  await state.guard(secret);
  if (url.protocol !== "postgresql:" || url.hostname !== "localhost" ||
      url.port !== "5432" || url.hash || url.username !== role ||
      !/^[a-f0-9]{64}$/.test(url.password) || await readFile(secret, "utf8") !== url.password ||
      url.pathname !== "/" + (role === "hc_admin" ? "postgres" : state.name) ||
      url.searchParams.size !== 1 || url.searchParams.get("host") !== socket)
    throw Error("UNSAFE_DATABASE_URL");
  return state;
}
export function databasePool(connectionString: string, max = 12): pg.Pool {
  const pool = new pg.Pool({
    connectionString,
    max,
    connectionTimeoutMillis: 5000,
    idleTimeoutMillis: 10000,
    statement_timeout: 15000,
    application_name: "carniceria",
  });
  pool.on("error", () => {
    /* idle disconnect: subsequent requests recheck readiness without exposing credentials */
  });
  return pool;
}
const migrationsDirectory = new URL("../../../db/migrations/", import.meta.url);
export async function migrationFiles(directory = migrationsDirectory) {
  const names = (await readdir(directory))
    .filter((n) => /^\d{3}_[a-z_]+\.sql$/.test(n))
    .sort();
  if (!names.length) throw Error("MIGRATIONS_MISSING");
  return Promise.all(
    names.map(async (name) => {
      const sql = await readFile(new URL(name, directory), "utf8");
      return {
        name,
        sql,
        checksum: createHash("sha256").update(sql).digest("hex"),
      };
    }),
  );
}
export async function assertDatabase(
  client: pg.Pool | pg.PoolClient,
  purpose: DatabasePurpose,
) {
  const identity = await client.query(
    "SELECT purpose FROM database_identity WHERE singleton",
  );
  if (identity.rows[0]?.purpose !== purpose)
    throw Error("DATABASE_PURPOSE_MISMATCH");
  const applied = await client.query(
    "SELECT name,checksum FROM schema_migrations ORDER BY name",
  );
  const files = await migrationFiles();
  if (
    applied.rows.length !== files.length ||
    files.some(
      (f, i) =>
        applied.rows[i]?.name !== f.name ||
        applied.rows[i]?.checksum !== f.checksum,
    )
  )
    throw Error("DATABASE_SCHEMA_MISMATCH");
}
export async function migrate(
  pool: pg.Pool,
  purpose: DatabasePurpose,
  directory = migrationsDirectory,
) {
  if (!["production", "development", "test", "demo"].includes(purpose))
    throw Error("INVALID_DATABASE_PURPOSE");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(68142006)");
    const version = await client.query("SHOW server_version_num");
    if (Math.floor(Number(version.rows[0].server_version_num) / 10000) !== 18)
      throw Error("POSTGRESQL_18_REQUIRED");
    await client.query(
      "CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())",
    );
    const files = await migrationFiles(directory);
    const applied = await client.query(
      "SELECT name,checksum FROM schema_migrations ORDER BY name",
    );
    if (
      applied.rows.length > files.length ||
      applied.rows.some(
        (row, i) =>
          row.name !== files[i]?.name || row.checksum !== files[i]?.checksum,
      )
    )
      throw Error("MIGRATION_CHECKSUM_MISMATCH");
    for (const file of files.slice(applied.rows.length)) {
      await client.query(file.sql);
      await client.query(
        "INSERT INTO schema_migrations(name,checksum) VALUES($1,$2)",
        [file.name, file.checksum],
      );
    }
    await client.query(
      "INSERT INTO database_identity(singleton,purpose) VALUES(true,$1) ON CONFLICT DO NOTHING",
      [purpose],
    );
    const identity = await client.query(
      "SELECT purpose FROM database_identity WHERE singleton",
    );
    if (identity.rows[0]?.purpose !== purpose)
      throw Error("DATABASE_PURPOSE_MISMATCH");
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
