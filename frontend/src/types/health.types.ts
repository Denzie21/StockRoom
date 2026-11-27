
export type ConnectionStatus =
  | "connected"
  | "disconnected"
  | "checking"
  | "unknown";

export interface ReadinessResponse {
  status: "ready" | "unavailable";
  service: string;

  dependencies: {
    postgres: "connected" | "disconnected";
    redis: "connected" | "disconnected";
  };

  timestamp: string;
}

export interface SystemHealth {
  api: ConnectionStatus;
  postgres: ConnectionStatus;
  redis: ConnectionStatus;
  lastChecked: string | null;
  error: string | null;
}
