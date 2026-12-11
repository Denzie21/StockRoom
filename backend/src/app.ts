
import express from "express";
import cors from "cors";

import { env } from "./config/env";

import healthRoutes from "./routes/health.routes";
import authRoutes from "./routes/auth.routes";
import userAdministrationRoutes from "./routes/user-administration.routes";
import movementRoutes from "./routes/movement.routes";
import productRoutes from "./routes/product.routes";
import productMovementRoutes from "./routes/product-movement.routes";
import stockRoutes from "./routes/stock.routes";
import purchaseOrderRoutes from "./routes/purchase-order.routes";
import receiptRoutes from "./routes/receipt.routes";
import transferRoutes from "./routes/transfer.routes";
import transferRequestRoutes from "./routes/transfer-request.routes";
import stockCountRoutes from "./routes/stock-count.routes";
import steelCutRoutes from "./routes/steel-cut.routes";
import offcutRoutes from "./routes/offcut.routes";
import { regradeRoutes, stockGradeRoutes, regradeRequestRoutes } from "./routes/stock-grading.routes";
import { receiptCostRoutes, damagedStockRoutes, regradeCostAllocationRoutes } from "./routes/receipt-cost.routes";
import { steelRegradeRoutes, steelStockGradeRoutes } from "./routes/steel-stock-grading.routes";

import { clientImportRoutes } from "./routes/client-import.routes";

import { clientImportWorkbookRoutes } from "./routes/client-import-workbook.routes";

const app = express();

// ============================================
// 1. SECURITY CONFIGURATION
// ============================================

app.disable("x-powered-by");

app.set("trust proxy", false);

// ============================================
// 2. ENVIRONMENT CONFIGURATION
// ============================================

const isProduction =
  env.NODE_ENV === "production";

const teamApiEnabled =
  env.NODE_ENV === "development" ||
  env.NODE_ENV === "test" ||
  (
    isProduction &&
    process.env.ENABLE_TEAM_API === "true"
  );

// ============================================
// 3. CORS CONFIGURATION
// ============================================

const allowedOrigins: string[] = [];

if (!isProduction) {
  allowedOrigins.push(
    "http://localhost:5173"
  );
}

if (isProduction) {
  const frontendUrl =
    process.env.FRONTEND_URL?.trim();

  if (frontendUrl) {
    const parsed = new URL(frontendUrl);

    if (
      parsed.protocol !== "https:" ||
      parsed.pathname !== "/" ||
      parsed.search ||
      parsed.hash ||
      parsed.username ||
      parsed.password
    ) {
      throw new Error(
        "FRONTEND_URL must be a valid HTTPS origin"
      );
    }

    allowedOrigins.push(parsed.origin);
  }

  if (
    teamApiEnabled &&
    allowedOrigins.length === 0
  ) {
    throw new Error(
      "FRONTEND_URL is required when the production team API is enabled"
    );
  }
}

app.use(
  cors({
    origin: allowedOrigins,
    exposedHeaders: ["Retry-After"],
  })
);

// ============================================
// 4. REQUEST PROCESSING
// ============================================

app.use(
  express.json({
    limit: "16kb",
  })
);

// ============================================
// 5. ROOT ENDPOINT
// ============================================

app.get("/", (_req, res) => {
  res.status(200).json({
    message: "Welcome to StockRoom API",
    service: "stockroom-api",
    version: "0.1.0",
    status: "ok",
  });
});

// ============================================
// 6. PUBLIC HEALTH ENDPOINTS
// ============================================

app.use("/api/health", healthRoutes);
app.use("/api/v1/health", healthRoutes);

// ============================================
// 7. PROTECTED APPLICATION ENDPOINTS
// ============================================

if (teamApiEnabled) {
  app.use("/api/auth", authRoutes);
  app.use("/api/v1/auth", authRoutes);
  app.use("/api/v1", (req, res, next) => {
    if (/^\/(?:users|sites)(?:\/|$)/.test(req.path)) {
      userAdministrationRoutes(req, res, next);
      return;
    }
    next();
  });

  app.use("/api/v1/imports", clientImportWorkbookRoutes);
  app.use("/api/v1/imports", clientImportRoutes);

  app.use("/api", movementRoutes);
  app.use("/api/v1/products", productRoutes);
  app.use("/api/v1/movements", productMovementRoutes);
  app.use("/api/v1/stock", stockRoutes);
  app.use("/api/v1/purchase-orders", purchaseOrderRoutes);
  app.use("/api/v1/receipts", receiptRoutes);
  app.use("/api/v1/transfers", transferRoutes);
  app.use("/api/v1/transfer-requests", transferRequestRoutes);
  app.use("/api/v1/counts", stockCountRoutes);
  app.use("/api/v1/cuts", steelCutRoutes);
  app.use("/api/v1/offcuts", offcutRoutes);
  app.use("/api/v1/regrades", regradeRoutes);
  app.use("/api/v1/stock-grades", stockGradeRoutes);
  app.use("/api/v1/regrade-requests", regradeRequestRoutes);
  app.use("/api/v1/receipt-costs", receiptCostRoutes);
  app.use("/api/v1/damaged-stock", damagedStockRoutes);
  app.use("/api/v1/regrade-cost-allocations", regradeCostAllocationRoutes);
  app.use("/api/v1/steel-regrades", steelRegradeRoutes);
  app.use("/api/v1/steel-stock-grades", steelStockGradeRoutes);
}

// ============================================
// 8. APPLICATION EXPORT
// ============================================

export default app;
