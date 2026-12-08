import type { PoolClient } from "pg";
import { withTransaction } from "../utils/db";
import { findAccountForUpdate } from "../account/repository";
import {
  ledgerAccountFor,
  systemAccount,
  balanceOf,
  postEntry,
} from "../ledger/repository";
import {
  insertTransfer,
  lockTransfer,
  updateStatus,
  insertEvent,
  type Transfer,
} from "./repository";
import { checkTransition, type TransferStatus } from "./transfer-state";
import {
  NotFoundError,
  ConflictError,
  InsufficientFundsError,
} from "../utils/error";
import { enqueue } from "../outbox/repository";

export type CreatePayoutInput = {
  userId: string;
  fromAccountId: string;
  amount: bigint;
  destination: Record<string, unknown>;
};

export type TransitionOptions = {
  providerRef?: string;
  reason?: string;
};

export type TransitionResult = {
  transfer: Transfer;
  changed: boolean;
};

async function ledgers(client: PoolClient, accountId: string) {
  const available = await ledgerAccountFor(client, accountId, "available");
  const held = await ledgerAccountFor(client, accountId, "held");
  if (!available || !held) {
    throw new Error(`ledger accounts missing for ${accountId}`);
  }
  return { available, held };
}

export async function createPayout(
  input: CreatePayoutInput,
): Promise<Transfer> {
  return withTransaction(async (client) => {
    const from = await findAccountForUpdate(client, input.fromAccountId);
    if (!from || from.ownerUserId !== input.userId) {
      throw new NotFoundError("account not found");
    }
    if (from.status !== "active") {
      throw new ConflictError("account is not active");
    }

    const { available, held } = await ledgers(client, from.id);
    if ((await balanceOf(client, available.id)) < input.amount) {
      throw new InsufficientFundsError();
    }

    const payout = await insertTransfer(client, {
      kind: "payout",
      status: "pending",
      fromAccountId: from.id,
      toAccountId: null,
      destination: input.destination,
      currency: from.currency,
      amount: input.amount,
      requestedBy: input.userId,
    });

    await insertEvent(client, {
      transferId: payout.id,
      from: null,
      to: "pending",
    });

    await postEntry(client, {
      description: `payout ${payout.id} hold`,
      externalRef: `transfer:${payout.id}:hold`,
      postings: [
        {
          ledgerAccountId: available.id,
          currency: payout.currency,
          amount: -input.amount,
        },
        {
          ledgerAccountId: held.id,
          currency: payout.currency,
          amount: input.amount,
        },
      ],
    });

    await enqueue(client, "payout.submit", payout.id, {
      transferId: payout.id,
      amount: input.amount.toString(),
      currency: payout.currency,
      destination: input.destination,
    });

    return payout;
  });
}

export async function transition(
  client: PoolClient,
  transferId: string,
  to: TransferStatus,
  opts: TransitionOptions = {},
): Promise<TransitionResult> {
  const current = await lockTransfer(client, transferId);
  if (!current) {
    throw new NotFoundError("transfer not found");
  }
  if (current.kind !== "payout") {
    throw new ConflictError("internal transfers have no lifecycle");
  }

  if (checkTransition(current.status, to) === "noop") {
    return { transfer: current, changed: false };
  }

  const amount = BigInt(current.amount);
  const { available, held } = await ledgers(client, current.fromAccountId);

  if (to === "settled") {
    const clearing = await systemAccount(
      client,
      `provider_clearing:${current.currency}`,
    );
    await postEntry(client, {
      description: `payout ${current.id} settle`,
      externalRef: `transfer:${current.id}:settle`,
      postings: [
        {
          ledgerAccountId: held.id,
          currency: current.currency,
          amount: -amount,
        },
        {
          ledgerAccountId: clearing,
          currency: current.currency,
          amount,
        },
      ],
    });
  } else if (to === "failed") {
    await postEntry(client, {
      description: `payout ${current.id} release`,
      externalRef: `transfer:${current.id}:release`,
      postings: [
        {
          ledgerAccountId: held.id,
          currency: current.currency,
          amount: -amount,
        },
        {
          ledgerAccountId: available.id,
          currency: current.currency,
          amount,
        },
      ],
    });
  }

  const updated = await updateStatus(client, current.id, current.status, to, {
    providerRef: opts.providerRef,
    failureReason: to === "failed" ? opts.reason : undefined,
  });

  await insertEvent(client, {
    transferId: current.id,
    from: current.status,
    to,
    reason: opts.reason,
  });

  return { transfer: updated, changed: true };
}

export const submitPayout = (id: string, providerRef: string) =>
  withTransaction((client) =>
    transition(client, id, "submitted", { providerRef }),
  );

export const settlePayout = (id: string) =>
  withTransaction((client) => transition(client, id, "settled"));

export const failPayout = (id: string, reason: string) =>
  withTransaction((client) => transition(client, id, "failed", { reason }));
