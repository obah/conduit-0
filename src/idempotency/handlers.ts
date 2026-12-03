import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import { withTransaction } from "../utils/db";
import {
  claimKey,
  completeKey,
  type Idem,
  type StoredResponse,
} from "./repository";

function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === "object") {
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, x]) => [k, canonical(x)]),
    );
  }
  return v;
}

export function hashRequest(
  method: string,
  path: string,
  body: unknown,
): string {
  return createHash("sha256")
    .update(`${method} ${path}\n${JSON.stringify(canonical(body))}`)
    .digest("hex");
}

export type IdempotentExecutionResult = {
  replayed: boolean;
  response: StoredResponse;
};

export async function runIdempotent(
  userId: string,
  idem: Idem,
  work: (client: PoolClient) => Promise<StoredResponse>,
): Promise<IdempotentExecutionResult> {
  return withTransaction(async (client) => {
    const claim = await claimKey(client, userId, idem);
    if (claim.kind === "replay") {
      return { replayed: true, response: claim.response };
    }

    const response = await work(client);
    await completeKey(client, userId, idem.key, response);

    return { replayed: false, response };
  });
}
