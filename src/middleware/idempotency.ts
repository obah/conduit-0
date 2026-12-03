import type { RequestHandler } from "express";
import { pool } from "../utils/db";
import { BadRequestError, UnauthorizedError } from "../utils/error";
import { findLiveKey, replayOrThrow } from "../idempotency/repository";
import { idempotencyKeySchema } from "../idempotency/schemas";
import { hashRequest } from "../idempotency/handlers";

export const idempotency: RequestHandler = async (req, res, next) => {
  if (!req.auth) {
    throw new UnauthorizedError("Missing bearer token");
  }

  const parsedKey = idempotencyKeySchema.safeParse(req.get("Idempotency-Key"));
  if (!parsedKey.success) {
    throw new BadRequestError(
      "Idempotency-Key header is required (8–255 chars, e.g. a UUID)",
    );
  }

  const key = parsedKey.data;
  const hash = hashRequest(req.method, `${req.baseUrl}${req.path}`, req.body);
  req.idempotency = { key, hash };

  const existing = await findLiveKey(pool, req.auth.userId, key);
  if (existing) {
    const replayed = replayOrThrow(existing, hash);
    res
      .status(replayed.status)
      .set("Idempotent-Replayed", "true")
      .json(replayed.body);
    return;
  }

  next();
};
