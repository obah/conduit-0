import type { Pool, PoolClient } from "pg";

export type OutboxRow = {
  id: string;
  topic: string;
  aggregateId: string;
  payload: unknown;
  attempts: number;
};

const COLUMNS = `o.id::text AS id, o.topic, o.aggregate_id AS "aggregateId", o.payload, o.attempts`;

export async function enqueue(
  client: PoolClient,
  topic: string,
  aggregateId: string,
  payload: unknown,
): Promise<void> {
  await client.query(
    `INSERT INTO outbox (topic, aggregate_id, payload)
     VALUES ($1, $2, $3::jsonb)`,
    [topic, aggregateId, JSON.stringify(payload)],
  );
}

export async function claimBatch(
  db: Pool,
  workerId: string,
  limit = 10,
  leaseSec = 30,
): Promise<OutboxRow[]> {
  const { rows } = await db.query<OutboxRow>(
    `WITH due AS (
       SELECT id FROM outbox
        WHERE status = 'pending'
          AND next_attempt_at <= now()
          AND (locked_until IS NULL OR locked_until < now())
        ORDER BY next_attempt_at, id
        LIMIT $2
        FOR UPDATE SKIP LOCKED
     )
     UPDATE outbox o
        SET locked_until = now() + make_interval(secs => $3),
            locked_by = $1,
            attempts = o.attempts + 1
       FROM due
      WHERE o.id = due.id
     RETURNING ${COLUMNS}`,
    [workerId, limit, leaseSec],
  );
  return rows;
}

export async function markDone(
  client: PoolClient,
  id: string,
  workerId: string,
): Promise<void> {
  await client.query(
    `UPDATE outbox
     SET status = 'done',
         processed_at = now(),
         locked_until = NULL,
         last_error = NULL
     WHERE id = $1 AND locked_by = $2`,
    [id, workerId],
  );
}

export async function release(
  db: Pool,
  id: string,
  workerId: string,
  error: string,
  delaySec: number,
): Promise<void> {
  await db.query(
    `UPDATE outbox
     SET locked_until = NULL,
         last_error = $3,
         next_attempt_at = now() + make_interval(secs => $4)
     WHERE id = $1 AND locked_by = $2 AND status = 'pending'`,
    [id, workerId, error.slice(0, 1000), delaySec],
  );
}
