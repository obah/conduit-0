import { Response } from "express";
import { withTransaction } from "../utils/db";
import { findAccountsForTransfer } from "../account/repository";
import { balanceOf, postEntry } from "../ledger/repository";
import * as transfer from "./repository";
import {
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
  fromAccountId: string;
  toAccountId: string;
  amount: bigint;
}): Promise<transfer.Transfer> {
  return withTransaction(async (c) => {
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
      fromAccountId: from.id,
      toAccountId: to.id,
      currency: from.currency,
      amount: input.amount,
      requestedBy: input.userId,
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

    return transferTrx;
  });
}

export async function initiateTransfer(
  req: ValidatedRequest<typeof schemas.createTransferSchema>,
  res: Response,
) {
  if (!req.auth) {
    throw new UnauthorizedError("Missing bearer token");
  }

  const created = await createTransfer({
    userId: req.auth.userId,
    fromAccountId: req.body.fromAccountId,
    toAccountId: req.body.toAccountId,
    amount: BigInt(req.body.amount),
  });

  res.status(201).json(created);
}
