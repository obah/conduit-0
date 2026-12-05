import { createApp } from "./app";
import { config } from "./config";
import { resetWebhooks } from "./webhooks";

const server = createApp().listen(config.PORT, () => {
  console.log(`mock provider on :${config.PORT}`);
});

function shutdown(signal: string) {
  console.log(`${signal} received, shutting down mock provider`);
  resetWebhooks();
  server.close(() => {
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 5_000).unref();
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
