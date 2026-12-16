import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig } from "./config.js";
import { createMcpServer } from "./mcp-server.js";
import { TaskStore } from "./store.js";

async function main() {
  const config = loadConfig();
  const store = new TaskStore(config.resolvedDataFile, config.limits.maxTasks);
  await store.init();

  const server = createMcpServer(store, "dev");
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error("[mcp-stdio] Fatal error:", err);
  process.exit(1);
});
