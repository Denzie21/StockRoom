
import { useCallback, useEffect, useState } from "react";

import DashboardPage from "./pages/DashboardPage";
import LoginPage from "./pages/LoginPage";


import {
  logout,
  verifySession,
} from "./services/auth.service";

import type {
  AuthSession,
} from "./services/auth.service";

import "./App.css";
import "./Auth.css";
import "./Workspace.css";

function App() {
  const [session, setSession] =
    useState<AuthSession | null>(null);

  const [notice, setNotice] =
    useState("");

  const [logoutError, setLogoutError] =
    useState("");

  const [loggingOut, setLoggingOut] =
    useState(false);

  // Handle successful authentication.
  function handleLogin(
    authenticatedSession: AuthSession
  ) {
    setNotice("");
    setLogoutError("");
    setSession(authenticatedSession);
  }

  // Handle invalid or expired sessions.
  const handleUnauthorized = useCallback(() => {
    setSession(null);
    setLogoutError("");

    setNotice(
      "Your session has expired or is no longer valid. Please sign in again."
    );
  }, []);

  // Monitor session expiration and validity.
  useEffect(() => {
    if (!session) return;

    let active = true;

    function expireSession() {
      if (!active) return;

      setSession(null);
      setLogoutError("");

      setNotice(
        "Your session has expired or is no longer valid. Please sign in again."
      );
    }

    const remainingTime =
      Date.parse(session.expiresAt) -
      Date.now();

    const expirationTimer = setTimeout(
      expireSession,
      Math.max(0, remainingTime)
    );

    const token = session.token;

    // Verify the active session every minute.
    const verificationTimer = setInterval(
      async () => {
        try {
          const valid =
            await verifySession(token);

          if (active && !valid) {
            expireSession();
          }
        } catch {
          // Temporary network failures do not
          // automatically terminate the session.
        }
      },
      60000
    );

    return () => {
      active = false;

      clearTimeout(expirationTimer);
      clearInterval(verificationTimer);
    };
  }, [session]);

  // Securely revoke the session on logout.
  async function handleLogout() {
    if (!session || loggingOut) return;

    setLoggingOut(true);
    setLogoutError("");

    try {
      await logout(session.token);

      setSession(null);

      setNotice(
        "You have signed out successfully."
      );
    } catch {
      setLogoutError(
        "Unable to sign out. Check your connection and try again."
      );
    } finally {
      setLoggingOut(false);
    }
  }

  // Display the login page when unauthenticated.
  if (!session) {
    return (
      <LoginPage
        onLogin={handleLogin}
        notice={notice}
      />
    );
  }

  return (
    <DashboardPage
      key={session.token}
      session={session}
      onUnauthorized={handleUnauthorized}
      onLogout={handleLogout}
      loggingOut={loggingOut}
      logoutError={logoutError}
    />
  );
}

export default App;
