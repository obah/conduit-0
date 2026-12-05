import { Router } from "express";
import * as behaviour from "../behaviour";
import { resetStore } from "../store";
import { deliveries, resetWebhooks } from "../webhooks";

export const controlRouter = Router();

controlRouter.get("/_control/behaviour", (_req, res) => {
  res.json(behaviour.getBehaviour());
});

controlRouter.post("/_control/behaviour", (req, res) => {
  const parsed = behaviour.behaviourSchema
    .partial()
    .strict()
    .safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  res.json(behaviour.setBehaviour(parsed.data));
});

controlRouter.post("/_control/reset", (_req, res) => {
  resetWebhooks();
  resetStore();
  behaviour.resetBehaviour();
  res.status(204).end();
});

controlRouter.get("/_control/deliveries", (_req, res) => {
  res.json(deliveries());
});
