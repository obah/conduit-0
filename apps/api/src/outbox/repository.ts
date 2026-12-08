import type { Pool, PoolClient } from "pg";

export type OutboxRow = {
  id: string;
  topic: string;
  aggregateId: string;
  payload: unknown;
  attempts: number;
};

type DeadLetterRow = OutboxRow & {
  lastError: string | null;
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
  delayMs: number,
): Promise<void> {
  await db.query(
    `UPDATE outbox
     SET locked_until = NULL,
         last_error = $3,
         next_attempt_at = now() + $4::int * interval '1 millisecond'
     WHERE id = $1 AND locked_by = $2 AND status = 'pending'`,
    [id, workerId, error.slice(0, 1000), Math.max(0, Math.round(delayMs))],
  );
}

// Budget said no: no call was made, so give the attempt back.
export async function defer(
  db: Pool,
  id: string,
  workerId: string,
  delayMs: number,
): Promise<void> {
  await db.query(
    `UPDATE outbox
     SET locked_until = NULL,
         attempts = GREATEST(0, attempts - 1),
         next_attempt_at = now() + $3::int * interval '1 millisecond'
     WHERE id = $1 AND locked_by = $2 AND status = 'pending'`,
    [id, workerId, Math.max(0, Math.round(delayMs))],
  );
}

export async function deadLetter(
  client: PoolClient,
  id: string,
  workerId: string,
  error: string,
): Promise<boolean> {
  const { rows } = await client.query<DeadLetterRow>(
    `UPDATE outbox o
     SET status = 'dead',
         locked_until = NULL,
         last_error = $3
     WHERE o.id = $1 AND o.locked_by = $2 AND o.status = 'pending'
     RETURNING ${COLUMNS}, o.last_error AS "lastError"`,
    [id, workerId, error.slice(0, 1000)],
  );

  const row = rows[0];
  if (!row) return false; // Lost the lease; whoever holds it now decides.

  await client.query(
    `INSERT INTO outbox_dead_letters (outbox_id, topic, aggregate_id, payload, attempts, last_error)
     VALUES ($1, $2, $3, $4::jsonb, $5, $6)`,
    [
      row.id,
      row.topic,
      row.aggregateId,
      JSON.stringify(row.payload),
      row.attempts,
      row.lastError,
    ],
  );
  return true;
}

export async function requeueDeadLetter(
  client: PoolClient,
  deadLetterId: string,
): Promise<void> {
  const { rows } = await client.query<{ outboxId: string }>(
    `UPDATE outbox_dead_letters
     SET resolved_at = now(),
         resolution = 'requeued'
     WHERE id = $1 AND resolved_at IS NULL
     RETURNING outbox_id::text AS "outboxId"`,
    [deadLetterId],
  );

  const row = rows[0];
  if (!row) {
    throw new Error("dead letter not found or already resolved");
  }

  await client.query(
    `UPDATE outbox
     SET status = 'pending',
         attempts = 0,
         next_attempt_at = now(),
         locked_until = NULL,
         locked_by = NULL,
         last_error = NULL
     WHERE id = $1 AND status = 'dead'`,
    [row.outboxId],
  );
}
