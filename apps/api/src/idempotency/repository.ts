import type { Pool, PoolClient } from "pg";
import { pool } from "../utils/db";
import { ConflictError, UnprocessableError } from "../utils/error";

type Db = Pool | PoolClient;

export type IdempotencyStatus = "in_progress" | "completed";

export type Idem = {
  key: string;
  hash: string;
};

export type StoredResponse = {
  status: number;
  body: unknown;
};

export type IdempotencyKey = {
  requestHash: string;
  status: IdempotencyStatus;
  responseStatus: number | null;
  responseBody: unknown;
};

export type ClaimKeyResult =
  | { kind: "claimed" }
  | { kind: "replay"; response: StoredResponse };

const COLUMNS = `request_hash AS "requestHash", status, response_status AS "responseStatus", response_body AS "responseBody"`;

export async function findLiveKey(
  db: Db,
  userId: string,
  key: string,
): Promise<IdempotencyKey | undefined> {
  const { rows } = await db.query<IdempotencyKey>(
    `SELECT ${COLUMNS}
     FROM idempotency_keys
     WHERE user_id = $1 AND key = $2 AND expires_at > now()`,
    [userId, key],
  );

  return rows[0];
}

export function replayOrThrow(
  row: IdempotencyKey,
  hash: string,
): StoredResponse {
  if (row.requestHash !== hash) {
    throw new UnprocessableError(
      "Idempotency-Key was already used with a different request",
    );
  }

  if (row.status !== "completed") {
    throw new ConflictError(
      "a request with this Idempotency-Key is still in progress",
    );
  }

  if (row.responseStatus === null) {
    throw new Error("Completed idempotency key is missing responseStatus");
  }

  return { status: row.responseStatus, body: row.responseBody };
}

export async function claimKey(
  client: PoolClient,
  userId: string,
  idem: Idem,
): Promise<ClaimKeyResult> {
  const { rows } = await client.query(
    `INSERT INTO idempotency_keys (user_id, key, request_hash, expires_at)
     VALUES ($1, $2, $3, now() + interval '24 hours')
     ON CONFLICT (user_id, key) DO UPDATE
       SET request_hash = EXCLUDED.request_hash,
           status = 'in_progress',
           response_status = NULL,
           response_body = NULL,
           created_at = now(),
           expires_at = EXCLUDED.expires_at
       WHERE idempotency_keys.expires_at <= now()
     RETURNING 1`,
    [userId, idem.key, idem.hash],
  );

  if (rows.length === 1) {
    return { kind: "claimed" };
  }

  const existing = await findLiveKey(client, userId, idem.key);
  if (!existing) {
    throw new ConflictError("idempotency key expired mid-request; retry");
  }

  return { kind: "replay", response: replayOrThrow(existing, idem.hash) };
}

export async function completeKey(
  client: PoolClient,
  userId: string,
  key: string,
  response: StoredResponse,
): Promise<void> {
  await client.query(
    `UPDATE idempotency_keys
     SET status = 'completed',
         response_status = $3,
         response_body = $4::jsonb
     WHERE user_id = $1 AND key = $2`,
    [userId, key, response.status, JSON.stringify(response.body)],
  );
}

export async function pruneExpiredKeys(): Promise<number> {
  const { rowCount } = await pool.query(
    `DELETE FROM idempotency_keys WHERE expires_at <= now()`,
  );

  return rowCount ?? 0;
}
