
import type {
  Request,
  Response,
  NextFunction,
} from "express";

import {
  getAuthenticatedUser,
} from "../services/auth.service";

type AuthenticatedUser = NonNullable<
  Awaited<ReturnType<typeof getAuthenticatedUser>>
>;

interface AuthContext {
  token: string;
  user: AuthenticatedUser;
}

function getBearerToken(
  req: Request
): string | null {
  const authorization =
    req.get("authorization");

  const match = authorization?.match(
    /^Bearer ([a-f0-9]{64})$/i
  );

  return match?.[1] ?? null;
}

function rejectUnauthorized(
  res: Response
): void {
  res.setHeader(
    "WWW-Authenticate",
    "Bearer"
  );

  res.status(401).json({
    error: "Authentication required",
  });
}

export async function requireAuth(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  res.setHeader(
    "Cache-Control",
    "no-store"
  );

  try {
    const token = getBearerToken(req);

    if (!token) {
      rejectUnauthorized(res);
      return;
    }

    const user =
      await getAuthenticatedUser(token);

    if (!user) {
      rejectUnauthorized(res);
      return;
    }

    res.locals.auth = {
      token,
      user,
    } satisfies AuthContext;

    next();

  } catch (error) {
    next(error);
  }
}

export function getAuthContext(
  res: Response
): AuthContext {
  const auth =
    res.locals.auth as AuthContext | undefined;

  if (!auth) {
    throw new Error(
      "Authentication context is missing"
    );
  }

  return auth;
}
