import { logger } from "../utils/logger.js";
import sendResponse from "../utils/sendResponse.js";
import type { ErrorRequestHandler } from "express";
import multer from "multer";
import { Prisma } from "../generated/prisma/client.js";
import AppError from "../errors/AppError.js";
import { ZodError } from "zod";
import { env } from "../config/env.js";
import { reportError } from "../config/monitoring.js";

const errorMiddleware: ErrorRequestHandler = (
  err,
  req,
  res,
  next,
) => {
  if (res.headersSent) {
    return next(err);
  }

  let statusCode = 500;
  let message = "Something went wrong";
  let errors: any = undefined;
  let code: string | undefined;

  if (err instanceof AppError) {
    statusCode = err.statusCode;
    message = err.message;
    code = err.code;
  } else if (err instanceof ZodError) {
    statusCode = 400;
    message = "Validation Error";
    errors = err.issues.map((issue) => ({
      field: issue.path.filter((p) => p !== "body" && p !== "query" && p !== "params").join("."),
      message: issue.message,
    }));
  } else if (err instanceof multer.MulterError) {
    statusCode = err.code === "LIMIT_FILE_SIZE" ? 413 : 400;

    switch (err.code) {
      case "LIMIT_FILE_SIZE":
        message = "Image exceeds the allowed file size";
        break;
      case "LIMIT_FILE_COUNT":
        message = "Too many images uploaded";
        break;
      case "LIMIT_UNEXPECTED_FILE":
        message = "Unexpected file field or too many images for this field";
        break;
      case "LIMIT_FIELD_VALUE":
        message = "A form field value is too large";
        break;
      case "LIMIT_FIELD_KEY":
        message = "A form field name is too long";
        break;
      case "LIMIT_FIELD_COUNT":
        message = "Too many form fields submitted";
        break;
      case "LIMIT_PART_COUNT":
        message = "Too many files and form fields submitted";
        break;
      default:
        message = "Invalid file upload request";
    }
  } else if ((err as { type?: string })?.type === "entity.too.large") {
    statusCode = 413;
    message = "Request body is too large";
  } else if (typeof (err as { type?: string })?.type === "string" && /^(encoding|charset)\.unsupported$|^request\.(aborted|size\.invalid)$|^stream\.encoding\.set$/.test((err as { type: string }).type)) {
    // body-parser problems that are the client's fault
    statusCode = Number((err as { status?: number }).status) >= 400 && Number((err as { status?: number }).status) < 500 ? Number((err as { status?: number }).status) : 400;
    message = "The request body could not be read";
  } else if (
    err instanceof SyntaxError &&
    "type" in err &&
    err.type === "entity.parse.failed"
  ) {
    statusCode = 400;
    message = "Request body contains invalid JSON";
  } else if (err instanceof Prisma.PrismaClientKnownRequestError) {
    switch (err.code) {
      case "P2002":
        statusCode = 409;
        message = "A record with this unique value already exists";
        break;

      case "P2025":
        statusCode = 404;
        message = "Requested record not found";
        break;

      case "P2003":
        statusCode = 409;
        message = "Related record is missing or still in use";
        break;
    }
  } else if (err?.name === "TokenExpiredError") {
    statusCode = 401;
    message = "Token expired";
  } else if (err?.name === "JsonWebTokenError") {
    statusCode = 401;
    message = "Invalid token";
  }

  if (statusCode >= 500) {
    // The full error object (stack, query details) is only printed outside production.
    if (env.nodeEnv !== "production") console.error("Unhandled request error:", err);
    reportError(err, { requestId: req.id, method: req.method, path: req.originalUrl.split("?")[0] });
    logger.error("Unhandled request error", {
      requestId: req.id,
      errorType: err instanceof Error ? err.name : "UnknownError",
    });
  }

  sendResponse(res, {
    statusCode,
    message,
    errors,
    code,
  });
};

export default errorMiddleware;
