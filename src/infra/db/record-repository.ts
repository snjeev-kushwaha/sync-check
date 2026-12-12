import type { Queryable, TransactionClient } from "./types.js";
import type { RecordRow, RecordType } from "./models.js";

export class RecordRepository {
  constructor(private readonly db: Queryable) {}

  async findById(id: string): Promise<RecordRow | null> {
    const result = await this.db.query<RecordRow>(
      "SELECT * FROM records WHERE id = $1",
      [id],
    );
    return result.rows[0] ?? null;
  }

  async findBySfId(sfId: string): Promise<RecordRow | null> {
    const result = await this.db.query<RecordRow>(
      "SELECT * FROM records WHERE sf_id = $1",
      [sfId],
    );
    return result.rows[0] ?? null;
  }

  async findByExternalId(portalExternalId: string): Promise<RecordRow | null> {
    const result = await this.db.query<RecordRow>(
      "SELECT * FROM records WHERE portal_external_id = $1",
      [portalExternalId],
    );
    return result.rows[0] ?? null;
  }

  async lockBySalesforceId(client: TransactionClient, sfId: string): Promise<RecordRow | null> {
    const result = await client.query<RecordRow>(
      "SELECT * FROM records WHERE sf_id = $1 FOR UPDATE",
      [sfId],
    );
    return result.rows[0] ?? null;
  }

  async lockByExternalId(client: TransactionClient, externalId: string): Promise<RecordRow | null> {
    const result = await client.query<RecordRow>(
      "SELECT * FROM records WHERE portal_external_id = $1 FOR UPDATE",
      [externalId],
    );
    return result.rows[0] ?? null;
  }

  async create(record: {
    id: string;
    type: RecordType;
    sfId?: string;
    portalExternalId?: string;
    initialSyncPending?: boolean;
  }): Promise<RecordRow> {
    const result = await this.db.query<RecordRow>(
      `INSERT INTO records (id, sf_id, portal_external_id, type, initial_sync_pending)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING *`,
      [
        record.id,
        record.sfId ?? null,
        record.portalExternalId ?? null,
        record.type,
        record.initialSyncPending ?? false,
      ],
    );
    return result.rows[0];
  }

  async bindSalesforceId(recordId: string, sfId: string): Promise<RecordRow | null> {
    const result = await this.db.query<RecordRow>(
      `UPDATE records
       SET sf_id = $2
       WHERE id = $1
       RETURNING *`,
      [recordId, sfId],
    );
    return result.rows[0] ?? null;
  }

  async lockById(client: TransactionClient, id: string): Promise<RecordRow | null> {
    const result = await client.query<RecordRow>(
      "SELECT * FROM records WHERE id = $1 FOR UPDATE",
      [id],
    );
    return result.rows[0] ?? null;
  }

  async findPendingInitialSync(): Promise<RecordRow | null> {
    const result = await this.db.query<RecordRow>(
      `SELECT * FROM records
       WHERE initial_sync_pending = true
       ORDER BY created_at, id
       LIMIT 1`,
    );
    return result.rows[0] ?? null;
  }

  async completeInitialSync(client: TransactionClient, recordId: string): Promise<void> {
    await client.query(
      "UPDATE records SET initial_sync_pending = false, initial_sync_error = NULL WHERE id = $1",
      [recordId],
    );
  }

  async failInitialSync(client: TransactionClient, recordId: string, reason: string): Promise<void> {
    await client.query(
      `UPDATE records
       SET initial_sync_pending = false, initial_sync_error = $2
       WHERE id = $1`,
      [recordId, reason],
    );
  }

  async listContactCustomer(recordId: string): Promise<{ value: string | null } | null> {
    const result = await this.db.query<{ value: string | null }>(
      `SELECT fs.value
       FROM records r
       LEFT JOIN field_state fs
         ON fs.record_id = r.id AND fs.field = 'customer'
       WHERE r.id = $1 AND r.type = 'Contact'`,
      [recordId],
    );
    return result.rows[0] ?? null;
  }

  async findCustomerSalesforceId(customerReference: string): Promise<string | null> {
    const result = await this.db.query<{ sf_id: string | null }>(
      `SELECT sf_id FROM records
       WHERE type = 'Customer'
         AND (id = $1 OR sf_id = $1 OR portal_external_id = $1)
       LIMIT 1`,
      [customerReference],
    );
    return result.rows[0]?.sf_id ?? null;
  }

  async findReadyParentCustomer(recordId: string): Promise<string | null> {
    const result = await this.db.query<{ sf_id: string | null }>(
      `SELECT customer.sf_id
       FROM records contact
       LEFT JOIN field_state relation
         ON relation.record_id = contact.id AND relation.field = 'customer'
       LEFT JOIN records customer
         ON customer.id = relation.value
         OR customer.sf_id = relation.value
         OR customer.portal_external_id = relation.value
       WHERE contact.id = $1 AND contact.type = 'Contact'
       LIMIT 1`,
      [recordId],
    );
    return result.rows[0]?.sf_id ?? null;
  }
}
