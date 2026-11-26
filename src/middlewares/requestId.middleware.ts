import { randomUUID } from "node:crypto";
import type { NextFunction, Request, Response } from "express";

const SAFE_ID = /^[A-Za-z0-9._-]{8,64}$/;

/** Gives every request an id (reuses a safe incoming X-Request-Id) and echoes it in the response header. */
const requestId = (req: Request, res: Response, next: NextFunction) => {
  const incoming = req.header("x-request-id");
  req.id = incoming && SAFE_ID.test(incoming) ? incoming : randomUUID();
  res.setHeader("X-Request-Id", req.id);
  next();
};

export default requestId;
