// Only the designated Render staging service may auto-migrate on startup.
if (process.env.STOCKROOM_V2_STAGING === "true") {
  if (process.env.RENDER_SERVICE_ID && process.env.RENDER_SERVICE_ID !== "srv-dc8ncuei0phs73d902tg") throw new Error("Unexpected staging service");
  const { execFileSync } = require("node:child_process");
  const url = new URL(process.env.DATABASE_URL);
  url.searchParams.set("schema", "stockroom_v2");
  execFileSync("prisma", ["migrate", "deploy"], {
    env: { ...process.env, DATABASE_URL: url.href }, stdio: "inherit",
  });
}
