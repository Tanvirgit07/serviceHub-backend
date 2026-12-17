// Part: 1
import { env } from "./config/env.js";
import { flushMonitoring, initMonitoring } from "./config/monitoring.js";
import app from "./app.js";
import { prisma } from "./config/prisma.js";
import { logger } from "./utils/logger.js";
import { startOrderMaintenance } from "./modules/orders/order.jobs.js";
import { startOutboxWorker, stopOutboxWorker } from "./modules/notifications/outbox.js";
import { startSupportMaintenance, stopSupportMaintenance } from "./modules/support/support.jobs.js";
import { startSubscriptionMaintenance, stopSubscriptionMaintenance } from "./modules/subscriptions/subscription.jobs.js";
import { sseHub } from "./modules/notifications/realtime.js";
import { closeSocketServer, initSocketServer } from "./modules/notifications/socket.js";



// Part: 2
await initMonitoring(); // optional Sentry (needs SENTRY_DSN)
const server = app.listen(env.port);
initSocketServer(server);
server.once("listening", () => {
  logger.info("✅Server started", { port: env.port, environment: env.nodeEnv });
});


// Phase 6: auto-complete finished bookings and expire unanswered ones (not started in tests, which import app.ts only)
startOrderMaintenance();
// Phase 9: send queued e-mail (idle until SMTP settings are present)
startOutboxWorker();
// Phase 10: close resolved tickets nobody touched for a week
startSupportMaintenance();
// Phase 11: renew / expire subscriptions and send trial reminders
startSubscriptionMaintenance();


// Part 3: Graceful Shutdown
let shuttingDown = false;
const shutdown = (reason: string, exitCode = 0) => {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info("Server shutting down", { reason });

  const timeout = setTimeout(() => {
    logger.error("Shutdown timed out");
    server.closeAllConnections();
    process.exit(1);
  }, 10000);
  timeout.unref();

  stopOutboxWorker();
  stopSupportMaintenance();
  stopSubscriptionMaintenance();
  closeSocketServer();
  sseHub.closeAll(); // open event streams would otherwise keep the server from closing
  server.close(async (error) => {
    try {
      await flushMonitoring();
      await prisma.$disconnect();
      if (error) exitCode = 1;
      if (exitCode === 0) {
        logger.info("✅ Server shut down successfully. All connections closed.", { exitCode });
      } else {
        logger.error("❌ Server stopped due to an error.", { exitCode });
      }
    } catch {
      logger.error("Database disconnect failed");
      exitCode = 1;
    } finally {
      clearTimeout(timeout);
      process.exit(exitCode);
    }
  });
};

process.once("SIGINT", () => shutdown("SIGINT"));
process.once("SIGTERM", () => shutdown("SIGTERM"));
server.on("error", (error: NodeJS.ErrnoException) => {
  logger.error("HTTP server error", { code: error.code, detail: error.message, port: env.port });
  shutdown("HTTP server error", 1);
});
process.once("uncaughtException", () => shutdown("Uncaught exception", 1));
process.once("unhandledRejection", () => shutdown("Unhandled rejection", 1));
