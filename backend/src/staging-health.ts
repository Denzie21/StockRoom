
import express from "express";

const app = express();

const PORT = Number(process.env.PORT || 5000);

app.get("/", (_req, res) => {
  res.json({
    application: "StockRoom API",
    environment: "staging",
    mode: "health-check-only",
    message: "StockRoom staging API is running",
  });
});

app.get("/api/health", (_req, res) => {
  res.status(200).json({
    status: "ok",
    service: "stockroom-api",
    mode: "health-check-only",
    timestamp: new Date().toISOString(),
  });
});

app.get("/api/health/ready", (_req, res) => {
  res.status(503).json({
    status: "not_ready",
    service: "stockroom-api",
    dependencies: {
      postgres: "not_checked",
      redis: "not_checked",
    },
  });
});

app.listen(PORT, "0.0.0.0", () => {
  console.log("StockRoom staging API is running");
  console.log(`Port: ${PORT}`);
  console.log("Mode: health-check-only");
});
