import { Response } from "express";
import { findAccountsForTransfer } from "../account/repository";
import { balanceOf, postEntry } from "../ledger/repository";
import {
  type IdempotentExecutionResult,
  runIdempotent,
} from "../idempotency/handlers";
import type { Idem } from "../idempotency/repository";
import * as transfer from "./repository";
import {
  BadRequestError,
  NotFoundError,
  ConflictError,
  UnprocessableError,
  InsufficientFundsError,
  UnauthorizedError,
} from "../utils/error";
import { ValidatedRequest } from "../middleware/validate";
import * as schemas from "./schema";

async function createTransfer(input: {
  userId: string;
  idempotency: Idem;
  fromAccountId: string;
  toAccountId: string;
  amount: bigint;
}): Promise<IdempotentExecutionResult> {
  return runIdempotent(input.userId, input.idempotency, async (c) => {
    const locked = await findAccountsForTransfer(c, [
      input.fromAccountId,
      input.toAccountId,
    ]);

    const from = locked.find((a) => a.id === input.fromAccountId);
    const to = locked.find((a) => a.id === input.toAccountId);

    if (!from || from.ownerUserId !== input.userId) {
      throw new NotFoundError("account not found");
    }

    if (!to) {
      throw new NotFoundError("destination account not found");
    }

    if (from.status !== "active" || to.status !== "active") {
      throw new ConflictError("account is not active");
    }

    if (from.currency !== to.currency) {
      throw new UnprocessableError("currency mismatch");
    }

    if (!from.ledgerAccountId || !to.ledgerAccountId) {
      throw new Error(`ledger account missing for ${from.id} or ${to.id}`);
    }

    const balance = await balanceOf(c, from.ledgerAccountId);
    if (balance < input.amount) {
      throw new InsufficientFundsError();
    }

    const transferTrx = await transfer.insertTransfer(c, {
      kind: "internal",
      status: "settled",
      fromAccountId: from.id,
      toAccountId: to.id,
      destination: null,
      currency: from.currency,
      amount: input.amount,
      requestedBy: input.userId,
    });

    await transfer.insertEvent(c, {
      transferId: transferTrx.id,
      from: null,
      to: "settled",
    });

    await postEntry(c, {
      description: `transfer ${transferTrx.id}`,
      externalRef: `transfer:${transferTrx.id}`,
      postings: [
        {
          ledgerAccountId: from.ledgerAccountId,
          currency: from.currency,
          amount: -input.amount,
        },
        {
          ledgerAccountId: to.ledgerAccountId,
          currency: to.currency,
          amount: input.amount,
        },
      ],
    });

    return { status: 201, body: transferTrx };
  });
}

export async function initiateTransfer(
  req: ValidatedRequest<typeof schemas.createTransferSchema>,
  res: Response,
) {
  if (!req.auth) {
    throw new UnauthorizedError("Missing bearer token");
  }

  if (!req.idempotency) {
    throw new BadRequestError("Idempotency-Key header is required");
  }

  const result = await createTransfer({
    userId: req.auth.userId,
    idempotency: req.idempotency,
    fromAccountId: req.body.fromAccountId,
    toAccountId: req.body.toAccountId,
    amount: BigInt(req.body.amount),
  });

  if (result.replayed) {
    res.set("Idempotent-Replayed", "true");
  }

  res.status(result.response.status).json(result.response.body);
}
