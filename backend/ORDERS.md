# Order intake

Run npm ci from backend with Node 22 and development dependencies installed.
For the isolated StockRoom v2 Compose setup, start the existing v2 PostgreSQL
container and run `npm run check:orders`. The check reads the local password
from ~/StockRoom-Private/v2-local/postgres-local.secret, creates or reuses
stockroom_v2_orders_test on 127.0.0.1 port 15432, deploys the migration,
builds the backend and tests both HTTP routes. Only its test orders are removed.

For an application database, set DATABASE_URL for Prisma to the same PostgreSQL
database and public schema used by the backend's POSTGRES_HOST, POSTGRES_PORT,
POSTGRES_USER, POSTGRES_PASSWORD and POSTGRES_DB. Run `npm run db:deploy`
before starting the backend. Use a clean v2 database. Phase 1 has a separate
migration history.

Both endpoints accept JSON such as `{"orderKey":"store-1:123"}`. Send
`Authorization: Bearer <token>` from a trusted server using the matching
secret below. Keep these secrets distinct and out of browser code and Git.

| POST path | Server environment variable |
| --- | --- |
| /api/orders | ORDER_API_TOKEN |
| /api/webhooks/storefront | STOREFRONT_WEBHOOK_TOKEN |

A missing server token disables its route (503). Invalid credentials return 401.
The webhook uses a generic bearer token contract. Configure a provider adapter
if the storefront requires a different signature or event format.

The key is case-sensitive, globally unique, trimmed and limited to 128 characters.
Use a stable store prefix when different stores can produce the same order number.
The caller cannot set status. A new order returns 201 and starts PENDING.
Retries from either route return 200 with the same ID and current status.
Invalid keys return 400. A direct duplicate insert raises PostgreSQL error 23505.

## One-unit stock reservations

Send `{"orderKey":"store-1:123","sku":"ABC","quantity":1}` to either endpoint.
Supplying a SKU reserves one unit (quantity defaults to one). Key-only orders
keep the previous PENDING behavior. Available stock is onHand minus reserved.
SKU orders return 201 RESERVED, 200 on replay, 409 OUT_OF_STOCK or 404 UNKNOWN_SKU.
Reusing a successful key with a different SKU returns 409 ORDER_KEY_CONFLICT.
Failed reservations roll back the order insert. The order and the locked stock
update commit together. A database check enforces 0 <= reserved <= onHand.

### Local k6 verification

With Node 22, installed backend dependencies, k6 on PATH and the v2 Compose
PostgreSQL container running, execute `npm run check:reservations` from backend.
This runs check:orders plus a real loopback HTTP load test on a temporary port.
The seed inserts one new ten-unit test SKU for each run. The load test retains
that SKU and its successful orders in stockroom_v2_orders_test for inspection.

The k6 scenario uses 100 virtual users with one request each, distinct keys and
the same SKU. Only 10 successes and 90 explicit out-of-stock responses pass.
After k6 exits the harness checks the database, replays a winner and verifies
that the database rejects an attempt to reserve 11 units. The replay is separate
from the 100 measured requests. Find k6-output.txt, k6-summary.json and
database.json under ~/StockRoom-Private/v2-local/K6-<run UUID>/.
