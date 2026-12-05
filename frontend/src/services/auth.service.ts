
const API_URL = (
  import.meta.env.VITE_API_URL ||
  "http://localhost:5000"
).replace(/\/+$/, "");

export interface AuthUser {
  id: string;
  name: string;
  email: string;
}

export interface AuthSession {
  token: string;
  expiresAt: string;
  user: AuthUser;
}

export async function login(
  email: string,
  password: string
): Promise<AuthSession> {
  const response = await fetch(
    `${API_URL}/api/auth/login`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        email,
        password,
      }),
      signal: AbortSignal.timeout(15000),
    }
  );

  if (response.status === 401) {
    throw new Error(
      "Invalid email or password."
    );
  }

  if (response.status === 429) {
    const retryAfter = Number(
      response.headers.get("Retry-After") || 60
    );

    throw new Error(
      `Too many login attempts. Try again in ${Number.isFinite(retryAfter)
        ? retryAfter
        : 60
      } seconds.`
    );
  }

  if (response.status === 503) {
    throw new Error(
      "Login is temporarily unavailable. Please try again."
    );
  }

  if (!response.ok) {
    throw new Error(
      "Unable to sign in. Please try again."
    );
  }

  const data = await response.json();

  if (
    typeof data?.token !== "string" ||
    !/^[a-f0-9]{64}$/.test(data.token) ||
    typeof data.expiresAt !== "string" ||
    !Number.isFinite(Date.parse(data.expiresAt)) ||
    Date.parse(data.expiresAt) <= Date.now() ||
    typeof data.user?.id !== "string" ||
    typeof data.user?.name !== "string" ||
    typeof data.user?.email !== "string"
  ) {
    throw new Error(
      "Invalid authentication response."
    );
  }

  return {
    token: data.token,
    expiresAt: data.expiresAt,
    user: data.user,
  };
}

export async function verifySession(
  token: string
): Promise<boolean> {
  const response = await fetch(
    `${API_URL}/api/auth/me`,
    {
      headers: {
        Authorization: `Bearer ${token}`,
      },
      signal: AbortSignal.timeout(10000),
    }
  );

  if (response.status === 401) {
    return false;
  }

  if (!response.ok) {
    throw new Error(
      "Unable to verify session."
    );
  }

  return true;
}

export async function logout(
  token: string
): Promise<void> {
  const response = await fetch(
    `${API_URL}/api/auth/logout`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
      },
      signal: AbortSignal.timeout(10000),
    }
  );

  if (
    !response.ok &&
    response.status !== 401
  ) {
    throw new Error(
      "Unable to sign out. Please try again."
    );
  }
}
