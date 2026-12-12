import type { Queryable } from "./types.js";

export async function insertMany(
  db: Queryable,
  statement: string,
  rows: unknown[][],
  suffix = "",
): Promise<void> {
  if (rows.length === 0) {
    return;
  }
  const values: unknown[] = [];
  const valueGroups = rows.map((row) => {
    const placeholders = row.map((value) => {
      values.push(value);
      return `$${values.length}`;
    });
    return `(${placeholders.join(", ")})`;
  });
  await db.query(
    `${statement} VALUES ${valueGroups.join(", ")} ${suffix}`,
    values,
  );
}

export function cryptoRandomId(): string {
  return globalThis.crypto.randomUUID();
}
