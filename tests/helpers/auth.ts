import jwt from "jsonwebtoken";
import type { Role } from "../../src/generated/prisma/enums.js";

/** Signs an access token for a user without going through the sign-in endpoint. */
export const signTestToken = (user: { id: string; email: string; role: Role }) =>
  jwt.sign(user, process.env.JWT_ACCESS_SECRET as string, { expiresIn: "1h" });

export const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
