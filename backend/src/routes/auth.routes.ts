
import { Router } from "express";

import type {
  Request,
  Response,
  NextFunction,
} from "express";

import {
  loginRateLimit,
} from "../middleware/login-rate-limit.middleware";

import {
  login,
  logout,
} from "../services/auth.service";

import {
  requireAuth,
  getAuthContext,
} from "../middleware/auth.middleware";

const router = Router();

router.use((_req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  next();
});

// Public login endpoint
router.post("/login", loginRateLimit, async (req, res) => {
  const result = await login(
    req.body?.email,
    req.body?.password
  );

  if (!result) {
    res.status(401).json({
      error: "Invalid email or password",
    });

    return;
  }

  res.status(200).json({
    message: "Login successful",
    ...result,
  });
});

// Protected user profile endpoint
router.get("/me", requireAuth, (_req, res) => {
  const { user } = getAuthContext(res);

  res.status(200).json({
    user,
  });
});

// Protected logout endpoint
router.post(
  "/logout",
  requireAuth,
  async (_req, res) => {
    const { token } = getAuthContext(res);

    await logout(token);

    res.status(200).json({
      message: "Logout successful",
    });
  }
);

// Authentication error handler
router.use(
  (
    error: unknown,
    _req: Request,
    res: Response,
    next: NextFunction
  ) => {
    if (res.headersSent) {
      next(error);
      return;
    }

    console.error(
      "Authentication request failed"
    );

    res.status(500).json({
      error: "Internal server error",
    });
  }
);

export default router;
