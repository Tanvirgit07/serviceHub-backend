import type { Server as HttpServer } from "node:http";
import { Server, type Socket } from "socket.io";
import { isAllowedOrigin } from "../../config/cors.js";
import { env } from "../../config/env.js";
import { prisma } from "../../config/prisma.js";
import type { Role } from "../../generated/prisma/enums.js";
import { verifyAccessToken } from "../../utils/jwt.js";
import { logger } from "../../utils/logger.js";
import { setRealtimeHub, setRolePublisher, sseHub } from "./realtime.js";

let io: Server | null = null;
const onlineSockets = new Map<string, Set<string>>();

const isOnline = (userId: string) => (onlineSockets.get(userId)?.size ?? 0) > 0;

export function initSocketServer(httpServer: HttpServer): Server {
  io = new Server(httpServer, {
    cors: {
      origin: (origin, cb) => cb(null, isAllowedOrigin(origin)),
      credentials: true,
    },
    transports: ["websocket", "polling"],
  });

  io.use(async (socket, next) => {
    try {
      const authToken = typeof socket.handshake.auth?.token === "string" ? socket.handshake.auth.token : "";
      const header = typeof socket.handshake.headers.authorization === "string" ? socket.handshake.headers.authorization : "";
      const bearer = header.startsWith("Bearer ") ? header.slice(7) : "";
      const token = authToken || bearer;
      if (!token) return next(new Error("Authentication required"));

      const decoded = verifyAccessToken<{ id: string; email: string; role: Role }>(token);
      const account = await prisma.account.findUnique({
        where: { id: decoded.id },
        select: { id: true, role: true, status: true, deletedAt: true },
      });
      if (!account || account.deletedAt || account.status !== "ACTIVE") {
        return next(new Error("Account is inactive"));
      }
      socket.data.user = { id: account.id, role: account.role };
      next();
    } catch {
      next(new Error("Invalid or expired token"));
    }
  });

  io.on("connection", (socket: Socket) => {
    const user = socket.data.user as { id: string; role: Role } | undefined;
    if (!user) {
      socket.disconnect(true);
      return;
    }

    socket.join(`user:${user.id}`);
    socket.join(`role:${user.role}`);

    const set = onlineSockets.get(user.id) ?? new Set<string>();
    const wasOffline = set.size === 0;
    set.add(socket.id);
    onlineSockets.set(user.id, set);

    if (wasOffline) {
      io?.emit("presence:update", { userId: user.id, online: true });
    }

    socket.on("presence:check", (userIds: unknown, ack?: (online: string[]) => void) => {
      if (!Array.isArray(userIds) || typeof ack !== "function") return;
      ack(userIds.filter((id): id is string => typeof id === "string" && isOnline(id)));
    });

    socket.on("chat:typing", (payload: { conversationId?: string; recipientId?: string }) => {
      if (!payload?.conversationId || !payload?.recipientId) return;
      io?.to(`user:${payload.recipientId}`).emit("chat:typing", {
        conversationId: payload.conversationId,
        userId: user.id,
      });
    });

    socket.on("chat:stop_typing", (payload: { conversationId?: string; recipientId?: string }) => {
      if (!payload?.conversationId || !payload?.recipientId) return;
      io?.to(`user:${payload.recipientId}`).emit("chat:stop_typing", {
        conversationId: payload.conversationId,
        userId: user.id,
      });
    });

    socket.on("disconnect", () => {
      const s = onlineSockets.get(user.id);
      if (s) {
        s.delete(socket.id);
        if (s.size === 0) {
          onlineSockets.delete(user.id);
          io?.emit("presence:update", { userId: user.id, online: false });
        }
      }
    });
  });

  setRealtimeHub({
    publish(userId: string, event: string, data: unknown) {
      io?.to(`user:${userId}`).emit(event, data);
      sseHub.publish(userId, event, data);
    },
  });

  setRolePublisher((role, event, data) => {
    io?.to(`role:${role}`).emit(event, data);
  });

  logger.info("Socket.IO realtime server attached");
  return io;
}

export function closeSocketServer() {
  if (io) {
    io.close();
    io = null;
  }
  onlineSockets.clear();
}
