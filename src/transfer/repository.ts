import type { PoolClient } from "pg";

export type Transfer = {
  id: string;
  fromAccountId: string;
  toAccountId: string;
  currency: string;
  amount: string;
  requestedBy: string;
  createdAt: Date;
};

export type CreateTransferInput = {
  fromAccountId: string;
  toAccountId: string;
  currency: string;
  amount: bigint;
  requestedBy: string;
};

const COLUMNS = `id, from_account_id AS "fromAccountId", to_account_id AS "toAccountId", currency, amount::text AS amount, requested_by AS "requestedBy", created_at AS "createdAt"`;

export async function insertTransfer(
  client: PoolClient,
  input: CreateTransferInput,
): Promise<Transfer> {
  const { rows } = await client.query<Transfer>(
    `INSERT INTO transfers (from_account_id, to_account_id, currency, amount, requested_by)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING ${COLUMNS}`,
    [
      input.fromAccountId,
      input.toAccountId,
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
