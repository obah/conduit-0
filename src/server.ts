import { config } from "./utils/config";
import { createApp } from "./app";
import { pool } from "./utils/db";
import { logger } from "./utils/logger";
import {
  pruneExpiredRefreshTokens,
  pruneExpiredRevokedTokens,
} from "./user/repository";

const PRUNE_INTERVAL_MS = 60 * 60 * 1000; // 1 hour

const server = createApp().listen(config.PORT, (err) => {
  if (err) {
    logger.fatal({ err }, "Server failed to start");
    process.exit(1);
  }

  logger.info({ port: config.PORT }, "Server listening");
});

const pruneTimer = setInterval(async () => {
  try {
    const [revokedDeleted, refreshDeleted] = await Promise.all([
      pruneExpiredRevokedTokens(),
      pruneExpiredRefreshTokens(),
    ]);
    if (revokedDeleted > 0 || refreshDeleted > 0) {
      logger.info(
        { revokedDeleted, refreshDeleted },
        "Pruned expired auth tokens",
      );
    }
  } catch (err) {
    logger.error({ err }, "Failed to prune expired auth tokens");
  }
}, PRUNE_INTERVAL_MS);
pruneTimer.unref();

function shutdown(signal: string) {
  logger.info({ signal }, "Shutting down");
  clearInterval(pruneTimer);
  server.close(async () => {
    await pool.end();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
