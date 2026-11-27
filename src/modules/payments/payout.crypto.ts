import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { env } from "../../config/env.js";

/** AES-256-GCM. Token format `v1.<iv>.<tag>.<ciphertext>` (base64url). `aad` (the owner's id) binds a token to its owner: copying it to another account row fails to decrypt. */
const VERSION = "v1";

export const encryptDetails = (value: object, aad: string, key: Buffer = env.payments.payoutEncryptionKey): string => {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(aad));
  const data = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
  return [VERSION, iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), data.toString("base64url")].join(".");
};

export const decryptDetails = <T extends object>(token: string, aad: string, key: Buffer = env.payments.payoutEncryptionKey): T => {
  const [version, iv, tag, data] = token.split(".");
  if (version !== VERSION || !iv || !tag || !data) throw new Error("Unsupported encrypted payload");
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"));
  decipher.setAAD(Buffer.from(aad));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  return JSON.parse(Buffer.concat([decipher.update(Buffer.from(data, "base64url")), decipher.final()]).toString("utf8")) as T;
};
