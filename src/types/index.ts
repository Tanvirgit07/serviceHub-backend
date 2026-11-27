import { Role } from "../generated/prisma/enums.js";

declare global {
  namespace Express {
    interface Request {
      id: string;
      /** exact request bytes — captured for the payment webhook only */
      rawBody?: Buffer;
      user: {
        id: string;
        email: string;
        role: Role;
      };
    }
  }
}