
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

