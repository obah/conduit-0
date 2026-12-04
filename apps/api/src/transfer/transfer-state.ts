import type { TransferStatus } from "@conduit/shared";
import { ConflictError } from "../utils/error";

export type { TransferStatus };

export const TRANSITIONS: Record<TransferStatus, readonly TransferStatus[]> = {
  pending: ["submitted", "failed"],
  submitted: ["settled", "failed"],
  settled: [],
  failed: [],
};

export class IllegalTransitionError extends ConflictError {
  constructor(
    public readonly from: TransferStatus,
    public readonly to: TransferStatus,
  ) {
    super(`illegal transfer transition ${from} → ${to}`);
  }
}

export function checkTransition(
  from: TransferStatus,
  to: TransferStatus,
): "noop" | "apply" {
  if (from === to) return "noop";
  if (!TRANSITIONS[from].includes(to)) {
    throw new IllegalTransitionError(from, to);
  }
  return "apply";
}
