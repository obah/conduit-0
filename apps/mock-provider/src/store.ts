import type { ProviderPayout } from "@conduit/shared";

export const payouts = new Map<string, ProviderPayout>();
export const idempotency = new Map<
  string,
  { hash: string; payoutId: string }
>();

export function resetStore() {
  payouts.clear();
  idempotency.clear();
}
