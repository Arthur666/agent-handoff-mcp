import { loadConfig } from "./config.js";
import { createApp } from "./app.js";
import { TaskStore } from "./store.js";

async function main() {
  const config = loadConfig();

  if (config.devEndpoint.requireBearerAuth && !config.devBearerToken) {
    throw new Error(
      `Missing required env var '${config.devEndpoint.bearerTokenEnv}' for /mcp/dev Bearer auth.`
    );
  }

  const store = new TaskStore(config.resolvedDataFile, config.limits.maxTasks);
  await store.init();

  const app = createApp({ config, store });
  const server = app.listen(config.port, config.host, () => {
    console.log(`[mcp] Listening on http://${config.host}:${config.port}`);
    console.log(
      `[mcp] Gemini endpoint: ${config.geminiEndpoint.path}${config.geminiPathSecret ? "/<secret>" : ""}`
    );
    console.log(`[mcp] Dev endpoint (Antigravity/Codex): ${config.devEndpoint.path}`);
  });

  const shutdown = (signal: string) => {
    console.log(`[mcp] Received ${signal}, shutting down...`);
    server.close(() => process.exit(0));
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

main().catch((err) => {
  console.error("[mcp] Fatal startup error:", err);
  process.exit(1);
});
