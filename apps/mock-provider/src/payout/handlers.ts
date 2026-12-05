import { createHash, randomUUID } from "node:crypto";
import type { Request, Response } from "express";
import { z } from "zod";
import type { ProviderPayout } from "@conduit/shared";
import { getBehaviour, chance } from "../behaviour";
import { emit, later, makeEvent } from "../webhooks";
import { err, sleep } from "../utils";
import { payouts, idempotency } from "../store";

const createBody = z.object({
  amount: z.string().regex(/^[1-9]\d{0,17}$/),
  currency: z.string().length(3),
  destination: z.record(z.string(), z.unknown()),
  reference: z.string().min(1).max(100),
});

function scheduleLifecycle(p: ProviderPayout) {
  const b = getBehaviour();
  const final =
    b.outcome === "random"
      ? chance(b.failRate)
        ? "failed"
        : "paid"
      : b.outcome;

  emit(
    makeEvent("payout.processing", p),
    b.reorder ? b.settleAfterMs + 500 : Math.min(100, Math.floor(b.settleAfterMs / 2)),
  );

  later(b.settleAfterMs, () => {
    p.status = final;
    p.failure_code = final === "failed" ? "account_closed" : null;
    p.updated_at = new Date().toISOString();
    emit(makeEvent(final === "paid" ? "payout.paid" : "payout.failed", p), 0);
  });
}

export async function makePayout(req: Request, res: Response): Promise<void> {
  const b = getBehaviour();
  const key = req.get("Idempotency-Key");

  if (!key) {
    res
      .status(400)
      .json(
        err("idempotency_key_required", "Idempotency-Key header is required"),
      );
    return;
  }

  const parsed = createBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json(err("invalid_request", parsed.error.message));
    return;
  }

  const hash = createHash("sha256")
    .update(JSON.stringify(parsed.data))
    .digest("hex");

  if (b.createDelayMs) await sleep(b.createDelayMs);

  const hang = chance(b.timeoutRate);
  if (hang && b.timeoutMode === "before") {
    // Intentionally leave response open to simulate a pre-creation timeout
    return;
  }

  const seen = idempotency.get(key);
  if (seen) {
    if (seen.hash !== hash) {
      res
        .status(422)
        .json(err("idempotency_mismatch", "key reused with a different body"));
      return;
    }
    const existing = payouts.get(seen.payoutId);
    if (!existing) {
      res.status(404).json(err("not_found", "replayed payout no longer exists"));
      return;
    }
    res.status(200).set("Idempotent-Replayed", "true").json(existing);
    return;
  }

  if (chance(b.createFailRate)) {
    const code =
      b.createFailStatus === 422
        ? "invalid_destination"
        : "provider_unavailable";
    res.status(b.createFailStatus).json(err(code, "simulated failure"));
    return;
  }

  const now = new Date().toISOString();
  const p: ProviderPayout = {
    id: `po_${randomUUID()}`,
    ...parsed.data,
    status: "processing",
    failure_code: null,
    created_at: now,
    updated_at: now,
  };
  payouts.set(p.id, p);
  idempotency.set(key, { hash, payoutId: p.id });
  scheduleLifecycle(p);

  if (hang) {
    // Intentionally leave response open to simulate a post-creation timeout
    return;
  }
  res.status(201).json(p);
}

export async function getPayouts(req: Request, res: Response): Promise<void> {
  const ref =
    typeof req.query.reference === "string" ? req.query.reference : undefined;
  const all = [...payouts.values()];
  res.json({ data: ref ? all.filter((p) => p.reference === ref) : all });
}

export async function getPayoutById(
  req: Request,
  res: Response,
): Promise<void> {
  const id = req.params.id;
  const p = typeof id === "string" ? payouts.get(id) : undefined;
  if (!p) {
    res.status(404).json(err("not_found", "no such payout"));
    return;
  }
  res.json(p);
}
