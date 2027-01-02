import { useEffect } from "react";
import { io, type Socket } from "socket.io-client";

export interface StockUpdatedEvent {
  itemId: string;
  siteId: string;
  stockOnHand: number;
  timestamp: string;
}

const SOCKET_URL = import.meta.env.VITE_API_URL ?? "http://localhost:5000";

export function useStockSocket(
  onStockUpdated: (event: StockUpdatedEvent) => void,
  onTestEvent?: (payload: unknown) => void
) {
  useEffect(() => {
    const socket: Socket = io(SOCKET_URL, {
      transports: ["websocket", "polling"],
    });

    if (onTestEvent) {
      socket.on("socket:test", onTestEvent);
    }

    socket.on("stock:updated", (payload: StockUpdatedEvent) => {
      onStockUpdated(payload);
    });

    return () => {
      socket.off("stock:test");
      socket.off("stock:updated");
      socket.disconnect();
    };
  }, [onStockUpdated, onTestEvent]);
}