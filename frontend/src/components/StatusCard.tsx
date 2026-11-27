
import type {
  ConnectionStatus,
} from "../types/health.types";

interface StatusCardProps {
  title: string;
  description: string;
  status: ConnectionStatus;
}

export default function StatusCard({
  title,
  description,
  status,
}: StatusCardProps) {
  return (
    <article className="status-card">
      <div className="card-heading">
        <span className={`status-dot ${status}`} />
        <h2>{title}</h2>
      </div>

      <p>{description}</p>

      <span className={`status-label ${status}`}>
        {status}
      </span>
    </article>
  );
}
