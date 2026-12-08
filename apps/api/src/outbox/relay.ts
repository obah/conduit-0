import { z } from "zod";
import { pool, withTransaction } from "../utils/db";
import { logger } from "../utils/logger";
import {
  claimBatch,
  markDone,
  release,
  defer,
  deadLetter,
  type OutboxRow,
} from "./repository";
import { transition } from "../transfer/payouts";
import { IllegalTransitionError } from "../transfer/transfer-state";
import {
  providerClient,
  ProviderError,
  ProviderRejectedError,
  type ProviderClient,
} from "../provider/client";
import { RetryBudget } from "./retry-budget";
import { fullJitterMs } from "./backoff";

type OutboxHandler = (
  row: OutboxRow,
  workerId: string,
  client: ProviderClient,
) => Promise<void>;

export type RelayOptions = {
  maxAttempts: number;
  baseMs: number;
  capMs: number;
  budget: RetryBudget;
  rand: () => number;
};

const handlers: Record<string, OutboxHandler> = {
  "payout.submit": submitPayout,
};

const payoutSubmitPayloadSchema = z.object({
  transferId: z.string().uuid(),
  amount: z.string(),
  currency: z.string().length(3),
  destination: z.record(z.string(), z.unknown()),
});

export const defaultRelayOptions = (): RelayOptions => ({
  maxAttempts: 12,
  baseMs: 2_000,
  capMs: 600_000,
  budget: new RetryBudget(),
  rand: Math.random,
});

async function submitPayout(
  row: OutboxRow,
  workerId: string,
  client: ProviderClient,
): Promise<void> {
  const payload = payoutSubmitPayloadSchema.parse(row.payload);

  try {
    const payout = await client.createPayout({
      idempotencyKey: `payout:${payload.transferId}`,
      reference: payload.transferId,
      amount: payload.amount,
      currency: payload.currency,
      destination: payload.destination,
    });
    await complete(row, workerId, "submitted", { providerRef: payout.id });
  } catch (err) {
    // 422 = permanent business rejection (e.g. invalid destination): fail transfer & release hold.
    // Other non-retryable 4xx (e.g. 401 bad API key) fall through to dead-letter for human review.
    if (err instanceof ProviderRejectedError && err.status === 422) {
      await complete(row, workerId, "failed", {
        reason: err.providerCode ?? err.code,
      });
      return;
    }
    throw err;
  }
}

async function complete(
  row: OutboxRow,
  workerId: string,
  to: "submitted" | "failed",
  opts: { providerRef?: string; reason?: string },
): Promise<void> {
  await withTransaction(async (client) => {
    try {
      await transition(client, row.aggregateId, to, opts);
    } catch (err) {
      // A webhook already moved it further (e.g. settled): the submit's job is done anyway.
      if (!(err instanceof IllegalTransitionError)) throw err;
    }
    await markDone(client, row.id, workerId);
  });
}

// Errors that won't fix themselves by retrying: go straight to a human.
function isPermanent(err: unknown): boolean {
  if (err instanceof z.ZodError) return true;
  if (err instanceof ProviderError && !err.retryable) return true;
  return false;
}

async function processRow(
  row: OutboxRow,
  workerId: string,
  o: RelayOptions,
  client: ProviderClient,
): Promise<void> {
  const isRetry = row.attempts > 1;

  if (isRetry && !o.budget.tryRetry()) {
    await defer(pool, row.id, workerId, 5_000 + Math.floor(o.rand() * 5_000));
    logger.warn({ outboxId: row.id }, "retry budget exhausted: deferred");
    return;
  }
  if (!isRetry) o.budget.onFirstAttempt();

  try {
    const handle = handlers[row.topic];
    if (!handle) throw new Error(`no handler for topic ${row.topic}`);
    await handle(row, workerId, client);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);

    if (isPermanent(err) || row.attempts >= o.maxAttempts) {
      const moved = await withTransaction((c) =>
        deadLetter(c, row.id, workerId, msg),
      );
      if (moved) {
        logger.error(
          {
            outboxId: row.id,
            transferId: row.aggregateId,
            attempts: row.attempts,
            err,
          },
          "DEAD-LETTERED: needs review",
        );
      }
      return;
    }

    const delayMs = fullJitterMs(row.attempts, o.baseMs, o.capMs, o.rand);
    logger.warn(
      { outboxId: row.id, attempts: row.attempts, delayMs, err },
      "outbox row failed: retrying",
    );
    await release(pool, row.id, workerId, msg, delayMs);
  }
}

export async function runOnce(
  workerId: string,
  opts: RelayOptions = defaultRelayOptions(),
  limit = 10,
  client: ProviderClient = providerClient,
): Promise<number> {
  const rows = await claimBatch(pool, workerId, limit);
  await Promise.all(rows.map((row) => processRow(row, workerId, opts, client)));
  return rows.length;
}
