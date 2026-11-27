
import type {
  ReadinessResponse,
} from "../types/health.types";

const API_URL =
  import.meta.env.VITE_API_URL ||
  "http://localhost:5000";

export async function fetchSystemHealth(
  signal?: AbortSignal
): Promise<ReadinessResponse> {
  const response = await fetch(
    `${API_URL}/api/health/ready`,
    { signal }
  );

  if (!response.ok && response.status !== 503) {
    throw new Error(
      `API request failed: ${response.status}`
    );
  }

  const data: ReadinessResponse =
    await response.json();

  if (
    data.service !== "stockroom-api" ||
    !data.dependencies
  ) {
    throw new Error("Invalid API response");
  }

  return data;
}
