// Isolated local check for the StockRoom v2 Docker Compose setup.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { Client } = require("pg");

async function main() {
  const password = fs.readFileSync(path.join(os.homedir(), "StockRoom-Private",
    "v2-local", "postgres-local.secret"), "utf8").trim();
  if (!/^[a-f0-9]{64}$/.test(password)) throw new Error("Invalid local secret");
  const db = new Client({
    host: "127.0.0.1", port: 15432, user: "stockroom_v2", password,
    database: "stockroom_v2_local", connectionTimeoutMillis: 5000,
  });
  await db.connect();
  try {
    const found = await db.query("SELECT 1 FROM pg_database WHERE datname = $1",
      ["stockroom_v2_orders_test"]);
    if (!found.rowCount) await db.query("CREATE DATABASE stockroom_v2_orders_test");
  } finally {
    await db.end();
  }
  const env = { ...process.env, NODE_ENV: "test",
    DATABASE_URL: `postgresql://stockroom_v2:${password}@127.0.0.1:15432/stockroom_v2_orders_test` };
  const load = process.argv.includes("--load");
  for (const script of ["db:deploy", "build", "test:orders", ...(load ? ["test:load"] : [])]) {
    execFileSync(process.execPath, [process.env.npm_execpath, "run", script],
      { env, stdio: "inherit" });
  }
  console.log("PASS: Order migration, duplicate rejection and concurrent replay");
}
main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
