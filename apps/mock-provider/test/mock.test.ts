import http from "node:http";
import type { AddressInfo } from "node:net";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import {
  verifySignature,
  SIGNATURE_HEADER,
  type ProviderEvent,
} from "@conduit/shared";
import { createApp } from "../src/app";
import type { Delivery } from "../src/webhooks";

const app = createApp();
const auth = { Authorization: "Bearer sk_test_dev_key" };
let got: { ev: ProviderEvent; valid: boolean }[] = [];
let failNext = 0;
let receiver: http.Server;
let url: string;

beforeAll(async () => {
  receiver = http.createServer((req, res) => {
    let raw = "";
    req
      .on("data", (c) => (raw += c))
      .on("end", () => {
        if (failNext > 0) {
          failNext--;
          res.writeHead(500).end();
          return;
        }
        got.push({
          ev: JSON.parse(raw),
          valid: verifySignature(
            "whsec_dev_secret",
            raw,
            req.headers[SIGNATURE_HEADER] as string,
          ),
        });
        res.writeHead(200).end();
      });
  });
  await new Promise<void>((r) => receiver.listen(0, r));
  url = `http://localhost:${(receiver.address() as AddressInfo).port}/hook`;
});
afterAll(async () => {
  await request(app).post("/_control/reset");
  await new Promise<void>((r) => receiver.close(() => r()));
});

beforeEach(async () => {
  got = [];
  failNext = 0;
  await request(app).post("/_control/reset");
  await request(app)
    .post("/_control/behaviour")
    .send({ webhookUrl: url, settleAfterMs: 50, webhookRetryBaseMs: 20 });
});

const create = (key: string, reference = "tr_1") =>
  request(app)
    .post("/v1/payouts")
    .set(auth)
    .set("Idempotency-Key", key)
    .send({
      amount: "4000",
      currency: "CAD",
      destination: { account: "123" },
      reference,
    });

const waitFor = async (pred: () => boolean, ms = 2000) => {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 10));
  }
};

it("happy path: processing then paid, signed", async () => {
  expect((await create("k1")).status).toBe(201);
  await waitFor(() => got.length === 2);
  expect(got.map((g) => g.ev.type)).toEqual([
    "payout.processing",
    "payout.paid",
  ]);
  expect(got.every((g) => g.valid)).toBe(true);
});

it("provider-side idempotency", async () => {
  const a = await create("k1");
  const b = await create("k1");
  expect(b.status).toBe(200);
  expect(b.body.id).toBe(a.body.id);
});

it("duplicates share an event id", async () => {
  await request(app).post("/_control/behaviour").send({ duplicateWebhooks: 2 });
  await create("k1");
  await waitFor(() => got.length === 6);
  expect(new Set(got.map((g) => g.ev.id)).size).toBe(2);
});

it("reorder: paid arrives before processing", async () => {
  await request(app).post("/_control/behaviour").send({ reorder: true });
  await create("k1");
  await waitFor(() => got.length === 2);
  expect(got.map((g) => g.ev.type)).toEqual([
    "payout.paid",
    "payout.processing",
  ]);
});

it("retries until the receiver answers 2xx", async () => {
  failNext = 2;
  await create("k1");
  await waitFor(() => got.length === 2);
  const res = await request(app).get("/_control/deliveries");
  expect((res.body as Delivery[]).filter((d) => d.result === 500)).toHaveLength(
    2,
  );
});

it("timeout after create: no response, but the payout exists", async () => {
  await request(app)
    .post("/_control/behaviour")
    .send({ timeoutRate: 1, timeoutMode: "after" });
  await expect(create("k1", "tr_lost").timeout(200)).rejects.toThrow();
  const found = await request(app)
    .get("/v1/payouts")
    .query({ reference: "tr_lost" })
    .set(auth);
  expect(found.body.data).toHaveLength(1);
});
