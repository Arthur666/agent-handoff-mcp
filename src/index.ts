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

  const store = new TaskStore(config.resolvedDataFile, config.limits.maxTasks, {
    claimLeaseTtlSec: config.limits.claimLeaseTtlSec,
    maxCheckpoints: config.limits.maxCheckpoints,
    autoPruneTerminalTasks: config.limits.autoPruneTerminalTasks,
    writeLocked: config.writeLocked
  });
  await store.init();

  const app = createApp({ config, store });
  const server = app.listen(config.port, config.host, () => {
    console.log(`[mcp] Listening on http://${config.host}:${config.port}`);
    console.log(
      `[mcp] Gemini endpoint: ${config.geminiEndpoint.path}${config.geminiPathSecret ? "/<secret>" : ""}`
    );
    console.log(`[mcp] Dev endpoint (Antigravity/Codex): ${config.devEndpoint.path}`);
    if (config.writeLocked) {
      console.log("[mcp] Write lock is ON: write tools return WRITE_LOCKED.");
    }
  });

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[mcp] Received ${signal}, shutting down...`);
    const forceTimer = setTimeout(() => {
      console.error("[mcp] Forced exit after shutdown timeout.");
      process.exit(1);
    }, 5000);
    forceTimer.unref();

    server.closeIdleConnections?.();
    server.close(async (err) => {
      if (err) {
        console.error("[mcp] Error closing HTTP server:", err);
      }
      try {
        await store.flush();
      } catch (flushErr) {
        console.error("[mcp] Error flushing task store:", flushErr);
        clearTimeout(forceTimer);
        process.exit(1);
      }
      clearTimeout(forceTimer);
      process.exit(err ? 1 : 0);
    });
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

main().catch((err) => {
  console.error("[mcp] Fatal startup error:", err);
  process.exit(1);
});
