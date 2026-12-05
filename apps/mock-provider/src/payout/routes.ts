import { Router, type RequestHandler } from "express";
import * as payouts from "./handlers";
import { config } from "../config";
import { err } from "../utils";

const requireApiKey: RequestHandler = (req, res, next) => {
  if (req.get("authorization") === `Bearer ${config.API_KEY}`) {
    next();
    return;
  }
  res.status(401).json(err("unauthorized", "bad API key"));
};

export const payoutsRouter = Router();
payoutsRouter.use(requireApiKey);

payoutsRouter.post("/", payouts.makePayout);
payoutsRouter.get("/", payouts.getPayouts);
payoutsRouter.get("/:id", payouts.getPayoutById);
