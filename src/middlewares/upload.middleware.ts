import multer from "multer";
import AppError from "../errors/AppError.js";

const allowedMimeTypes = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
]);

const upload = multer({
  storage: multer.memoryStorage(),

  limits: {
    fileSize: 5 * 1024 * 1024,
    files: 5,
    fields: 20,
    fieldSize: 64 * 1024,
    parts: 25,
  },

  fileFilter: (_req, file, callback) => {
    if (!allowedMimeTypes.has(file.mimetype)) {
      return callback(
        new AppError("Only JPEG, PNG and WebP images are allowed", 400),
      );
    }

    callback(null, true);
  },
});

export default upload;

/**
 * Verification documents (trade licence, NID, TIN …): PDF or image, up to 8 MB each.
 * Use as `documentUpload.single("file")` / `.array("files", 5)`.
 */
const documentMimeTypes = new Set([...allowedMimeTypes, "application/pdf"]);

export const documentUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 8 * 1024 * 1024,
    files: 5,
    fields: 20,
    fieldSize: 64 * 1024,
    parts: 25,
  },
  fileFilter: (_req, file, callback) => {
    if (!documentMimeTypes.has(file.mimetype)) {
      return callback(new AppError("Only PDF, JPEG, PNG and WebP files are allowed", 400));
    }
    callback(null, true);
  },
});


/** Service gallery: up to 8 images per request (the 8-per-service cap is enforced by the service). Use `.array("images", 8)`. */
export const serviceImageUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 8, fields: 20, fieldSize: 64 * 1024, parts: 30 },
  fileFilter: (_req, file, callback) => {
    if (!allowedMimeTypes.has(file.mimetype)) {
      return callback(new AppError("Only JPEG, PNG and WebP images are allowed", 400));
    }
    callback(null, true);
  },
});

const chatMediaMimeTypes = new Set([
  ...documentMimeTypes,
  "audio/webm",
  "audio/ogg",
  "audio/mp4",
  "audio/mpeg",
  "audio/wav",
  "audio/aac",
]);

/** Chat attachments and voice notes (image, PDF, or audio, up to 10 MB). */
export const chatMediaUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024, files: 1, fields: 10, fieldSize: 64 * 1024, parts: 15 },
  fileFilter: (_req, file, callback) => {
    const baseMime = file.mimetype.split(";")[0]!.trim().toLowerCase();
    if (!chatMediaMimeTypes.has(baseMime)) {
      return callback(new AppError("Unsupported file type for chat attachment", 400));
    }
    callback(null, true);
  },
});
