
import express from "express";
import cors from "cors";

import { env } from "./config/env";
import healthRoutes from "./routes/health.routes";
import movementRoutes from "./routes/movement.routes";

const app = express();

const allowedOrigins = [
  "http://localhost:5173",
  process.env.FRONTEND_URL,
].filter(
  (origin): origin is string =>
    Boolean(origin)
);

app.use(
  cors({
    origin: allowedOrigins,
  })
);

app.use(express.json());

app.get("/", (_req, res) => {
  res.json({
    application: "StockRoom API",
    message: "Welcome to StockRoom",
    version: "0.1.0",
  });
});

app.use("/api/health", healthRoutes);

// Restrict inventory routes until authentication
// has been implemented.
if (
  env.NODE_ENV === "development" ||
  env.NODE_ENV === "test"
) {
  app.use("/api", movementRoutes);
}

export default app;
