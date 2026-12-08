import { hostname } from "node:os";
import { pool } from "./db";
import { logger } from "./logger";
import { defaultRelayOptions, runOnce } from "../outbox/relay";

const WORKER_ID = `${hostname()}:${process.pid}`;
const IDLE_MS = 1000;
const relayOptions = defaultRelayOptions();
let running = true;

for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.on(sig, () => {
    logger.info({ workerId: WORKER_ID, signal: sig }, "Stopping after current batch");
    running = false;
  });
}

async function main() {
  logger.info({ workerId: WORKER_ID }, "Outbox relay worker started");
  while (running) {
    try {
      const n = await runOnce(WORKER_ID, relayOptions);
      if (n === 0) await new Promise((r) => setTimeout(r, IDLE_MS));
    } catch (err) {
      logger.error({ err, workerId: WORKER_ID }, "Relay loop error");
      await new Promise((r) => setTimeout(r, IDLE_MS * 5));
    }
  }
  await pool.end();
}

main().catch((err) => {
  logger.fatal({ err, workerId: WORKER_ID }, "Outbox relay worker crashed");
  process.exit(1);
});
