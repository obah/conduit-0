import { z } from "zod";
import { pool, withTransaction } from "../utils/db";
import { logger } from "../utils/logger";
import { claimBatch, markDone, release, type OutboxRow } from "./repository";
import { transition } from "../transfer/payouts";
import { IllegalTransitionError } from "../transfer/transfer-state";
import {
  providerClient,
  ProviderError,
  ProviderRejectedError,
  type ProviderClient,
} from "../provider/client";

const RETRY_DELAY_SEC = 5;
const MAX_RETRY_DELAY_SEC = 300;

const payoutSubmitPayloadSchema = z.object({
  transferId: z.string().uuid(),
  amount: z.string(),
  currency: z.string().length(3),
  destination: z.record(z.string(), z.unknown()),
});

function retryDelaySec(attempts: number): number {
  return Math.min(RETRY_DELAY_SEC * 2 ** Math.max(0, attempts - 1), MAX_RETRY_DELAY_SEC);
}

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
    if (err instanceof ProviderRejectedError) {
      await complete(row, workerId, "failed", {
        reason: err.providerCode ?? err.code,
      });
    } else if (err instanceof ProviderError && err.retryable) {
      await release(
        pool,
        row.id,
        workerId,
        err.message,
        retryDelaySec(row.attempts),
      );
    } else {
      throw err;
    }
  }
}

// The transfer transition and "outbox done" commit together.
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

type OutboxHandler = (
  row: OutboxRow,
  workerId: string,
  client: ProviderClient,
) => Promise<void>;

const handlers: Record<string, OutboxHandler> = {
  "payout.submit": submitPayout,
};

// One pass; exported so tests can drive it without the loop.
export async function runOnce(
  workerId: string,
  limit = 10,
  client: ProviderClient = providerClient,
): Promise<number> {
  const rows = await claimBatch(pool, workerId, limit);
  await Promise.all(
    rows.map(async (row) => {
      const handle = handlers[row.topic];
      try {
        if (!handle) throw new Error(`no handler for topic ${row.topic}`);
        await handle(row, workerId, client);
      } catch (err) {
        logger.error({ outboxId: row.id, err }, "outbox row failed");
        await release(
          pool,
          row.id,
          workerId,
          err instanceof Error ? err.message : String(err),
          retryDelaySec(row.attempts),
        );
      }
    }),
  );
  return rows.length;
}
