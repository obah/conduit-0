import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, describe, it, expect } from "vitest";
import { createApp } from "../src/app";
import { pool, withTransaction } from "../src/utils/db";
import { balanceOf, postEntry, systemAccount } from "../src/ledger/repository";

const app = createApp();

afterAll(() => pool.end());

async function createUserAndAccount(currency: string) {
  const email = `user-${randomUUID()}@example.com`;
  const signup = await request(app)
    .post("/api/auth/signup")
    .send({ email, password: "password123" })
    .expect(201);

  const token: string = signup.body.accessToken;

  const customer = await request(app)
    .post("/api/customers")
    .set("Authorization", `Bearer ${token}`)
    .send({ name: "Owner", email: `cust-${randomUUID()}@example.com` })
    .expect(201);

  const account = await request(app)
    .post(`/api/accounts/${customer.body.id}`)
    .set("Authorization", `Bearer ${token}`)
    .send({ currency })
    .expect(201);

  return {
    token,
    accountId: account.body.id as string,
    ledgerAccountId: account.body.ledgerAccountId as string,
  };
}

async function fundLedgerAccount(
  ledgerAccountId: string,
  currency: string,
  amount: bigint,
) {
  await withTransaction(async (client) => {
    const world = await systemAccount(client, `world:${currency}`);
    await postEntry(client, {
      description: "test funding",
      externalRef: `fund:${randomUUID()}`,
      postings: [
        { ledgerAccountId: world, currency, amount: -amount },
        { ledgerAccountId, currency, amount },
      ],
    });
  });
}

async function getBalance(ledgerAccountId: string): Promise<bigint> {
  return withTransaction((client) => balanceOf(client, ledgerAccountId));
}

describe("transfers & idempotency", () => {
  it("rejects missing or malformed Idempotency-Key with 400", async () => {
    const from = await createUserAndAccount("CAD");
    const to = await createUserAndAccount("CAD");

    await request(app)
      .post("/api/transfers")
      .set("Authorization", `Bearer ${from.token}`)
      .send({
        fromAccountId: from.accountId,
        toAccountId: to.accountId,
        amount: "100",
      })
      .expect(400);

    await request(app)
      .post("/api/transfers")
      .set("Authorization", `Bearer ${from.token}`)
      .set("Idempotency-Key", "short")
      .send({
        fromAccountId: from.accountId,
        toAccountId: to.accountId,
        amount: "100",
      })
      .expect(400);
  });

  it("transfers funds once and replays the exact 201 response on retry", async () => {
    const from = await createUserAndAccount("CAD");
    const to = await createUserAndAccount("CAD");
    await fundLedgerAccount(from.ledgerAccountId, "CAD", 5000n);

    const idemKey = randomUUID();
    const payload = {
      fromAccountId: from.accountId,
      toAccountId: to.accountId,
      amount: "1500",
    };

    const first = await request(app)
      .post("/api/transfers")
      .set("Authorization", `Bearer ${from.token}`)
      .set("Idempotency-Key", idemKey)
      .send(payload)
      .expect(201);

    expect(first.headers["idempotent-replayed"]).toBeUndefined();
    expect(first.body.amount).toBe("1500");

    const replay = await request(app)
      .post("/api/transfers")
      .set("Authorization", `Bearer ${from.token}`)
      .set("Idempotency-Key", idemKey)
      .send(payload)
      .expect(201);

    expect(replay.headers["idempotent-replayed"]).toBe("true");
    expect(replay.body.id).toBe(first.body.id);

    expect(await getBalance(from.ledgerAccountId)).toBe(3500n);
    expect(await getBalance(to.ledgerAccountId)).toBe(1500n);
  });

  it("rejects reusing an Idempotency-Key with a different payload with 422", async () => {
    const from = await createUserAndAccount("CAD");
    const to = await createUserAndAccount("CAD");
    await fundLedgerAccount(from.ledgerAccountId, "CAD", 5000n);

    const idemKey = randomUUID();

    await request(app)
      .post("/api/transfers")
      .set("Authorization", `Bearer ${from.token}`)
      .set("Idempotency-Key", idemKey)
      .send({
        fromAccountId: from.accountId,
        toAccountId: to.accountId,
        amount: "1000",
      })
      .expect(201);

    await request(app)
      .post("/api/transfers")
      .set("Authorization", `Bearer ${from.token}`)
      .set("Idempotency-Key", idemKey)
      .send({
        fromAccountId: from.accountId,
        toAccountId: to.accountId,
        amount: "2000",
      })
      .expect(422);
  });

  it("rolls back the idempotency key on insufficient funds so retry works after funding", async () => {
    const from = await createUserAndAccount("CAD");
    const to = await createUserAndAccount("CAD");
    const idemKey = randomUUID();
    const payload = {
      fromAccountId: from.accountId,
      toAccountId: to.accountId,
      amount: "1000",
    };

    await request(app)
      .post("/api/transfers")
      .set("Authorization", `Bearer ${from.token}`)
      .set("Idempotency-Key", idemKey)
      .send(payload)
      .expect(422);

    await fundLedgerAccount(from.ledgerAccountId, "CAD", 1000n);

    const succeeded = await request(app)
      .post("/api/transfers")
      .set("Authorization", `Bearer ${from.token}`)
      .set("Idempotency-Key", idemKey)
      .send(payload)
      .expect(201);

    expect(succeeded.body.amount).toBe("1000");
    expect(await getBalance(from.ledgerAccountId)).toBe(0n);
    expect(await getBalance(to.ledgerAccountId)).toBe(1000n);
  });

  it("rejects transferring from another user's account with 404", async () => {
    const owner = await createUserAndAccount("CAD");
    const attacker = await createUserAndAccount("CAD");
    await fundLedgerAccount(owner.ledgerAccountId, "CAD", 5000n);

    await request(app)
      .post("/api/transfers")
      .set("Authorization", `Bearer ${attacker.token}`)
      .set("Idempotency-Key", randomUUID())
      .send({
        fromAccountId: owner.accountId,
        toAccountId: attacker.accountId,
        amount: "1000",
      })
      .expect(404);
  });
});
