import InventoryAnalytics from "./InventoryAnalytics";
import InventoryDirectory from "./InventoryDirectory";
import { useState } from "react";
import type { FormEvent } from "react";

import {
  fetchStockOnHand,
  fetchMovements,
  recordStockMovement,
  SessionExpiredError,
} from "../services/inventory.service";

import type {
  StockMovement,
  StockOnHand,
} from "../services/inventory.service";

interface InventoryPanelProps {
  token: string;
  onUnauthorized: () => void;
}

export default function InventoryPanel({
  token,
  onUnauthorized,
}: InventoryPanelProps) {
  const [itemId, setItemId] = useState("");
  const [siteId, setSiteId] = useState("SITE-001");

  const [stock, setStock] =
    useState<StockOnHand | null>(null);

  const [movements, setMovements] =
    useState<StockMovement[]>([]);

  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);

  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");

  const [movementType, setMovementType] =
    useState<"incoming" | "outgoing">("incoming");

  const [quantityInput, setQuantityInput] =
    useState("");

  const busy = loading || saving;

  const quantity = Number(quantityInput);

  const validQuantity =
    Number.isInteger(quantity) &&
    quantity > 0 &&
    quantity <= 2147483647;

  const scopeMatches =
    stock !== null &&
    stock.itemId === itemId.trim() &&
    stock.siteId === siteId.trim();

  const projectedStock = stock
    ? stock.quantity +
    (movementType === "incoming"
      ? quantity
      : -quantity)
    : 0;

  const received = movements
    .filter((movement) => movement.quantity > 0)
    .reduce(
      (sum, movement) =>
        sum + movement.quantity,
      0
    );

  const dispatched = movements
    .filter((movement) => movement.quantity < 0)
    .reduce(
      (sum, movement) =>
        sum + Math.abs(movement.quantity),
      0
    );

  async function loadInventory(
    selectedItem: string,
    selectedSite: string
  ) {
    const [stockResult, movementResult] =
      await Promise.all([
        fetchStockOnHand(
          token,
          selectedItem,
          selectedSite
        ),
        fetchMovements(
          token,
          selectedItem,
          selectedSite
        ),
      ]);

    setStock(stockResult);
    setMovements(movementResult);
  }


  async function searchInventory(
    selectedItem: string,
    selectedSite: string
  ) {
    if (busy) return;

    setError("");
    setSuccess("");

    if (!selectedItem || !selectedSite) {
      setError("Enter an item ID and site ID.");
      return;
    }

    setItemId(selectedItem);
    setSiteId(selectedSite);

    setLoading(true);
    setStock(null);
    setMovements([]);
    setQuantityInput("");
    setMovementType("incoming");

    try {
      await loadInventory(
        selectedItem,
        selectedSite
      );
    } catch (error) {
      if (error instanceof SessionExpiredError) {
        onUnauthorized();
        return;
      }

      setError(
        "Unable to load inventory. Please try again."
      );
    } finally {
      setLoading(false);
    }
  }

  async function handleSearch(
    event: FormEvent<HTMLFormElement>
  ) {
    event.preventDefault();

    await searchInventory(
      itemId.trim(),
      siteId.trim()
    );
  }


  async function handleRecordMovement(
    event: FormEvent<HTMLFormElement>
  ) {
    event.preventDefault();

    if (!stock || busy || !scopeMatches) return;

    setError("");
    setSuccess("");

    if (!validQuantity) {
      setError(
        "Enter a positive whole-number quantity."
      );
      return;
    }

    const signedQuantity =
      movementType === "incoming"
        ? quantity
        : -quantity;

    const selectedItem = stock.itemId;
    const selectedSite = stock.siteId;

    setSaving(true);

    let recorded = false;

    try {
      await recordStockMovement(token, {
        itemId: selectedItem,
        siteId: selectedSite,
        quantity: signedQuantity,
      });

      recorded = true;

      setQuantityInput("");

      setSuccess(
        "Stock movement recorded successfully."
      );

      await loadInventory(
        selectedItem,
        selectedSite
      );
    } catch (error) {
      if (error instanceof SessionExpiredError) {
        onUnauthorized();
        return;
      }

      setStock(null);
      setMovements([]);

      setError(
        recorded
          ? "Movement saved, but inventory refresh failed. Search again."
          : "Unable to confirm the movement. Search inventory and check the history before retrying."
      );
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="inventory-panel">
      <span className="eyebrow">
        INVENTORY MANAGEMENT
      </span>

      <h2>Inventory overview</h2>

      <p className="inventory-description">
        View stock balances, manage inventory
        and track warehouse movements.
      </p>

      <InventoryDirectory
        token={token}
        disabled={busy}
        onUnauthorized={onUnauthorized}
        onSelect={(selectedItem, selectedSite) => {
          void searchInventory(
            selectedItem,
            selectedSite
          );
        }}
      />
      {/* Inventory search */}
      <form
        className="inventory-search"
        onSubmit={handleSearch}
      >
        <div>
          <label htmlFor="inventory-item">
            Item ID
          </label>

          <input
            id="inventory-item"
            value={itemId}
            placeholder="Enter item ID"
            maxLength={128}
            disabled={busy}
            onChange={(event) =>
              setItemId(event.target.value)
            }
            required
          />
        </div>

        <div>
          <label htmlFor="inventory-site">
            Warehouse / Site
          </label>

          <input
            id="inventory-site"
            value={siteId}
            maxLength={128}
            disabled={busy}
            onChange={(event) =>
              setSiteId(event.target.value)
            }
            required
          />
        </div>

        <button
          type="submit"
          className="inventory-button"
          disabled={busy}
        >
          {loading
            ? "Loading..."
            : "Search inventory"}
        </button>
      </form>

      {success && (
        <p className="movement-success" role="status">
          {success}
        </p>
      )}

      {error && (
        <p className="login-error" role="alert">
          {error}
        </p>
      )}

      {stock && (
        <>
          <p className="inventory-scope">
            {stock.itemId} · {stock.siteId}
          </p>

          {/* Inventory summary */}
          <div className="inventory-stats">
            {[
              {
                label: "Stock on hand",
                value: stock.quantity,
              },
              {
                label: "Stock received",
                value: received,
              },
              {
                label: "Stock dispatched",
                value: dispatched,
              },
              {
                label: "Total movements",
                value: movements.length,
              },
            ].map((stat) => (
              <article
                className="inventory-stat"
                key={stat.label}
              >
                <span>{stat.label}</span>

                <strong>
                  {stat.value.toLocaleString()}
                </strong>
              </article>
            ))}
          </div>
          <InventoryAnalytics movements={movements} />
          {/* Stock movement creation */}
          <section className="movement-create">
            <span className="eyebrow">
              WAREHOUSE OPERATIONS
            </span>

            <h3>Record stock movement</h3>

            <p className="inventory-description">
              Record incoming or outgoing inventory.
              Every transaction is permanently audited.
            </p>

            <p className="inventory-scope">
              Selected item: {stock.itemId}
              {" · "}
              Site: {stock.siteId}
            </p>

            {!scopeMatches && (
              <p className="movement-warning">
                Search the new item and site before
                recording a movement.
              </p>
            )}

            <form
              className="movement-form"
              onSubmit={handleRecordMovement}
              aria-busy={saving}
            >
              <div>
                <label htmlFor="movement-type">
                  Movement type
                </label>

                <select
                  id="movement-type"
                  value={movementType}
                  disabled={busy || !scopeMatches}
                  onChange={(event) =>
                    setMovementType(
                      event.target.value === "outgoing"
                        ? "outgoing"
                        : "incoming"
                    )
                  }
                >
                  <option value="incoming">
                    Incoming stock
                  </option>

                  <option value="outgoing">
                    Outgoing stock
                  </option>
                </select>
              </div>

              <div>
                <label htmlFor="movement-quantity">
                  Quantity
                </label>

                <input
                  id="movement-quantity"
                  type="number"
                  min="1"
                  max="2147483647"
                  step="1"
                  placeholder="Enter quantity"
                  value={quantityInput}
                  disabled={busy || !scopeMatches}
                  onChange={(event) =>
                    setQuantityInput(
                      event.target.value
                    )
                  }
                  required
                />
              </div>

              <button
                type="submit"
                className="inventory-button"
                disabled={
                  busy ||
                  !validQuantity ||
                  !scopeMatches
                }
              >
                {saving
                  ? "Recording..."
                  : "Record movement"}
              </button>
            </form>

            {validQuantity && scopeMatches && (
              <div className="movement-preview">
                <span>Projected stock on hand</span>

                <strong>
                  {projectedStock.toLocaleString()} units
                </strong>

                {projectedStock < 0 && (
                  <p className="movement-warning">
                    Warning: this movement would
                    produce negative stock.
                  </p>
                )}
              </div>
            )}

            <p className="movement-audit-note">
              ✓ Your authenticated identity and
              transaction timestamp are recorded
              automatically.
            </p>
          </section>

          {/* Stock movement history */}
          <h3 className="movement-heading">
            Stock movement history
          </h3>

          {movements.length === 0 ? (
            <p className="inventory-empty">
              No movements recorded for this
              item and warehouse.
            </p>
          ) : (
            <div className="movement-table-wrapper">
              <table className="movement-table">
                <thead>
                  <tr>
                    <th>Item</th>
                    <th>Site</th>
                    <th>Movement</th>
                    <th>Quantity</th>
                    <th>Actor ID</th>
                    <th>Recorded at</th>
                  </tr>
                </thead>

                <tbody>
                  {movements.map((movement) => (
                    <tr key={movement.id}>
                      <td>{movement.itemId}</td>
                      <td>{movement.siteId}</td>

                      <td>
                        <span
                          className={
                            movement.quantity > 0
                              ? "movement-in"
                              : "movement-out"
                          }
                        >
                          {movement.quantity > 0
                            ? "Incoming"
                            : "Outgoing"}
                        </span>
                      </td>

                      <td
                        className={
                          movement.quantity > 0
                            ? "quantity-positive"
                            : "quantity-negative"
                        }
                      >
                        {movement.quantity > 0
                          ? "+"
                          : ""}
                        {movement.quantity}
                      </td>

                      <td>{movement.actorId}</td>

                      <td>
                        {new Date(
                          movement.createdAt
                        ).toLocaleString()}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}

      {!stock && !busy && !error && (
        <p className="inventory-empty">
          Search for an item and warehouse
          to retrieve inventory records.
        </p>
      )}
    </section>
  );
}
