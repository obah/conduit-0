import { z } from "zod";

export const idempotencyKeySchema = z
  .string()
  .regex(
    /^[A-Za-z0-9_\-:.]{8,255}$/,
    "Idempotency-Key header is required (8–255 chars, e.g. a UUID)",
  );

export type IdempotencyKeyHeader = z.infer<typeof idempotencyKeySchema>;
