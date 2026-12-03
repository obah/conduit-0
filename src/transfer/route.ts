import { Router } from "express";
import { idempotency } from "../middleware/idempotency";
import { validate } from "../middleware/validate";
import * as handlers from "./handlers";
import * as schemas from "./schema";

export const transferRouter = Router();

transferRouter.use(idempotency);

transferRouter.post(
  "/",
  validate(schemas.createTransferSchema),
  handlers.initiateTransfer,
);
