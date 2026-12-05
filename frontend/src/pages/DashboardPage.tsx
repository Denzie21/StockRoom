import type { ReactNode } from "react";
import StatusCard from "../components/StatusCard";
import { useSystemHealth } from "../hooks/useSystemHealth";

export default function DashboardPage({
  inventory,
}: {
  inventory?: ReactNode;
}) {
  const health = useSystemHealth();

  const allConnected =
    health.api === "connected" &&
    health.postgres === "connected" &&
    health.redis === "connected";

  const checking = health.api === "checking";

  return (
    <div className="dashboard">
      <header className="header">
        <div>
          <h2 className="brand">StockRoom</h2>
          <span className="muted">
            Inventory Management Platform
          </span>
        </div>

        <span className="version">v0.1.0</span>
      </header>

      <main className="container">
        <section className="welcome">
          <span className="eyebrow">
            SYSTEM OVERVIEW
          </span>

          <h1>Welcome to StockRoom</h1>

          <p>
            Monitor your application and
            infrastructure connectivity.
          </p>
        </section>

        <section
          className={`system-banner ${allConnected ? "healthy" : "warning"
            }`}
          aria-live="polite"
        >
          <h3>
            {checking
              ? "Checking system status..."
              : allConnected
                ? "All systems operational"
                : "System requires attention"}
          </h3>

          <p>
            {health.error ||
              "Automatic infrastructure monitoring"}
          </p>
        </section>

        <section className="status-grid">
          <StatusCard
            title="Backend API"
            description="Node.js 22 + Express"
            status={health.api}
          />

          <StatusCard
            title="PostgreSQL"
            description="Primary relational database"
            status={health.postgres}
          />

          <StatusCard
            title="Redis"
            description="Cache and temporary storage"
            status={health.redis}
          />
        </section>

        <p className="last-checked">
          Last checked:{" "}
          {health.lastChecked
            ? new Date(
              health.lastChecked
            ).toLocaleString()
            : "Waiting for response"}
        </p>
        {inventory}
        <section className="modules">
          <h2>Upcoming modules</h2>

          <div className="status-grid">
            {["Products", "Analytics"].map(
              (module) => (
                <article
                  className="status-card"
                  key={module}
                >
                  <h2>{module}</h2>
                  <p>Coming soon</p>
                </article>
              )
            )}
          </div>
        </section>
      </main>

      <footer className="footer">
        StockRoom · Development Environment
      </footer>
    </div>
  );
}
