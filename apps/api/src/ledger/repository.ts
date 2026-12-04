import type { PoolClient } from "pg";

export type Posting = {
  ledgerAccountId: string;
  currency: string;
  amount: bigint;
};

export type NewEntry = {
  description: string;
  externalRef?: string;
  postings: Posting[];
};

export async function createLedgerAccount(
  client: PoolClient,
  input: {
    accountId: string;
    purpose: "available" | "held";
    currency: string;
  },
): Promise<string> {
  const { rows } = await client.query<{ id: string }>(
    `INSERT INTO ledger_accounts (kind, account_id, purpose, currency)
     VALUES ('customer', $1, $2, $3)
     RETURNING id`,
    [input.accountId, input.purpose, input.currency],
  );
  const row = rows[0];
  if (!row) {
    throw new Error("Failed to create ledger account: no row returned");
  }
  return row.id;
}

export async function ledgerAccountFor(
  client: PoolClient,
  accountId: string,
  purpose: "available" | "held" = "available",
): Promise<{ id: string; currency: string } | undefined> {
  const { rows } = await client.query<{ id: string; currency: string }>(
    `SELECT id, currency
     FROM ledger_accounts
     WHERE account_id = $1 AND purpose = $2`,
    [accountId, purpose],
  );
  return rows[0];
}

export async function systemAccount(
  client: PoolClient,
  code: string,
): Promise<string> {
  // e.g. 'world:CAD'
  const { rows } = await client.query<{ id: string }>(
    `SELECT id FROM ledger_accounts WHERE code = $1`,
    [code],
  );
  if (!rows[0]) throw new Error(`unknown system account ${code}`);
  return rows[0].id;
}

export async function postEntry(
  client: PoolClient,
  entry: NewEntry,
): Promise<string> {
  if (entry.postings.length < 2)
    throw new Error("an entry needs at least 2 postings");
  const sums = new Map<string, bigint>();
  for (const p of entry.postings) {
    if (p.amount === 0n) throw new Error("posting amount cannot be zero");
    sums.set(p.currency, (sums.get(p.currency) ?? 0n) + p.amount);
  }
  for (const [cur, s] of sums)
    if (s !== 0n) throw new Error(`${cur} postings sum to ${s}, not 0`);

  const { rows } = await client.query<{ id: string }>(
    `INSERT INTO journal_entries (description, external_ref) VALUES ($1, $2) RETURNING id`,
    [entry.description, entry.externalRef ?? null],
  );
  const entryRow = rows[0];
  if (!entryRow) {
    throw new Error("Failed to create journal entry: no row returned");
  }
  const entryId = entryRow.id;

  for (const p of entry.postings) {
    await client.query(
      `INSERT INTO postings (entry_id, ledger_account_id, currency, amount) VALUES ($1, $2, $3, $4)`,
      [entryId, p.ledgerAccountId, p.currency, p.amount.toString()],
    );
  }
  return entryId;
}

export async function balanceOf(
  client: PoolClient,
  ledgerAccountId: string,
): Promise<bigint> {
  const { rows } = await client.query<{ balance: string }>(
    `SELECT COALESCE(sum(amount), 0)::text AS balance FROM postings WHERE ledger_account_id = $1`,
    [ledgerAccountId],
  );
  const row = rows[0];
  return BigInt(row?.balance ?? "0");
}

export async function entriesFor(
  client: PoolClient,
  ledgerAccountId: string,
  limit: number,
  cursor?: { ts: string; id: string },
) {
  const params: unknown[] = [ledgerAccountId];
  let where = "p.ledger_account_id = $1";
  if (cursor) {
    params.push(cursor.ts, cursor.id);
    where += " AND (p.created_at, p.id) < ($2::timestamptz, $3::uuid)";
  }
  params.push(limit + 1);
  const { rows } = await client.query(
    `SELECT p.id, p.amount::text AS amount, p.currency, p.created_at::text AS created_at, e.description, e.id AS entry_id
       FROM postings p JOIN journal_entries e ON e.id = p.entry_id
      WHERE ${where}
      ORDER BY p.created_at DESC, p.id DESC
      LIMIT $${params.length}`,
    params,
  );
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  return {
    rows: page,
    next: hasMore
      ? { ts: page[page.length - 1].created_at, id: page[page.length - 1].id }
      : null,
  };
}
