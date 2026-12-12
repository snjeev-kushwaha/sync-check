import type { Queryable } from "./types.js";

export class ProcessedEventRepository {
  constructor(private readonly db: Queryable) {}

  async tryInsert(eventId: string): Promise<boolean> {
    const existing = await this.db.query(
      "SELECT 1 FROM processed_events WHERE event_id = $1",
      [eventId],
    );
    if ((existing.rowCount ?? 0) !== 0) {
      return false;
    }

    const result = await this.db.query(
      `INSERT INTO processed_events (event_id)
       VALUES ($1)
       ON CONFLICT (event_id) DO NOTHING
       RETURNING event_id`,
      [eventId],
    );
    return result.rows.length === 1;
  }
}
