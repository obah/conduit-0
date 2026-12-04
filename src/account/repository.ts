import type { PoolClient } from "pg";
import { pool, withTransaction } from "../utils/db";
import { createLedgerAccount } from "../ledger/repository";
import {
  CreateAccountInput,
  ListAccountQuery,
  UpdateAccountInput,
} from "./schema";

type Status = "active" | "frozen" | "closed";

type Account = {
  id: string;
  customerId: string;
  ledgerAccountId: string | null;
  currency: string;
  status: Status;
  createdAt: Date;
  updatedAt: Date;
};

export type TransferAccount = {
  id: string;
  customerId: string;
  ledgerAccountId: string | null;
  currency: string;
  status: Status;
  ownerUserId: string | null;
};

type CloseResult =
  | { kind: "closed"; account: Account }
  | { kind: "not_found" }
  | { kind: "already_closed" };

const COLUMNS = `id, customer_id AS "customerId", ledger_account_id AS "ledgerAccountId", currency, status, created_at AS "createdAt", updated_at AS "updatedAt"`;

export async function create(
  customerId: string,
  input: CreateAccountInput,
): Promise<Account> {
  return withTransaction(async (client) => {
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO accounts (customer_id, currency)
       VALUES ($1, $2)
       RETURNING id`,
      [customerId, input.currency],
    );

    const accountId = inserted.rows[0]?.id;
    if (!accountId) {
      throw new Error("Failed to create account");
    }

    const availableLedgerId = await createLedgerAccount(client, {
      accountId,
      purpose: "available",
      currency: input.currency,
    });

    await createLedgerAccount(client, {
      accountId,
      purpose: "held",
      currency: input.currency,
    });

    const { rows } = await client.query<Account>(
      `UPDATE accounts
       SET ledger_account_id = $2
       WHERE id = $1
       RETURNING ${COLUMNS}`,
      [accountId, availableLedgerId],
    );

    const account = rows[0];
    if (!account) {
      throw new Error("Failed to create account");
    }

    return account;
  });
}

export async function findAccountsForTransfer(
  client: PoolClient,
  accountIds: [string, string],
): Promise<TransferAccount[]> {
  const { rows } = await client.query<TransferAccount>(
    `SELECT a.id,
            a.customer_id AS "customerId",
            a.ledger_account_id AS "ledgerAccountId",
            a.currency,
            a.status,
            c.owner_user_id AS "ownerUserId"
     FROM accounts a
     JOIN customers c ON c.id = a.customer_id
     WHERE a.id = ANY($1::uuid[]) AND c.deleted_at IS NULL
     ORDER BY a.id
     FOR UPDATE OF a`,
    [accountIds],
  );

  return rows;
}

export async function findAccountForUpdate(
  client: PoolClient,
  accountId: string,
): Promise<TransferAccount | undefined> {
  const { rows } = await client.query<TransferAccount>(
    `SELECT a.id,
            a.customer_id AS "customerId",
            a.ledger_account_id AS "ledgerAccountId",
            a.currency,
            a.status,
            c.owner_user_id AS "ownerUserId"
     FROM accounts a
     JOIN customers c ON c.id = a.customer_id
     WHERE a.id = $1 AND c.deleted_at IS NULL
     FOR UPDATE OF a`,
    [accountId],
  );

  return rows[0];
}

export async function list(query: ListAccountQuery): Promise<Account[]> {
  const { rows } = await pool.query<Account>(
    `SELECT ${COLUMNS} FROM accounts
        ORDER BY created_at, id
        LIMIT $1 OFFSET $2`,
    [query.limit, query.offset],
  );

  return rows;
}

export async function findById(id: string): Promise<Account | undefined> {
  const { rows } = await pool.query<Account>(
    `SELECT ${COLUMNS} FROM accounts 
        WHERE id = $1`,
    [id],
  );

  return rows[0];
}

export async function update(
  id: string,
  changes: UpdateAccountInput,
): Promise<Account | undefined> {
  const { rows } = await pool.query<Account>(
    `UPDATE accounts
         SET currency = COALESCE($2, name),
             updated_at = now()
         WHERE id = $1
         RETURNING ${COLUMNS}`,
    [id, changes.currency ?? null],
  );

  return rows[0];
}

export async function freeze(id: string): Promise<Account | undefined> {
  const { rows } = await pool.query<Account>(
    `UPDATE accounts
         SET status = 'frozen',
         updated_at = now(),
         WHERE id = $1
         RETURNING ${COLUMNS}`,
    [id],
  );

  return rows[0];
}

export async function close(id: string): Promise<CloseResult> {
  const { rows } = await pool.query<Account>(
    `UPDATE accounts
        SET status = 'closed', updated_at = now()
      WHERE id = $1 AND status <> 'closed'
      RETURNING ${COLUMNS}`,
    [id],
  );
  if (rows[0]) return { kind: "closed", account: rows[0] };

  const { rowCount } = await pool.query(
    "SELECT 1 FROM accounts WHERE id = $1",
    [id],
  );
  return rowCount ? { kind: "already_closed" } : { kind: "not_found" };
}
