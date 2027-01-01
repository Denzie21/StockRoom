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
