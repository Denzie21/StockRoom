import type { Server as HttpServer } from "http";
import { Server } from "socket.io";

let io: Server | null = null;

export interface StockUpdatedPayload {
  companyId?: string;
  itemId: string;
  siteId: string;
  stockOnHand: number;
  movementId?: string;
  timestamp: string;
}

export function initSocketServer(httpServer: HttpServer, corsOrigin: string): Server {
  io = new Server(httpServer, {
    cors: {
      origin: corsOrigin,
      methods: ["GET", "POST"],
    },
  });

  io.on("connection", (socket) => {
    // Optional room subscriptions for multi-company / site isolation
    socket.on("stock:subscribe", (room: string) => {
      if (typeof room === "string" && room.length > 0) {
        socket.join(room);
      }
    });

    // Smoke-test event on connect (and/or triggerable from a dev route)
    socket.emit("socket:test", {
      message: "Socket.io connected",
      socketId: socket.id,
      timestamp: new Date().toISOString(),
    });
  });

  return io;
}

export function getIo(): Server | null {
  return io;
}

export function emitStockUpdated(payload: StockUpdatedPayload): void {
  if (!io) return;
  io.emit("stock:updated", payload);
  if (payload.companyId) {
    io.to(`company:${payload.companyId}`).emit("stock:updated", payload);
  }
}