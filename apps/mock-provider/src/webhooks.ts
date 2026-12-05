import { randomUUID } from "node:crypto";
import {
  signPayload,
  SIGNATURE_HEADER,
  type ProviderEvent,
  type ProviderEventType,
  type ProviderPayout,
} from "@conduit/shared";
import { getBehaviour } from "./behaviour";
import { config } from "./config";

export type Delivery = {
  eventId: string;
  type: ProviderEventType;
  attempt: number;
  result: number | "network_error";
  at: string;
};

const log: Delivery[] = [];
const timers = new Set<NodeJS.Timeout>();

export function later(ms: number, fn: () => void) {
  const t = setTimeout(() => {
    timers.delete(t);
    fn();
  }, ms);
  timers.add(t);
}

export function makeEvent(
  type: ProviderEventType,
  payout: ProviderPayout,
): ProviderEvent {
  return {
    id: `evt_${randomUUID()}`,
    type,
    created_at: new Date().toISOString(),
    data: structuredClone(payout),
  };
}

export function emit(event: ProviderEvent, inMs: number) {
  const copies = 1 + getBehaviour().duplicateWebhooks;
  for (let i = 0; i < copies; i++)
    later(inMs + i * 50, () => void deliver(event, 1));
}

async function deliver(event: ProviderEvent, attempt: number) {
  const b = getBehaviour();
  const raw = JSON.stringify(event);
  let result: Delivery["result"];
  try {
    const res = await fetch(b.webhookUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [SIGNATURE_HEADER]: signPayload(config.WEBHOOK_SECRET, raw),
      },
      body: raw,
      signal: AbortSignal.timeout(5000),
    });
    result = res.status;
  } catch {
    result = "network_error";
  }
  log.push({
    eventId: event.id,
    type: event.type,
    attempt,
    result,
    at: new Date().toISOString(),
  });

  const ok = typeof result === "number" && result >= 200 && result < 300;
  if (!ok && attempt < b.webhookMaxAttempts) {
    later(
      b.webhookRetryBaseMs * 2 ** (attempt - 1),
      () => void deliver(event, attempt + 1),
    );
  }
}

export const deliveries = () => [...log];
export function resetWebhooks() {
  timers.forEach(clearTimeout);
  timers.clear();
  log.length = 0;
}
