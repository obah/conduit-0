import { randomUUID } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import request from "supertest";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { ProviderPayout } from "@conduit/shared";
import { createApp } from "../src/app";
import { pool, withTransaction } from "../src/utils/db";
import {
  balanceOf,
  ledgerAccountFor,
  postEntry,
  systemAccount,
} from "../src/ledger/repository";
import { createPayout } from "../src/transfer/payouts";
import { InsufficientFundsError } from "../src/utils/error";
import { claimBatch, requeueDeadLetter } from "../src/outbox/repository";
import {
  defaultRelayOptions,
  type RelayOptions,
  runOnce,
} from "../src/outbox/relay";
import { fullJitterMs } from "../src/outbox/backoff";
import { RetryBudget } from "../src/outbox/retry-budget";
import {
  createProviderClient,
  type ProviderClient,
} from "../src/provider/client";

const app = createApp();
const dest = { bank: "RBC", accountNumber: "12345678" };

const opts = (over: Partial<RelayOptions> = {}): RelayOptions => ({
  ...defaultRelayOptions(),
  baseMs: 10,
  capMs: 50,
  rand: () => 0.5,
  ...over,
});

type MockBehaviour = {
  createFailRate: number;
  createFailStatus: 422 | 500 | 503;
  timeoutRate: number;
  timeoutMode: "before" | "after";
};

let behaviour: MockBehaviour = {
  createFailRate: 0,
  createFailStatus: 503,
  timeoutRate: 0,
  timeoutMode: "before",
};

const providerPayouts = new Map<string, ProviderPayout>();
const providerIdem = new Map<string, string>();
let mockServer: http.Server;
let testProvider: ProviderClient;

let base: {
  userId: string;
  fromAccountId: string;
  destination: Record<string, unknown>;
};
let a: string;

beforeAll(async () => {
  mockServer = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://localhost");

    if (req.method === "GET" && reqUrl.pathname === "/v1/payouts") {
      const ref = reqUrl.searchParams.get("reference");
      const all = [...providerPayouts.values()];
      const data = ref ? all.filter((p) => p.reference === ref) : all;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data }));
      return;
    }

    if (req.method === "POST" && reqUrl.pathname === "/v1/payouts") {
      let raw = "";
      req.on("data", (chunk) => {
        raw += chunk;
      });
      req.on("end", () => {
        const key = req.headers["idempotency-key"];
        const body = JSON.parse(raw) as {
          reference: string;
          amount: string;
          currency: string;
          destination: Record<string, unknown>;
        };

        const hang = behaviour.timeoutRate >= 1;
        if (hang && behaviour.timeoutMode === "before") return;

        if (typeof key === "string") {
          const existingId = providerIdem.get(key);
          if (existingId) {
            const existing = providerPayouts.get(existingId);
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify(existing));
            return;
          }
        }

        if (behaviour.createFailRate >= 1) {
          const code =
            behaviour.createFailStatus === 422
              ? "invalid_destination"
              : "provider_unavailable";
          res.writeHead(behaviour.createFailStatus, {
            "content-type": "application/json",
          });
          res.end(
            JSON.stringify({ error: { code, message: "simulated failure" } }),
          );
          return;
        }

        const now = new Date().toISOString();
        const payout: ProviderPayout = {
          id: `po_${randomUUID()}`,
          reference: body.reference,
          amount: body.amount,
          currency: body.currency,
          destination: body.destination,
          status: "processing",
          failure_code: null,
          created_at: now,
          updated_at: now,
        };
        providerPayouts.set(payout.id, payout);
        if (typeof key === "string") providerIdem.set(key, payout.id);

        if (hang) return;
        res.writeHead(201, { "content-type": "application/json" });
        res.end(JSON.stringify(payout));
      });
      return;
    }

    res.writeHead(404).end();
  });

  await new Promise<void>((r) => mockServer.listen(0, r));
  const { port } = mockServer.address() as AddressInfo;
  testProvider = createProviderClient({
    baseUrl: `http://127.0.0.1:${port}`,
    apiKey: "sk_test_dev_key",
    timeoutMs: 200,
  });
});

afterAll(async () => {
  await new Promise<void>((r) => mockServer.close(() => r()));
  await pool.end();
});

async function mockBehaviour(patch: Partial<MockBehaviour>) {
  behaviour = { ...behaviour, ...patch };
}

async function outboxFor(transferId: string) {
  const { rows } = await pool.query<{
    id: string;
    status: string;
    attempts: number;
    last_error: string | null;
  }>(
    `SELECT id::text AS id, status, attempts, last_error
     FROM outbox
     WHERE aggregate_id = $1`,
    [transferId],
  );
  return rows[0];
}

