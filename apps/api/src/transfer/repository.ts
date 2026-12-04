import type { PoolClient } from "pg";
import type { TransferStatus } from "./transfer-state";

export type TransferKind = "internal" | "payout";

export type Transfer = {
  id: string;
  kind: TransferKind;
  status: TransferStatus;
  fromAccountId: string;
  toAccountId: string | null;
  destination: unknown;
  currency: string;
  amount: string;
  providerRef: string | null;
  failureReason: string | null;
  requestedBy: string;
  createdAt: Date;
  updatedAt: Date;
};

export type CreateTransferInput = {
  kind: TransferKind;
  status: TransferStatus;
  fromAccountId: string;
  toAccountId: string | null;
  destination: unknown;
  currency: string;
  amount: bigint;
  requestedBy: string;
};

const COLUMNS = `id,
  kind,
  status,
  from_account_id AS "fromAccountId",
  to_account_id AS "toAccountId",
  destination,
  currency,
  amount::text AS amount,
  provider_ref AS "providerRef",
  failure_reason AS "failureReason",
  requested_by AS "requestedBy",
  created_at AS "createdAt",
  updated_at AS "updatedAt"`;

export async function insertTransfer(
  client: PoolClient,
  input: CreateTransferInput,
): Promise<Transfer> {
  const { rows } = await client.query<Transfer>(
    `INSERT INTO transfers (kind, status, from_account_id, to_account_id, destination, currency, amount, requested_by)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8)
     RETURNING ${COLUMNS}`,
    [
      input.kind,
      input.status,
      input.fromAccountId,
      input.toAccountId,
      input.destination == null ? null : JSON.stringify(input.destination),
      input.currency,
      input.amount.toString(),
      input.requestedBy,
    ],
  );

  const transfer = rows[0];
  if (!transfer) {
    throw new Error("Failed to create transfer");
  }

  return transfer;
}

export async function lockTransfer(
  client: PoolClient,
  id: string,
): Promise<Transfer | undefined> {
  const { rows } = await client.query<Transfer>(
    `SELECT ${COLUMNS} FROM transfers WHERE id = $1 FOR UPDATE`,
    [id],
  );

  return rows[0];
}

export async function updateStatus(
  client: PoolClient,
  id: string,
  from: TransferStatus,
  to: TransferStatus,
  extra: { providerRef?: string; failureReason?: string } = {},
): Promise<Transfer> {
  const { rows } = await client.query<Transfer>(
    `UPDATE transfers
     SET status = $3,
         provider_ref = COALESCE($4, provider_ref),
         failure_reason = COALESCE($5, failure_reason),
         updated_at = now()
     WHERE id = $1 AND status = $2
     RETURNING ${COLUMNS}`,
    [id, from, to, extra.providerRef ?? null, extra.failureReason ?? null],
  );

  const updated = rows[0];
  if (!updated) {
    throw new Error(`status of transfer ${id} changed underneath us`);
  }

  return updated;
}

export async function insertEvent(
  client: PoolClient,
  event: {
    transferId: string;
    from: TransferStatus | null;
    to: TransferStatus;
    reason?: string;
  },
): Promise<void> {
  await client.query(
    `INSERT INTO transfer_events (transfer_id, from_status, to_status, reason)
     VALUES ($1, $2, $3, $4)`,
    [event.transferId, event.from, event.to, event.reason ?? null],
  );
}
