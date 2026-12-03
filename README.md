
# StockRoom

StockRoom is a full-stack inventory management platform
designed to support product management, inventory tracking,
stock movements, and operational reporting.

## Project Status

Version: 0.1.0

Current milestone: Project initialization and infrastructure.

The current implementation includes a working React frontend,
Express REST API, PostgreSQL and Redis infrastructure,
database connectivity, and a live system monitoring dashboard.

Inventory management business features are planned for
subsequent development milestones.

## Technology Stack

### Frontend

- React 18
- TypeScript
- Vite 7
- CSS
- ESLint

### Backend

- Node.js 22 LTS
- Express 5
- TypeScript
- PostgreSQL client (pg)
- Redis client
- dotenv
- CORS

### Infrastructure

- Docker
- Docker Compose
- PostgreSQL 16
- Redis 7.4
- Persistent Docker volumes

### Version Control

- Git
- GitHub

## Project Structure

```text
StockRoom/
├── frontend/
│   ├── public/
│   ├── src/
│   │   ├── assets/
│   │   ├── components/
│   │   ├── hooks/
│   │   ├── pages/
│   │   ├── services/
│   │   ├── types/
│   │   └── utils/
│   └── package.json
├── backend/
│   ├── src/
│   │   ├── config/
│   │   ├── controllers/
│   │   ├── middleware/
│   │   ├── models/
│   │   ├── repositories/
│   │   ├── routes/
│   │   ├── services/
│   │   ├── types/
│   │   ├── utils/
│   │   ├── app.ts
│   │   └── server.ts
│   ├── tests/
│   └── package.json
├── database/
│   ├── migrations/
│   └── seeds/
├── docs/
├── scripts/
├── compose.yaml
├── .env.example
├── .gitignore
├── .nvmrc
└── README.md
```

## Prerequisites

Before starting the application, install:

- Node.js 22
- npm
- Git
- Docker Desktop or Docker Engine
- Docker Compose

## Getting Started

### 1. Clone the repository

```bash
git clone https://github.com/Denzie21/StockRoom.git
cd StockRoom
```

Authorized GitHub repository access is required.

### 2. Configure environment variables

Windows PowerShell:

```powershell
Copy-Item .env.example .env
```

Linux or macOS:

```bash
cp .env.example .env
```

Review the environment configuration before starting
the application.

The supplied credentials are for local development only.

### 3. Start database infrastructure

```bash
docker compose up -d --wait
```

Verify container status:

```bash
docker compose ps
```

Both PostgreSQL and Redis should report healthy.

### 4. Install backend dependencies

```bash
cd backend
npm ci
npm run build
npm run dev
```

The backend runs at:

http://localhost:5000

### 5. Install frontend dependencies

Open a separate terminal from the project root:

```bash
cd frontend
npm ci
npm run build
npm run dev -- --port 5173 --strictPort
```

The frontend runs at:

http://localhost:5173

Keep the backend and Docker services running while
using the frontend.

On Windows PowerShell, use npm.cmd instead of npm
if PowerShell script execution is restricted.

## API Endpoints

| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | / | API welcome response |
| GET | /api/health | Application health check |
| GET | /api/health/ready | Database readiness check |

### Readiness Response

```json
{
  "status": "ready",
  "service": "stockroom-api",
  "dependencies": {
    "postgres": "connected",
    "redis": "connected"
  }
}
```

The actual response also includes a timestamp.

The readiness endpoint returns HTTP 503 when a
required database dependency is unavailable.

## Development Commands

Run from the project root:

```bash
npm --prefix frontend run lint
npm --prefix frontend run build
npm --prefix backend run typecheck
npm --prefix backend run build
```

## Docker Commands

```bash
docker compose up -d --wait
docker compose ps
docker compose logs postgres
docker compose logs redis
docker compose stop
docker compose down
```

Avoid running docker compose down -v unless you
intentionally want to delete persistent database data.

## Security

- Local environment files are excluded from Git.
- Database ports are bound to the local loopback interface.
- Example credentials are intended for local development.
- Production authentication and security controls
  will be implemented in subsequent milestones.

## Development Roadmap

- [x] GitHub repository initialization
- [x] Node.js 22 configuration
- [x] React 18 and TypeScript foundation
- [x] Express backend architecture
- [x] Docker Compose infrastructure
- [x] PostgreSQL connectivity
- [x] Redis connectivity
- [x] API health and readiness endpoints
- [x] Live system status dashboard
- [ ] Database schema and migrations
- [ ] Authentication and authorization
- [ ] Product management
- [ ] Inventory management
- [ ] Stock movement tracking
- [ ] Reporting and analytics
- [ ] Automated testing
- [ ] CI/CD pipeline
- [ ] Production deployment

## Development Approach

StockRoom follows a modular architecture with separated
frontend, backend, infrastructure, and documentation.

Development is supported by AI-assisted coding,
with local implementation, debugging, configuration,
and verification performed by the developer.


## Stock Movement Ledger API

### Development Milestone

The Stock Movement Ledger API provides an append-only
inventory transaction system using Express, TypeScript,
Prisma ORM, and PostgreSQL.

Every inventory adjustment creates a permanent movement
record containing an item identifier, site identifier,
signed quantity, actor identifier, and creation timestamp.

