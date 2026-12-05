import { z } from "zod";
import { config } from "./config";

export const behaviourSchema = z.object({
  // POST /v1/payouts
  createDelayMs: z.number().int().min(0),
  createFailRate: z.number().min(0).max(1),
  createFailStatus: z.union([z.literal(422), z.literal(500), z.literal(503)]),
  timeoutRate: z.number().min(0).max(1),
  timeoutMode: z.enum(["before", "after"]), // "after" = payout created, response never sent
  // lifecycle
  outcome: z.enum(["paid", "failed", "random"]),
  failRate: z.number().min(0).max(1), // used when outcome = random
  settleAfterMs: z.number().int().min(0),
  // webhooks
  webhookUrl: z.url(),
  duplicateWebhooks: z.number().int().min(0).max(10),
  reorder: z.boolean(),
  webhookRetryBaseMs: z.number().int().min(1),
  webhookMaxAttempts: z.number().int().min(1).max(20),
});
export type Behaviour = z.infer<typeof behaviourSchema>;

const DEFAULTS: Behaviour = {
  createDelayMs: 0,
  createFailRate: 0,
  createFailStatus: 503,
  timeoutRate: 0,
  timeoutMode: "before",
  outcome: "paid",
  failRate: 0,
  settleAfterMs: 2000,
  webhookUrl: config.WEBHOOK_URL,
  duplicateWebhooks: 0,
  reorder: false,
  webhookRetryBaseMs: 1000,
  webhookMaxAttempts: 6,
};

let current: Behaviour = { ...DEFAULTS };
export const getBehaviour = () => current;
export const setBehaviour = (patch: Partial<Behaviour>) =>
  (current = { ...current, ...patch });
export const resetBehaviour = () => (current = { ...DEFAULTS });
export const chance = (p: number) => p > 0 && Math.random() < p;
