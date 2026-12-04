import express from "express";
import type { ProviderPayoutRequest, ProviderPayoutResponse } from "@conduit/shared";

const app = express();
app.use(express.json());

app.get("/health", (_req, res) => {
  res.json({ ok: true });
});

app.post("/payouts", (req, res) => {
  const body = req.body as ProviderPayoutRequest;
  const response: ProviderPayoutResponse = {
    providerRef: `mock_${body.transferId}`,
    status: "submitted",
  };
  res.status(202).json(response);
});

const port = Number(process.env.MOCK_PROVIDER_PORT ?? 4001);
app.listen(port, () => {
  console.log(`mock-provider listening on :${port}`);
});
