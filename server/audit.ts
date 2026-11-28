import type { Pool, PoolClient } from "pg";

/** Autonomous work has no signed-in person, so its actor has no id and is named after the agent. */
type Actor = { id: number | null; email: string };
type Target = { type: string; id: string };

export async function recordAudit(
  db: Pool | PoolClient,
  action: string,
  detail: string,
  actor?: Actor,
  target?: Target
) {
  await db.query(`INSERT INTO audit_events(action,detail,actor_id,actor_email,target_type,target_id)
    VALUES ($1,$2,$3,$4,$5,$6)`, [action, detail, actor?.id ?? null, actor?.email ?? null, target?.type ?? null, target?.id ?? null]);
}

export function auditFilters(query: Record<string, unknown>) {
  const action = query.action;
  const before = query.before;
  const limit = query.limit === undefined ? 50 : Number(query.limit);
  if ((action !== undefined && (typeof action !== "string" || !/^[a-z][a-z0-9._-]{0,79}$/.test(action))) ||
      (before !== undefined && (typeof before !== "string" || !/^[1-9]\d{0,18}$/.test(before) || BigInt(before) > 9223372036854775807n)) ||
      !Number.isInteger(limit) || limit < 1 || limit > 100 ||
      (query.limit !== undefined && (typeof query.limit !== "string" || !/^[1-9]\d{0,2}$/.test(query.limit)))) {
    throw new Error("Invalid audit filters");
  }
  return { action: action as string | undefined, before: before as string | undefined, limit };
}
