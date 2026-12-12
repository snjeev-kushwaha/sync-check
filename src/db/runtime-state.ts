import type { Pool } from "pg";
import { withTransaction } from "./transaction.js";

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
}

export class SalesforceRateLimiter {
  constructor(private readonly pool: Pool) {}

  async reserve(requestsPerSecond: number): Promise<void> {
    if (!Number.isFinite(requestsPerSecond) || requestsPerSecond <= 0) {
      throw new RangeError("requestsPerSecond must be positive");
    }

    const waitMs = await withTransaction(this.pool, async (client) => {
      const current = await client.query<{
        next_allowed_at: Date;
        requests_per_second: number | null;
      }>(
        "SELECT next_allowed_at, requests_per_second FROM sf_rate_limit WHERE id = 1 FOR UPDATE",
      );
      if (!current.rows[0]) {
        throw new Error("Salesforce rate limiter row is missing");
      }
      if (
        current.rows[0].requests_per_second !== null &&
        current.rows[0].requests_per_second !== requestsPerSecond
      ) {
        throw new Error("Salesforce workers have inconsistent rate-limit configuration");
      }
      if (current.rows[0].requests_per_second === null) {
        await client.query(
          "UPDATE sf_rate_limit SET requests_per_second = $1 WHERE id = 1",
          [requestsPerSecond],
        );
      }

      const now = Date.now();
      const previous = new Date(current.rows[0].next_allowed_at).getTime();
      const slot = Math.max(now, previous);
      const nextAllowedAt = new Date(slot + 1000 / requestsPerSecond);
      await client.query(
        "UPDATE sf_rate_limit SET next_allowed_at = $1 WHERE id = 1",
        [nextAllowedAt],
      );
      return slot - now;
    });

    if (waitMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  }
}
