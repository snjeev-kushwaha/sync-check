import { accessSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { Pool } from "pg";
import { withTransaction } from "./transaction.js";

export async function migrate(pool: Pool, migrationsDirectory?: string): Promise<string[]> {
  let directory = migrationsDirectory;
  if (!directory) {
    const candidates = [
      path.join(process.cwd(), "src", "infra", "db", "migrations"),
      path.join(__dirname, "migrations"),
    ];
    directory = candidates.find((candidate) => {
      try {
        accessSync(candidate);
        return true;
      } catch {
        return false;
      }
    }) ?? candidates[0];
  }
  await pool.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      filename text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT NOW()
    )
  `);

  const files = (await readdir(directory))
    .filter((filename) => filename.endsWith(".sql"))
    .sort();
  const applied: string[] = [];

  for (const filename of files) {
    await withTransaction(pool, async (client) => {
      const existing = await client.query(
        "SELECT 1 FROM schema_migrations WHERE filename = $1",
        [filename],
      );
      if (existing.rowCount !== 0) {
        return;
      }

      const sql = await readFile(path.join(directory, filename), "utf8");
      await client.query(sql);
      await client.query(
        "INSERT INTO schema_migrations (filename) VALUES ($1)",
        [filename],
      );
      applied.push(filename);
    });
  }

  return applied;
}
