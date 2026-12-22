import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig } from "./config.js";
import { createMcpServer } from "./mcp-server.js";
import { TaskStore } from "./store.js";

async function main() {
  const config = loadConfig();
  const store = new TaskStore(config.resolvedDataFile, config.limits.maxTasks, {
    claimLeaseTtlSec: config.limits.claimLeaseTtlSec,
    maxCheckpoints: config.limits.maxCheckpoints,
    autoPruneTerminalTasks: config.limits.autoPruneTerminalTasks,
    writeLocked: config.writeLocked
  });
  await store.init();

  const server = createMcpServer(store, "dev", {
    maxResponseChars: config.limits.maxResponseChars,
    toolGroups: config.toolGroups,
    serverIconUrl: config.serverIconUrl ?? null
  });
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error("[mcp-stdio] Fatal error:", err);
  process.exit(1);
});
