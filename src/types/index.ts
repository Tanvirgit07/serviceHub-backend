import { Role } from "../generated/prisma/enums.js";

declare global {
  namespace Express {
    interface Request {
      id: string;
      user: {
        id: string;
        email: string;
        role: Role;
      };
    }
  }
}