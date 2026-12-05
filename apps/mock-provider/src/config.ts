import { z } from "zod";

export const config = Object.freeze(
  z
    .object({
      PORT: z.coerce.number().default(4001),
      API_KEY: z.string().min(8).default("sk_test_dev_key"),
      WEBHOOK_URL: z.url().default("http://localhost:3000/webhooks/provider"),
      WEBHOOK_SECRET: z.string().min(8).default("whsec_dev_secret"),
      CONTROL_ENABLED: z
        .enum(["true", "false"])
        .default("true")
        .transform((v) => v === "true"),
    })
    .parse(process.env),
);
