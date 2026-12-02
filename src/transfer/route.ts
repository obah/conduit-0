import { Router } from "express";
import { validate } from "../middleware/validate";
import * as handlers from "./handlers";
import * as schemas from "./schema";

export const transferRouter = Router();

transferRouter.post(
  "/",
  validate(schemas.createTransferSchema),
  handlers.initiateTransfer,
);
