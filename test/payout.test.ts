import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { pool, withTransaction } from "../src/utils/db";
import {
  balanceOf,
  ledgerAccountFor,
  postEntry,
  systemAccount,
} from "../src/ledger/repository";
import {
  createPayout,
  failPayout,
  settlePayout,
  submitPayout,
} from "../src/transfer/payouts";
import {
  checkTransition,
  IllegalTransitionError,
  TRANSITIONS,
  type TransferStatus,
} from "../src/transfer/transfer-state";

const app = createApp();
const dest = { bank: "RBC", accountNumber: "12345678" };

let userId: string;
let token: string;
let a: string;
let b: string;

afterAll(() => pool.end());

async function createAccount(authToken: string, currency: string) {
  const customer = await request(app)
    .post("/api/customers")
    .set("Authorization", `Bearer ${authToken}`)
    .send({ name: "Owner", email: `cust-${randomUUID()}@example.com` })
    .expect(201);

  const account = await request(app)
    .post(`/api/accounts/${customer.body.id}`)
    .set("Authorization", `Bearer ${authToken}`)
    .send({ currency })
    .expect(201);

  return account.body.id as string;
}

async function fundAccount(
  accountId: string,
  currency: string,
  amount: bigint,
) {
  await withTransaction(async (client) => {
    const avail = await ledgerAccountFor(client, accountId, "available");
    if (!avail) throw new Error(`available ledger missing for ${accountId}`);
    const world = await systemAccount(client, `world:${currency}`);
    await postEntry(client, {
      description: "test funding",
      externalRef: `fund:${randomUUID()}`,
      postings: [
        { ledgerAccountId: world, currency, amount: -amount },
        { ledgerAccountId: avail.id, currency, amount },
      ],
    });
  });
}

async function balanceFor(
  accountId: string,
  purpose: "available" | "held",
): Promise<bigint> {
  return withTransaction(async (client) => {
    const ledger = await ledgerAccountFor(client, accountId, purpose);
    if (!ledger) throw new Error(`${purpose} ledger missing for ${accountId}`);
    return balanceOf(client, ledger.id);
  });
}

const available = (accountId: string) => balanceFor(accountId, "available");
const held = (accountId: string) => balanceFor(accountId, "held");

async function eventStatuses(transferId: string): Promise<string[]> {
  const { rows } = await pool.query<{ to_status: string }>(
    `SELECT to_status FROM transfer_events WHERE transfer_id = $1 ORDER BY id`,
    [transferId],
  );
  return rows.map((r) => r.to_status);
}

async function countEntries(externalRef: string): Promise<number> {
  const { rows } = await pool.query<{ count: number }>(
    `SELECT count(*)::int AS count FROM journal_entries WHERE external_ref = $1`,
    [externalRef],
  );
  return rows[0]?.count ?? 0;
}

function postTransfer(
  idemKey: string,
  body: { fromAccountId: string; toAccountId: string; amount: string },
) {
  return request(app)
    .post("/api/transfers")
    .set("Authorization", `Bearer ${token}`)
    .set("Idempotency-Key", idemKey)
    .send(body);
}

describe("transfer state machine & payouts", () => {
  it("every from→to pair matches the table", () => {
    const all: TransferStatus[] = ["pending", "submitted", "settled", "failed"];
    for (const from of all) {
      for (const to of all) {
        const legal = from === to || TRANSITIONS[from].includes(to);
        if (legal) {
          expect(() => checkTransition(from, to)).not.toThrow();
        } else {
          expect(() => checkTransition(from, to)).toThrow(
            IllegalTransitionError,
          );
        }
      }
    }
  });

  describe("payout lifecycle", () => {
    beforeEach(async () => {
      const signup = await request(app)
        .post("/api/auth/signup")
        .send({
          email: `payout-${randomUUID()}@example.com`,
          password: "password123",
        })
        .expect(201);

      userId = signup.body.user.id as string;
      token = signup.body.accessToken as string;
      a = await createAccount(token, "CAD");
      b = await createAccount(token, "CAD");
      await fundAccount(a, "CAD", 10000n);
    });

    it("create → hold", async () => {
      const t = await createPayout({
        userId,
        fromAccountId: a,
        amount: 4000n,
        destination: dest,
      });
      expect(t.status).toBe("pending");
      expect(await available(a)).toBe(6000n);
      expect(await held(a)).toBe(4000n);
    });

    it("happy path: submit → settle", async () => {
      const t = await createPayout({
        userId,
        fromAccountId: a,
        amount: 4000n,
        destination: dest,
      });
      await submitPayout(t.id, `prov_${randomUUID()}`);
      expect(await held(a)).toBe(4000n);
      await settlePayout(t.id);
      expect(await available(a)).toBe(6000n);
      expect(await held(a)).toBe(0n);
      expect(await eventStatuses(t.id)).toEqual([
        "pending",
        "submitted",
        "settled",
      ]);
    });

    it.each(["pending", "submitted"] as const)(
      "fail from %s releases the hold",
      async (state) => {
        const t = await createPayout({
          userId,
          fromAccountId: a,
          amount: 4000n,
          destination: dest,
        });
        if (state === "submitted") {
          await submitPayout(t.id, `prov_${randomUUID()}`);
        }
        await failPayout(t.id, "bank rejected");
        expect(await available(a)).toBe(10000n);
        expect(await held(a)).toBe(0n);
      },
    );

    it("illegal transitions change nothing", async () => {
      const t = await createPayout({
        userId,
        fromAccountId: a,
        amount: 4000n,
        destination: dest,
      });
      await expect(settlePayout(t.id)).rejects.toThrow(IllegalTransitionError);
      await submitPayout(t.id, `prov_${randomUUID()}`);
      await settlePayout(t.id);
      await expect(failPayout(t.id, "late")).rejects.toThrow(
        IllegalTransitionError,
      );
      expect(await held(a)).toBe(0n);
      expect(await eventStatuses(t.id)).toEqual([
        "pending",
        "submitted",
        "settled",
      ]);
    });

    it("repeating a transition is a no-op", async () => {
      const t = await createPayout({
        userId,
        fromAccountId: a,
        amount: 4000n,
        destination: dest,
      });
      await submitPayout(t.id, `prov_${randomUUID()}`);
      await settlePayout(t.id);
      const again = await settlePayout(t.id);
      expect(again.changed).toBe(false);
      expect(await countEntries(`transfer:${t.id}:settle`)).toBe(1);
    });

    it("concurrent settle and fail: exactly one wins", async () => {
      const t = await createPayout({
        userId,
        fromAccountId: a,
        amount: 4000n,
        destination: dest,
      });
      await submitPayout(t.id, `prov_${randomUUID()}`);
      const rs = await Promise.allSettled([
        settlePayout(t.id),
        failPayout(t.id, "race"),
      ]);
      expect(rs.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect(await held(a)).toBe(0n);
      const avail = await available(a);
      expect([6000n, 10000n]).toContain(avail);
    });

    it("held funds can't be spent twice", async () => {
      await createPayout({
        userId,
        fromAccountId: a,
        amount: 8000n,
        destination: dest,
      });
      const r = await postTransfer(randomUUID(), {
        fromAccountId: a,
        toAccountId: b,
        amount: "5000",
      });
      expect(r.status).toBe(422);
    });
  });
});
