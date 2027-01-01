// Only the designated Render staging service may auto-migrate on startup.
if (process.env.RENDER_SERVICE_NAME === "stockroom-staging-api") {
  const { execFileSync } = require("node:child_process");
  const url = new URL(process.env.DATABASE_URL);
  url.searchParams.set("schema", "stockroom_v2");
  execFileSync("prisma", ["migrate", "deploy"], {
    env: { ...process.env, DATABASE_URL: url.href }, stdio: "inherit",
  });
}
