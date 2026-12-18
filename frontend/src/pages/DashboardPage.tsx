import { useEffect, useState } from "react";
import {
  Activity, ArrowUpRight, Boxes, Building2, LayoutDashboard, LogOut,
  Package, RefreshCw, Search, Warehouse, ArrowLeftRight
} from "lucide-react";
import InventoryPanel from "../components/InventoryPanel";
import StatusCard from "../components/StatusCard";
import { useSystemHealth } from "../hooks/useSystemHealth";
import type { AuthSession } from "../services/auth.service";
import { fetchWorkspace, SessionExpiredError } from "../services/inventory.service";
import type { Workspace } from "../services/inventory.service";

const navigation = [
  { title: "Overview", icon: LayoutDashboard },
  { title: "Inventory", icon: Boxes },
  { title: "System health", icon: Activity }
] as const;
type Page = typeof navigation[number]["title"];

interface Props {
  session: AuthSession;
  onLogout: () => void;
  onUnauthorized: () => void;
  loggingOut: boolean;
  logoutError: string;
}

function Health() {
  const health = useSystemHealth();
  return <section>
    <div className="status-grid">
      <StatusCard title="Backend API" description="Application service" status={health.api} />
      <StatusCard title="PostgreSQL" description="Inventory database" status={health.postgres} />
      <StatusCard title="Redis" description="Login rate limits" status={health.redis} />
    </div>
    <p className="last-checked" role="status">
      {health.error || (health.lastChecked
        ? "Last checked " + new Date(health.lastChecked).toLocaleString()
        : "Checking connections…")}
    </p>
  </section>;
}

export default function DashboardPage({
  session, onLogout, onUnauthorized, loggingOut, logoutError
}: Props) {
  const [page, setPage] = useState<Page>("Overview");
  const [workspace, setWorkspace] = useState<Workspace | null>(null);
  const [failed, setFailed] = useState(false);
  const [revision, setRevision] = useState(0);
  const [site, setSite] = useState("");
  const [query, setQuery] = useState("");

  useEffect(() => {
    let active = true;
    fetchWorkspace(session.token).then(data => {
      if (active) setWorkspace(data);
    }).catch(error => {
      if (!active) return;
      if (error instanceof SessionExpiredError) onUnauthorized();
      else setFailed(true);
    });
    return () => { active = false; };
  }, [session.token, onUnauthorized, revision]);

  function refresh() {
    setFailed(false);
    setWorkspace(null);
    setRevision(value => value + 1);
  }

  function navigate(next: Page, code = "") {
    if (page === next) return;
    if (next === "Overview" || next === "Inventory") refresh();
    setPage(next);
    setSite(code);
    window.scrollTo(0, 0);
  }

  const sites = workspace?.sites ?? [];
  const visible = sites.filter(s =>
    (s.code + " " + s.name).toLowerCase().includes(query.trim().toLowerCase()));
  const stats = [
    { title: "Catalog products", value: workspace?.products, icon: Package },
    { title: "Active sites", value: sites.length, icon: Warehouse },
    { title: "Movements at active sites", value: sites.reduce((n, s) => n + s.movements, 0), icon: ArrowLeftRight }
  ];
  return <div className="sr-shell">
    <aside className="sr-side">
      <div className="sr-brand"><Boxes size={30} />StockRoom</div>
      <nav aria-label="Workspace">
        {navigation.map(({ title, icon: Icon }) =>
          <button key={title} aria-current={page === title ? "page" : undefined}
            onClick={() => navigate(title)}><Icon size={18} />{title}</button>)}
      </nav>
      <div className="sr-profile">
        <strong>{session.user.name}</strong>
        <small>{workspace?.role.replaceAll("_", " ").toLowerCase()}</small>
        <button onClick={onLogout} disabled={loggingOut}>
          <LogOut size={16} />{loggingOut ? "Signing out…" : "Sign out"}
        </button>
      </div>
    </aside>
    <main className="sr-content">
      <header className="sr-head">
        <div>
          <div className="sr-company"><Building2 size={16} />{workspace?.company || "StockRoom"}</div>
          <h1>{page}</h1>
        </div>
        {page === "Overview" && workspace &&
          <button className="sr-refresh" onClick={refresh}><RefreshCw size={16}/>Refresh</button>}
      </header>
      {logoutError && <p role="alert" className="login-error">{logoutError}</p>}
      {page === "System health" ? <Health /> : failed ?
        <div role="alert" className="sr-message">Could not load your company and sites.
          <button className="sr-refresh" onClick={refresh}>Try again</button></div>
        : !workspace ? <p role="status">Loading company and sites…</p>
        : page === "Inventory" ? (
          sites.length ? <InventoryPanel token={session.token} sites={sites}
            initialSite={sites.some(s => s.code === site) ? site : ""}
            onUnauthorized={onUnauthorized} /> : <p>No active sites available.</p>
        ) : <>
          <div className="sr-stats">
            {stats.map(({title, value, icon: Icon}) =>
              <article key={title}><Icon size={21}/><span>{title}</span>
                <strong>{value?.toLocaleString()}</strong></article>)}
          </div>
          <section className="sr-sites">
            <div className="sr-toolbar">
              <h2>Company sites</h2>
              <label><Search size={17}/><input type="search" aria-label="Find a site"
                placeholder="Find a site" value={query} onChange={e => setQuery(e.target.value)} /></label>
            </div>
            <div className="sr-scroll">
              <table aria-label="Site inventory activity">
                <thead><tr><th>Site</th><th>Manual movements</th><th>Entries</th><th>Last movement</th><th>Inventory</th></tr></thead>
                <tbody>{visible.map(s => <tr key={s.code}>
                  <th scope="row"><span className="sr-code">{s.code}</span>{s.name !== s.code && s.name}</th>
                  <td><span className={s.canRecord ? "sr-write" : ""}>{s.canRecord ? "Can record" : "Read only"}</span></td>
                  <td>{s.movements.toLocaleString()}</td>
                  <td>{s.lastMovement ? new Date(s.lastMovement).toLocaleString() : "No movements"}</td>
                  <td><button aria-label={"Open inventory for " + s.code}
                    onClick={() => navigate("Inventory", s.code)}>Open <ArrowUpRight size={16}/></button></td>
                </tr>)}</tbody>
              </table>
            </div>
            {!visible.length && <p className="sr-message" role="status">
              {sites.length ? "No matching sites." : "No active sites available."}</p>}
          </section>
        </>}
    </main>
  </div>;
}
