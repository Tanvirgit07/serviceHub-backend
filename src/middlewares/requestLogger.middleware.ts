import type { NextFunction, Request, Response } from "express";
import { logger } from "../utils/logger.js";

/** One structured log line per finished request: id, method, path (no query string / body), status, duration. */
const requestLogger = (req: Request, res: Response, next: NextFunction) => {
  const started = Date.now();
  res.on("finish", () => {
    logger.info("Request completed", {
      requestId: req.id,
      method: req.method,
      path: req.originalUrl.split("?")[0],
      statusCode: res.statusCode,
      durationMs: Date.now() - started,
    });
  });
  next();
};

export default requestLogger;
