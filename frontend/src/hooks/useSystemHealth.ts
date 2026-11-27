
import { useEffect, useState } from "react";
import { fetchSystemHealth } from "../services/health.service";
import type { SystemHealth } from "../types/health.types";

const initialState: SystemHealth = {
  api: "checking",
  postgres: "checking",
  redis: "checking",
  lastChecked: null,
  error: null,
};

export function useSystemHealth() {
  const [health, setHealth] =
    useState<SystemHealth>(initialState);

  useEffect(() => {
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    let controller: AbortController;

    async function checkHealth() {
      controller = new AbortController();

      const timeout = setTimeout(() => {
        controller.abort();
      }, 8000);

      try {
        const data = await fetchSystemHealth(
          controller.signal
        );

        if (disposed) return;

        setHealth({
          api: "connected",
          postgres: data.dependencies.postgres,
          redis: data.dependencies.redis,
          lastChecked: data.timestamp,
          error: null,
        });
      } catch {
        if (disposed) return;

        setHealth({
          api: "disconnected",
          postgres: "unknown",
          redis: "unknown",
          lastChecked: new Date().toISOString(),
          error: "Unable to reach the StockRoom API.",
        });
      } finally {
        clearTimeout(timeout);

        if (!disposed) {
          timer = setTimeout(checkHealth, 10000);
        }
      }
    }

    void checkHealth();

    return () => {
      disposed = true;
      clearTimeout(timer);
      controller?.abort();
    };
  }, []);

  return health;
}
