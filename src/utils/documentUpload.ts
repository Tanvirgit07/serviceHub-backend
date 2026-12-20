import cloudinary from "../config/cloudinary.js";
import AppError from "../errors/AppError.js";

export type UploadedDocument = {
  url: string;
  publicId: string;
  format?: string;
  bytes: number;
  originalName: string;
};

/**
 * Uploads a PDF or image document (multer memory file) to Cloudinary.
 * `resource_type: "auto"` lets Cloudinary store PDFs as well as images.
 */
export const uploadDocument = (
  file: Express.Multer.File,
  folder = "servicehub/documents",
): Promise<UploadedDocument> =>
  new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      { folder, resource_type: "auto", allowed_formats: ["pdf", "jpg", "jpeg", "png", "webp"] },
      (error, result) => {
        if (error || !result) {
          reject(new AppError("Document upload failed", 502));
          return;
        }
        resolve({
          url: result.secure_url,
          publicId: result.public_id,
          format: result.format,
          bytes: result.bytes,
          originalName: file.originalname,
        });
      },
    );
    stream.on("error", () => reject(new AppError("Document upload failed", 502)));
    stream.end(file.buffer);
  });

/** Uploads chat attachments or voice notes (image, PDF, audio) to Cloudinary. */
export const uploadChatMedia = (
  file: Express.Multer.File,
  folder = "servicehub/chat",
): Promise<UploadedDocument> =>
  new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      { folder, resource_type: "auto" },
      (error, result) => {
        if (error || !result) {
          reject(new AppError("Attachment upload failed", 502));
          return;
        }
        resolve({
          url: result.secure_url,
          publicId: result.public_id,
          format: result.format,
          bytes: result.bytes,
          originalName: file.originalname,
        });
      },
    );
    stream.on("error", () => reject(new AppError("Attachment upload failed", 502)));
    stream.end(file.buffer);
  });

/** Removes a previously uploaded document (PDFs are stored as "image" or "raw" depending on Cloudinary). */
export const deleteDocument = async (publicId: string): Promise<void> => {
  for (const resource_type of ["image", "raw"] as const) {
    const result = await cloudinary.uploader.destroy(publicId, { resource_type, invalidate: true });
    if (result.result === "ok") return;
  }
};