Stock on hand is calculated dynamically by summing all
movements belonging to the same item and site.

### Implemented Features

- Stock movement creation and retrieval
- Positive and negative quantity adjustments
- Dynamic stock on hand aggregation
- Actor and timestamp tracking
- Input validation
- Append-only API architecture
- PostgreSQL constraints and mutation protection triggers
- Automated integration testing
- Dedicated PostgreSQL test database

### API Endpoints

| Method | Endpoint | Description |
|--------|----------|-------------|
| POST | /api/movements | Create a movement |
| GET | /api/movements | Retrieve movement history |
| GET | /api/movements/:id | Retrieve a movement |
| GET | /api/stock-on-hand | Calculate stock balance |

Movement update and delete endpoints are intentionally
not implemented. PUT, PATCH, and DELETE requests against
existing movement resources return HTTP 404.

### Example Movement

```json
{
  "itemId": "ITEM-001",
  "siteId": "SITE-001",
  "quantity": 100,
  "actorId": "USER-001"
}
```

Positive quantities represent incoming stock.
Negative quantities represent outgoing stock.

### Stock Calculation Example

| Movement | Quantity | Running Balance |
|----------|----------|-----------------|
| Stock received | +100 | 100 |
| Stock issued | -25 | 75 |
| Stock received | +50 | 125 |

Stock on hand: 125 units.

### Prisma Database Setup

Run the following commands from the backend directory
after configuring the root environment file and starting
the PostgreSQL container.

```bash
npm ci
npx prisma migrate deploy
npx prisma generate
npm run build
npm run dev
```

### Database Integrity

PostgreSQL constraints reject zero-quantity movements
and empty identifiers.

Database triggers prevent UPDATE, DELETE, and TRUNCATE
operations on the stock movement ledger.

Incorrect movements must be corrected by appending
compensating transactions instead of modifying history.

### Automated Testing

The ledger integration tests use the Node.js test runner
and a dedicated PostgreSQL database.

Test coverage includes:

- Stock on hand aggregation
- Actor and timestamp persistence
- Item and site isolation
- Zero stock for items without movements
- Invalid quantity rejection
- Missing actor rejection
- API update and delete rejection
- Direct database mutation protection

Create the stockroom_ledger_test database before running
the test suite.

For Windows PowerShell, run from the backend directory:

```powershell
$previousDb = $env:POSTGRES_DB
$previousNodeEnv = $env:NODE_ENV

try {
    $env:POSTGRES_DB = "stockroom_ledger_test"
    $env:NODE_ENV = "test"

    npx.cmd --no-install prisma migrate deploy

    if ($LASTEXITCODE -ne 0) {
        throw "Migration failed"
    }

    npm.cmd run test:ledger

    if ($LASTEXITCODE -ne 0) {
        throw "Integration tests failed"
    }
}
finally {
    $env:POSTGRES_DB = $previousDb
    $env:NODE_ENV = $previousNodeEnv
}
```

### Current Limitations

- Actor identifiers are supplied by API callers.
- Authentication and authorization are planned.
- Item and site identifiers are not yet foreign keys.
- Negative stock balances are currently permitted.
- Inventory quantities are represented as whole units.

### Future Development

The next development milestones will introduce item
catalog management, warehouse and site management,
authenticated actor tracking, role-based access control,
and a frontend inventory transaction dashboard.


## BullMQ Client Data Import Automation

### Overview

StockRoom implements a Redis-backed background data
import workflow using BullMQ, TypeScript, Prisma ORM,
and PostgreSQL.

The system processes CSV inventory movements, validates
source records, automatically normalizes inconsistent
values, detects duplicate references, and persists
accepted transactions into an append-only ledger.

### Implemented Features

- Independent BullMQ producer and worker
- CSV parsing and header validation
- Automatic data normalization
- Row-by-row classification and processing reasons
- Persistent source reference uniqueness
- Idempotent database imports
- Conflicting transaction detection
- JSON and CSV report generation
- Automated validation and integration tests
- Append-only ledger regression testing

### Verified Synthetic Dataset Results

| Metric | First import | Second import |
|--------|-------------:|--------------:|
| Total rows | 12 | 12 |
| Loaded | 5 | 5 |
| Corrected | 3 | 3 |
| Skipped | 4 | 4 |
| Newly inserted | 8 | 0 |
| Existing records reused | 0 | 8 |

Conflicting source references are rejected without
modifying historical inventory transactions.

### Development Commands

Execute from the backend directory:

- npm run typecheck
- npm run typecheck:tests
- npm run build
- npm run worker:client-data
- npm run job:client-data -- "path-to-sample.csv"
- npm run test:import
- npm run test:ledger

### Environment Requirements

- Node.js 22
- PostgreSQL 16
- Redis 7.4
- Docker Compose
- Prisma ORM
- BullMQ 5

The import worker requires the isolated
stockroom_import_test database.

The ledger regression tests require the isolated
stockroom_ledger_test database.

Apply migrations and generate the Prisma Client
before running the test suites.

### Data Privacy

Development uses synthetic records only.

Confidential client datasets, environment variables,
generated Prisma files and import reports must not
be committed to GitHub.

Production deployment requires approved data mappings,
authentication, access controls and retention policies.
