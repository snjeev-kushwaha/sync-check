import type { Pool } from "pg";
import { withTransaction } from "../db/transaction.js";

export class SalesforceRateLimiter {
  constructor(private readonly pool: Pool) {}

  async reserve(requestsPerSecond: number): Promise<void> {
    if (!Number.isFinite(requestsPerSecond) || requestsPerSecond <= 0 || requestsPerSecond > 100) {
      throw new RangeError("requestsPerSecond must be between 1 and 100");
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
