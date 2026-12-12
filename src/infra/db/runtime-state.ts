import type { Pool } from "pg";

export class RuntimeStateRepository {
  constructor(private readonly pool: Pool) {}

  async get(key: string): Promise<string | null> {
    const result = await this.pool.query<{ value: string }>(
      "SELECT value FROM sync_state WHERE key = $1",
      [key],
    );
    return result.rows[0]?.value ?? null;
  }

  async set(key: string, value: string): Promise<void> {
    await this.pool.query(
      `INSERT INTO sync_state (key, value)
       VALUES ($1, $2)
       ON CONFLICT (key)
       DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      [key, value],
    );
  }

  async setIfAbsent(key: string, value: string): Promise<void> {
    await this.pool.query(
      `INSERT INTO sync_state (key, value)
       VALUES ($1, $2)
       ON CONFLICT (key) DO NOTHING`,
      [key, value],
    );
  }

  async delete(key: string): Promise<void> {
    await this.pool.query("DELETE FROM sync_state WHERE key = $1", [key]);
  }

  async beginOutage(startedAt: Date): Promise<void> {
    await this.pool.query(
      `INSERT INTO sync_state (key, value)
       VALUES ('salesforce_outage_started_at', $1)
       ON CONFLICT (key) DO NOTHING`,
      [startedAt.toISOString()],
    );
  }
}
