import cors from "cors";
import { config } from "../utils/config";
import { createApp } from "../app";

const allowed = new Set(
  config.CORS_ORIGINS.split(",")
    .map((s) => s.trim())
    .filter(Boolean),
);
const app = createApp();

app.use(
  cors({
    origin(origin, cb) {
      if (!origin) return cb(null, true);
      cb(null, allowed.has(origin));
    },
    credentials: true,
    methods: ["GET", "POST", "PATCH", "DELETE"],
    allowedHeaders: [
      "Content-Type",
      "Authorization",
      "Idempotency-Key",
      "X-Request-Id",
    ],
    maxAge: 600,
  }),
);
