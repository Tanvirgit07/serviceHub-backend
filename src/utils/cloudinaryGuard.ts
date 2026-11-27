import { env } from "../config/env.js";
import AppError from "../errors/AppError.js";

/**
 * File uploads need Cloudinary credentials. Without them the SDK throws a cryptic 500, so every upload
 * entry point calls this first and answers with a clear 503 the UI can show.
 */
export const assertUploadConfigured = (fallbackHint = "") => {
  const c = env.cloudinary;
  if (!c.cloudName || !c.apiKey || !c.apiSecret) {
    throw new AppError(`File upload is not set up on the server yet.${fallbackHint ? ` ${fallbackHint}` : ""}`.trim(), 503);
  }
};