async function openDeadLetters() {
  const { rows } = await pool.query<{ id: string; outbox_id: string }>(
    `SELECT id::text AS id, outbox_id::text AS outbox_id
     FROM outbox_dead_letters
     WHERE resolved_at IS NULL
     ORDER BY id`,
  );
  return rows;
}

async function countOutbox(): Promise<number> {
  const { rows } = await pool.query<{ count: number }>(
    `SELECT count(*)::int AS count FROM outbox`,
  );
  return rows[0]?.count ?? 0;
}

async function getTransfer(id: string) {
  const { rows } = await pool.query<{ id: string; status: string }>(
    `SELECT id, status FROM transfers WHERE id = $1`,
    [id],
  );
  const row = rows[0];
  if (!row) throw new Error(`transfer ${id} not found`);
  return row;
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

async function providerPayoutsFor(
  transferId: string,
): Promise<ProviderPayout[]> {
  return [...providerPayouts.values()].filter(
    (p) => p.reference === transferId,
  );
}

beforeEach(async () => {
  behaviour = {
    createFailRate: 0,
    createFailStatus: 503,
    timeoutRate: 0,
    timeoutMode: "before",
  };
  providerPayouts.clear();
  providerIdem.clear();
  await pool.query("DELETE FROM outbox_dead_letters");
  await pool.query("DELETE FROM outbox");

  const signup = await request(app)
    .post("/api/auth/signup")
    .send({
      email: `outbox-${randomUUID()}@example.com`,
      password: "password123",
    })
    .expect(201);

  const userId = signup.body.user.id as string;
  const token = signup.body.accessToken as string;

  const customer = await request(app)
    .post("/api/customers")
    .set("Authorization", `Bearer ${token}`)
    .send({ name: "Owner", email: `cust-${randomUUID()}@example.com` })
    .expect(201);

  const account = await request(app)
    .post(`/api/accounts/${customer.body.id}`)
    .set("Authorization", `Bearer ${token}`)
    .send({ currency: "CAD" })
    .expect(201);

  a = account.body.id as string;
  base = { userId, fromAccountId: a, destination: dest };

  await withTransaction(async (client) => {
    const avail = await ledgerAccountFor(client, a, "available");
    if (!avail) throw new Error(`available ledger missing for ${a}`);
    const world = await systemAccount(client, "world:CAD");
    await postEntry(client, {
      description: "test funding",
      externalRef: `fund:${randomUUID()}`,
      postings: [
        { ledgerAccountId: world, currency: "CAD", amount: -10000n },
        { ledgerAccountId: avail.id, currency: "CAD", amount: 10000n },
      ],
    });
  });
});

describe("transactional outbox", () => {
  it("payout and intent commit together; a failed payout leaves no intent", async () => {
    const t = await createPayout({ ...base, amount: 4000n });
    expect(await outboxFor(t.id)).toMatchObject({
      status: "pending",
      attempts: 0,
    });
    await expect(createPayout({ ...base, amount: 99999n })).rejects.toThrow(
      InsufficientFundsError,
    );
    expect(await countOutbox()).toBe(1);
  });

  it("the orphan from c-orphan is now recovered: nothing runs until a worker starts", async () => {
    const t = await createPayout({ ...base, amount: 4000n });
    expect((await getTransfer(t.id)).status).toBe("pending");
    await runOnce("w1", opts(), 10, testProvider);
    expect((await getTransfer(t.id)).status).toBe("submitted");
    expect(await outboxFor(t.id)).toMatchObject({
      status: "done",
      attempts: 1,
    });
  });

  it("503 → stays pending with a later next_attempt_at, then succeeds", async () => {
    await mockBehaviour({ createFailRate: 1, createFailStatus: 503 });
    const t = await createPayout({ ...base, amount: 4000n });
    await runOnce("w1", opts(), 10, testProvider);
    const row = await outboxFor(t.id);
    expect(row?.status).toBe("pending");
    expect(row?.last_error).toBeTruthy();
    await mockBehaviour({ createFailRate: 0 });
    await pool.query(`UPDATE outbox SET next_attempt_at = now()`);
    await runOnce("w1", opts(), 10, testProvider);
    expect((await getTransfer(t.id)).status).toBe("submitted");
  });

  it("422 → transfer failed and the hold released", async () => {
    await mockBehaviour({ createFailRate: 1, createFailStatus: 422 });
    const t = await createPayout({ ...base, amount: 4000n });
    await runOnce("w1", opts(), 10, testProvider);
    expect((await getTransfer(t.id)).status).toBe("failed");
    expect(await available(a)).toBe(10000n);
    expect((await outboxFor(t.id))?.status).toBe("done");
  });

  it("response lost after create → retry gets the same provider payout, not a second one", async () => {
    await mockBehaviour({ timeoutRate: 1, timeoutMode: "after" });
    const t = await createPayout({ ...base, amount: 4000n });
    await runOnce("w1", opts(), 10, testProvider);
    await mockBehaviour({ timeoutRate: 0 });
    await pool.query(`UPDATE outbox SET next_attempt_at = now()`);
    await runOnce("w1", opts(), 10, testProvider);
    expect((await getTransfer(t.id)).status).toBe("submitted");
    expect(await providerPayoutsFor(t.id)).toHaveLength(1);
  });

  it("SKIP LOCKED: two workers claim disjoint rows", async () => {
    for (let i = 0; i < 20; i++) await createPayout({ ...base, amount: 100n });
    const [r1, r2] = await Promise.all([
      claimBatch(pool, "w1", 15),
      claimBatch(pool, "w2", 15),
    ]);
    const ids1 = new Set(r1.map((r) => r.id));
    expect(r2.some((r) => ids1.has(r.id))).toBe(false);
    expect(r1.length + r2.length).toBe(20);
  });

  it("expired lease is reclaimed by another worker", async () => {
    const t = await createPayout({ ...base, amount: 4000n });
    await claimBatch(pool, "dead-worker");
    expect(await claimBatch(pool, "w2")).toHaveLength(0);
    await pool.query(
      `UPDATE outbox SET locked_until = now() - interval '1 second'`,
    );
    await runOnce("w2", opts(), 10, testProvider);
    expect((await getTransfer(t.id)).status).toBe("submitted");
    expect((await outboxFor(t.id))?.attempts).toBe(2);
  });

  it("full jitter stays within [0, min(cap, base·2^(n-1)))", () => {
    for (let n = 1; n <= 20; n++) {
      expect(fullJitterMs(n, 1000, 60_000, () => 0)).toBe(0);
      expect(fullJitterMs(n, 1000, 60_000, () => 0.999999)).toBeLessThan(
        Math.min(60_000, 1000 * 2 ** (n - 1)),
      );
    }
  });

  it("budget: spends on retries, refills on first attempts and over time", () => {
    let t = 0;
    const b = new RetryBudget(2, 0.5, 0.1, () => t);
    expect(b.tryRetry()).toBe(true);
    expect(b.tryRetry()).toBe(true);
    expect(b.tryRetry()).toBe(false);
    b.onFirstAttempt();
    b.onFirstAttempt();
    expect(b.tryRetry()).toBe(true);
    t += 10_000;
    expect(b.tryRetry()).toBe(true);
  });

  it("dead-letters after maxAttempts; transfer stays pending with the hold", async () => {
    await mockBehaviour({ createFailRate: 1, createFailStatus: 503 });
    const t = await createPayout({ ...base, amount: 4000n });
    const o = opts({ maxAttempts: 3 });
    for (let i = 0; i < 3; i++) {
      await pool.query(`UPDATE outbox SET next_attempt_at = now()`);
      await runOnce("w1", o, 10, testProvider);
    }
    expect((await outboxFor(t.id))?.status).toBe("dead");
    expect(await openDeadLetters()).toHaveLength(1);
    expect((await getTransfer(t.id)).status).toBe("pending");
    expect(await held(a)).toBe(4000n);
  });

  it("budget exhausted → deferred, no provider call, attempt not counted", async () => {
    await mockBehaviour({ createFailRate: 1, createFailStatus: 503 });
    const t = await createPayout({ ...base, amount: 4000n });
    const o = opts({ budget: new RetryBudget(0, 0, 0) });
    await runOnce("w1", o, 10, testProvider);
    await pool.query(`UPDATE outbox SET next_attempt_at = now()`);
    const spy = vi.spyOn(testProvider, "createPayout");
    try {
      await runOnce("w1", o, 10, testProvider);
      expect(spy).not.toHaveBeenCalled();
      expect((await outboxFor(t.id))?.attempts).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });

  it("requeue resolves the dead letter and the payout goes through", async () => {
    await mockBehaviour({ createFailRate: 1, createFailStatus: 503 });
    const t = await createPayout({ ...base, amount: 4000n });
    const o = opts({ maxAttempts: 2 });
    for (let i = 0; i < 2; i++) {
      await pool.query(`UPDATE outbox SET next_attempt_at = now()`);
      await runOnce("w1", o, 10, testProvider);
    }

    const [dl] = await openDeadLetters();
    expect(dl).toBeDefined();

    await mockBehaviour({ createFailRate: 0 });
    await withTransaction((c) => requeueDeadLetter(c, dl!.id));
    await runOnce("w1", opts(), 10, testProvider);
    expect((await getTransfer(t.id)).status).toBe("submitted");
    expect(await openDeadLetters()).toHaveLength(0);
  });
});
