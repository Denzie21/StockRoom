
import { useState } from "react";
import type { FormEvent } from "react";

import {
  fetchInventoryDirectory,
  SessionExpiredError,
} from "../services/inventory.service";

import type {
  InventoryDirectoryResponse,
} from "../services/inventory.service";

interface InventoryDirectoryProps {
  token: string;
  disabled: boolean;
  onUnauthorized: () => void;

  onSelect: (
    itemId: string,
    siteId: string
  ) => void;
}

export default function InventoryDirectory({
  token,
  disabled,
  onUnauthorized,
  onSelect,
}: InventoryDirectoryProps) {
  const [search, setSearch] = useState("");
  const [appliedSearch, setAppliedSearch] =
    useState("");

  const [result, setResult] =
    useState<InventoryDirectoryResponse | null>(
      null
    );

  const [loading, setLoading] =
    useState(false);

  const [error, setError] =
    useState("");

  async function loadDirectory(
    query: string,
    page: number
  ) {
    if (loading || disabled) return;

    setLoading(true);
    setError("");

    try {
      const data =
        await fetchInventoryDirectory(
          token,
          query,
          page
        );

      setResult(data);
      setAppliedSearch(query);

    } catch (error) {
      if (error instanceof SessionExpiredError) {
        onUnauthorized();
        return;
      }

      setResult(null);

      setError(
        "Unable to retrieve inventory directory."
      );
    } finally {
      setLoading(false);
    }
  }

  function handleSearch(
    event: FormEvent<HTMLFormElement>
  ) {
    event.preventDefault();

    void loadDirectory(search, 1);
  }

  return (
    <section className="inventory-directory">
      <span className="eyebrow">
        INVENTORY DIRECTORY
      </span>

      <h3>Discover your inventory</h3>

      <p className="inventory-description">
        Browse existing items or search by
        item and warehouse identifiers.
      </p>

      <form
        className="directory-search"
        onSubmit={handleSearch}
      >
        <input
          aria-label="Search inventory directory"
          placeholder="Search item or warehouse..."
          value={search}
          maxLength={128}
          disabled={loading || disabled}
          onChange={(event) =>
            setSearch(event.target.value)
          }
        />

        <button
          type="submit"
          className="inventory-button"
          disabled={loading || disabled}
        >
          {loading
            ? "Loading..."
            : "Browse inventory"}
        </button>

        <button
          type="button"
          className="directory-secondary"
          disabled={loading || disabled}
          onClick={() => {
            setSearch("");
            void loadDirectory("", 1);
          }}
        >
          Clear filters
        </button>
      </form>

      {error && (
        <p className="login-error" role="alert">
          {error}
        </p>
      )}

      {result && (
        <>
          <p className="directory-summary">
            {result.items.length} records on
            page {result.page}.
            {" "}
            Browse again to refresh balances.
          </p>

          {result.items.length === 0 ? (
            <p className="inventory-empty">
              No matching inventory records.
            </p>
          ) : (
            <div className="movement-table-wrapper">
              <table className="movement-table">
                <thead>
                  <tr>
                    <th>Item ID</th>
                    <th>Warehouse</th>
                    <th>Stock on hand</th>
                    <th>Movements</th>
                    <th>Action</th>
                  </tr>
                </thead>

                <tbody>
                  {result.items.map((item) => (
                    <tr
                      key={JSON.stringify([
                        item.itemId,
                        item.siteId,
                      ])}
                    >
                      <td>{item.itemId}</td>

                      <td>{item.siteId}</td>

                      <td
                        className={
                          item.quantity < 0
                            ? "quantity-negative"
                            : "quantity-positive"
                        }
                      >
                        {item.quantity.toLocaleString()}
                      </td>

                      <td>{item.movementCount}</td>

                      <td>
                        <button
                          type="button"
                          className="directory-manage"
                          disabled={
                            disabled || loading
                          }
                          onClick={() =>
                            onSelect(
                              item.itemId,
                              item.siteId
                            )
                          }
                        >
                          Manage
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <div className="directory-pagination">
            <button
              type="button"
              className="directory-secondary"
              disabled={
                loading ||
                disabled ||
                result.page <= 1
              }
              onClick={() =>
                void loadDirectory(
                  appliedSearch,
                  result.page - 1
                )
              }
            >
              Previous
            </button>

            <span>Page {result.page}</span>

            <button
              type="button"
              className="directory-secondary"
              disabled={
                loading ||
                disabled ||
                !result.hasMore
              }
              onClick={() =>
                void loadDirectory(
                  appliedSearch,
                  result.page + 1
                )
              }
            >
              Next
            </button>
          </div>
        </>
      )}
    </section>
  );
}
