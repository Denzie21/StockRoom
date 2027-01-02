
import { Pool } from "pg";
import { env } from "./env";

export const postgresPool = new Pool({
  ...env.postgres,

  max: 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 5000,
  query_timeout: 5000,
});

postgresPool.on("error", (error) => {
  console.error("PostgreSQL pool error:", error.message);
});

export async function checkPostgresConnection(): Promise<boolean> {
  try {
    await postgresPool.query("SELECT 1");

    return true;
  } catch (error) {
    console.error("PostgreSQL connection failed:", error);

    return false;
  }
}
