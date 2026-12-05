import express from "express";
import { payoutsRouter } from "./payout/routes";
import { controlRouter } from "./control/routes";
import { config } from "./config";
import { err } from "./utils";

export function createApp() {
  const app = express();
  app.use(express.json({ limit: "100kb" }));

  app.get("/health", (_req, res) => {
    res.json({ ok: true });
  });

  if (config.CONTROL_ENABLED) app.use(controlRouter);
  app.use("/v1/payouts", payoutsRouter);

  app.use((req, res) => {
    res
      .status(404)
      .json(err("not_found", `No route for ${req.method} ${req.path}`));
  });

  return app;
}
