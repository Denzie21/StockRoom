
import type {
  StockMovement,
} from "../services/inventory.service";

interface InventoryAnalyticsProps {
  movements: StockMovement[];
}

export default function InventoryAnalytics({
  movements,
}: InventoryAnalyticsProps) {
  const received = movements.reduce(
    (sum, movement) =>
      sum + Math.max(0, movement.quantity),
    0
  );

  const dispatched = movements.reduce(
    (sum, movement) =>
      sum + Math.max(0, -movement.quantity),
    0
  );

  const totalVolume = received + dispatched;

  const incomingShare =
    totalVolume > 0
      ? (received / totalVolume) * 100
      : 0;

  const outgoingShare =
    totalVolume > 0
      ? (dispatched / totalVolume) * 100
      : 0;

  const chronological = [...movements].sort(
    (first, second) =>
      Date.parse(first.createdAt) -
      Date.parse(second.createdAt) ||
      first.id.localeCompare(second.id)
  );

  let runningBalance = 0;

  const history = [
    {
      label: "Initial",
      balance: 0,
    },
    ...chronological.map((movement, index) => {
      runningBalance += movement.quantity;

      return {
        label: `Movement ${index + 1}`,
        balance: runningBalance,
      };
    }),
  ];

  // Display the most recent 20 movements.
  // Balances still include all earlier records.
  const visibleHistory = history.slice(-21);

  const minimum = Math.min(
    0,
    ...visibleHistory.map(
      (point) => point.balance
    )
  );

  const maximum = Math.max(
    1,
    ...visibleHistory.map(
      (point) => point.balance
    )
  );

  const range = maximum - minimum;

  const points = visibleHistory.map(
    (point, index) => ({
      ...point,

      x:
        55 +
        (index /
          Math.max(
            1,
            visibleHistory.length - 1
          )) *
        590,

      y:
        180 -
        ((point.balance - minimum) /
          range) *
        150,
    })
  );

  const linePath = points
    .map(
      (point, index) =>
        `${index === 0 ? "M" : "L"} ${point.x} ${point.y}`
    )
    .join(" ");

  const stats = [
    {
      label: "Total movement volume",
      value: totalVolume.toLocaleString(),
    },
    {
      label: "Net stock movement",
      value: (
        received - dispatched
      ).toLocaleString(),
    },
    {
      label: "Incoming share",
      value: `${incomingShare.toFixed(1)}%`,
    },
    {
      label: "Outgoing share",
      value: `${outgoingShare.toFixed(1)}%`,
    },
  ];

  return (
    <section className="analytics-panel">
      <span className="eyebrow">
        INVENTORY INTELLIGENCE
      </span>

      <h3>Inventory analytics</h3>

      <p className="inventory-description">
        Movement distribution and historical
        stock balances for the selected item
        and warehouse.
      </p>

      <div className="analytics-stats">
        {stats.map((stat) => (
          <article
            className="analytics-stat"
            key={stat.label}
          >
            <span>{stat.label}</span>
            <strong>{stat.value}</strong>
          </article>
        ))}
      </div>

      {movements.length === 0 ? (
        <p className="inventory-empty">
          Record stock movements to generate
          inventory analytics.
        </p>
      ) : (
        <>
          <div className="analytics-card">
            <h4>Movement distribution</h4>

            <div className="analytics-legend">
              <span className="analytics-in">
                Incoming: {received.toLocaleString()}
              </span>

              <span className="analytics-out">
                Outgoing: {dispatched.toLocaleString()}
              </span>
            </div>

            <div
              className="analytics-distribution"
              role="img"
              aria-label={
                `${incomingShare.toFixed(1)} percent incoming, ` +
                `${outgoingShare.toFixed(1)} percent outgoing`
              }
            >
              <div
                className="distribution-in"
                style={{
                  width: `${incomingShare}%`,
                }}
              />

              <div
                className="distribution-out"
                style={{
                  width: `${outgoingShare}%`,
                }}
              />
            </div>

            <div className="analytics-legend">
              <span>
                {incomingShare.toFixed(1)}%
              </span>

              <span>
                {outgoingShare.toFixed(1)}%
              </span>
            </div>
          </div>

          <div className="analytics-card">
            <h4>Stock balance trend</h4>

            <p className="analytics-note">
              Showing up to the last 20 movements.
            </p>

            <div className="analytics-chart">
              <svg
                viewBox="0 0 680 220"
                role="img"
                aria-label="Historical stock balance trend"
              >
                {[0, 1, 2, 3, 4].map((step) => {
                  const value =
                    minimum + (range * step) / 4;

                  const y = 180 - step * 37.5;

                  return (
                    <g key={step}>
                      <line
                        x1="55"
                        x2="645"
                        y1={y}
                        y2={y}
                        stroke="#334155"
                        strokeDasharray="5 5"
                      />

                      <text
                        x="47"
                        y={y + 4}
                        textAnchor="end"
                        fill="#94a3b8"
                        fontSize="10"
                      >
                        {Number(value.toFixed(1))}
                      </text>
                    </g>
                  );
                })}

                <path
                  d={linePath}
                  fill="none"
                  stroke="#34d399"
                  strokeWidth="3"
                  strokeLinejoin="round"
                  strokeLinecap="round"
                />

                {points.map((point, index) => (
                  <g key={index}>
                    <circle
                      cx={point.x}
                      cy={point.y}
                      r="4"
                      fill="#5eead4"
                    >
                      <title>
                        {point.label}:{" "}
                        {point.balance} units
                      </title>
                    </circle>
                  </g>
                ))}

                <text
                  x="55"
                  y="207"
                  fill="#94a3b8"
                  fontSize="11"
                >
                  Earlier
                </text>

                <text
                  x="645"
                  y="207"
                  textAnchor="end"
                  fill="#94a3b8"
                  fontSize="11"
                >
                  Latest
                </text>
              </svg>
            </div>

            <p className="analytics-note">
              Latest calculated balance:{" "}
              <strong>
                {runningBalance.toLocaleString()} units
              </strong>
            </p>
          </div>
        </>
      )}
    </section>
  );
}
