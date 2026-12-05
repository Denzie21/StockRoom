
import { useState } from "react";
import type { FormEvent } from "react";

import {
  login,
} from "../services/auth.service";

import type {
  AuthSession,
} from "../services/auth.service";

interface LoginPageProps {
  onLogin: (session: AuthSession) => void;
  notice?: string;
}

export default function LoginPage({
  onLogin,
  notice,
}: LoginPageProps) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");

  const [showPassword, setShowPassword] =
    useState(false);

  const [loading, setLoading] =
    useState(false);

  const [error, setError] = useState("");

  async function handleSubmit(
    event: FormEvent<HTMLFormElement>
  ) {
    event.preventDefault();

    if (loading) return;

    setError("");
    setLoading(true);

    try {
      const session = await login(
        email.trim(),
        password
      );

      onLogin(session);
    } catch (error) {
      setError(
        error instanceof TypeError ||
          (error instanceof DOMException &&
            error.name === "TimeoutError")
          ? "Unable to connect to StockRoom. Please try again."
          : error instanceof Error
            ? error.message
            : "Unable to sign in."
      );
    } finally {
      setPassword("");
      setLoading(false);
    }
  }

  return (
    <main className="login-layout">
      <section className="login-introduction">
        <div className="login-brand">
          <div className="brand-mark">SR</div>
          <span>StockRoom</span>
        </div>

        <span className="login-eyebrow">
          INTELLIGENT INVENTORY MANAGEMENT
        </span>

        <h1>
          Your inventory.
          <span>Under control.</span>
        </h1>

        <p className="login-description">
          Manage warehouse operations, monitor
          inventory balances and track every
          stock movement from one secure workspace.
        </p>

        <div className="login-features">
          <div>✓ Secure team authentication</div>
          <div>✓ Database-backed inventory</div>
          <div>✓ Auditable stock movements</div>
        </div>

        <p className="login-environment">
          StockRoom Inventory Management Platform
        </p>
      </section>

      <section className="login-card">
        <span className="login-eyebrow">
          TEAM WORKSPACE
        </span>

        <h2>Welcome back</h2>

        <p className="login-subtitle">
          Sign in to your StockRoom account.
        </p>

        {notice && (
          <div className="login-notice" role="status">
            {notice}
          </div>
        )}

        {error && (
          <div className="login-error" role="alert">
            {error}
          </div>
        )}

        <form
          className="login-form"
          onSubmit={handleSubmit}
          aria-busy={loading}
        >
          <label htmlFor="email">
            Email address
          </label>

          <input
            id="email"
            type="email"
            autoComplete="username"
            placeholder="team@example.com"
            value={email}
            maxLength={254}
            onChange={(event) =>
              setEmail(event.target.value)
            }
            required
            disabled={loading}
          />

          <label htmlFor="password">
            Password
          </label>

          <div className="password-field">
            <input
              id="password"
              type={
                showPassword ? "text" : "password"
              }
              autoComplete="current-password"
              placeholder="Enter your password"
              value={password}
              onChange={(event) =>
                setPassword(event.target.value)
              }
              required
              disabled={loading}
            />

            <button
              type="button"
              className="password-toggle"
              aria-label={
                showPassword
                  ? "Hide password"
                  : "Show password"
              }
              onClick={() =>
                setShowPassword(!showPassword)
              }
            >
              {showPassword ? "Hide" : "Show"}
            </button>
          </div>

          <button
            className="login-submit"
            type="submit"
            disabled={loading}
          >
            {loading
              ? "Authenticating..."
              : "Sign in to StockRoom →"}
          </button>
        </form>

        <p className="login-footer">
          Authorized team members only
        </p>
      </section>
    </main>
  );
}
