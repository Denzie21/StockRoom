
import express from "express";
import cors from "cors";
import healthRoutes from "./routes/health.routes";
import orderRoutes from "./routes/order.routes";
import movementRoutes from "./routes/movement.routes";

const app = express();

app.use(
  cors({
    origin: "http://localhost:5173",
  })
);

app.use(express.json());

app.get("/", (_req, res) => {
  res.json({
    application: "StockRoom API",
    foundation: "v2-order-releases",
    releaseDelayMinutes: 15,
    message: "Welcome to StockRoom",
    version: "0.1.0",
  });
});

app.use("/api/health", healthRoutes);
app.use("/api", orderRoutes);

app.use("/api", movementRoutes);

export default app;
