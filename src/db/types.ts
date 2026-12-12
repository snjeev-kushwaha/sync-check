import type { Pool, PoolClient, QueryResult, QueryResultRow } from "pg";

export type DatabasePool = Pick<Pool, "connect" | "query">;

export interface Queryable {
  query<R extends QueryResultRow = any>(queryText: string, values?: readonly unknown[]): Promise<QueryResult<R>>;
}

export type TransactionClient = PoolClient & Queryable;
