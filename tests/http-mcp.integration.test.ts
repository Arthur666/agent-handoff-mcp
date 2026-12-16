import fs from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type { AppConfig } from "../src/config.js";
import { TaskStore } from "../src/store.js";

async function rpcCall(
  url: string,
  body: Record<string, unknown>,
  headers: Record<string, string> = {}
) {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...headers
    },
    body: JSON.stringify(body)
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

describe("MCP Streamable HTTP E2E (Gemini + Antigravity/Codex)", () => {
  let tmpDir: string;
  let server: Server;
  let baseUrl: string;
  const geminiSecret = "test-gemini-secret-xyz";
  const devToken = "test-dev-bearer-token-999";

  beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "mcp-e2e-"));
    const dataFile = path.join(tmpDir, "tasks.json");
    const store = new TaskStore(dataFile, 100);
    await store.init();

    const config: AppConfig = {
      host: "127.0.0.1",
      port: 0,
      dataFile,
      resolvedDataFile: dataFile,
      geminiPathSecret: geminiSecret,
      devBearerToken: devToken,
      geminiEndpoint: {
        path: "/mcp/gemini",
        pathSecretEnv: "MCP_GEMINI_PATH_SECRET"
      },
      devEndpoint: {
        path: "/mcp/dev",
        requireBearerAuth: true,
        bearerTokenEnv: "MCP_DEV_TOKEN"
      },
      limits: { maxTasks: 100, maxBodyBytes: 262144 }
    };

    const app = createApp({ config, store });
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("blocks invalid secret on /mcp/gemini and unauthorized requests on /mcp/dev", async () => {
    const wrongSecret = await rpcCall(
      `${baseUrl}/mcp/gemini/wrong-secret`,
      { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }
    );
    expect(wrongSecret.status).toBe(403);

    const noToken = await rpcCall(`${baseUrl}/mcp/dev`, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {}
    });
    expect(noToken.status).toBe(401);
  });

  it("returns 405 for GET requests in stateless mode", async () => {
    const res = await fetch(`${baseUrl}/mcp/gemini/${geminiSecret}`, {
      method: "GET"
    });
    expect(res.status).toBe(405);
  });

  it("supports relaxed Accept headers, HEAD probes, and CORS preflight", async () => {
    const initPayload = {
      jsonrpc: "2.0",
      id: 10,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "gemini-probe", version: "1.0" }
      }
    };

    const jsonOnly = await rpcCall(`${baseUrl}/mcp/gemini/${geminiSecret}`, initPayload, {
      Accept: "application/json"
    });
    expect(jsonOnly.status).toBe(200);
    expect(jsonOnly.json.result.serverInfo.name).toBe("agent-handoff-gemini");

    const wildcardAccept = await rpcCall(`${baseUrl}/mcp/gemini/${geminiSecret}`, initPayload, {
      Accept: "*/*"
    });
    expect(wildcardAccept.status).toBe(200);

    const headOk = await fetch(`${baseUrl}/mcp/gemini/${geminiSecret}`, { method: "HEAD" });
    expect(headOk.status).toBe(200);

    const headWrongSecret = await fetch(`${baseUrl}/mcp/gemini/wrong-secret`, { method: "HEAD" });
    expect(headWrongSecret.status).toBe(403);

    const preflight = await fetch(`${baseUrl}/mcp/gemini/${geminiSecret}`, {
      method: "OPTIONS",
      headers: { Origin: "https://gemini.google.com" }
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("*");
  });

  it("isolates tool schemas (7 for Gemini vs 4 for Dev) and completes cross-agent handoff", async () => {
    const devHeaders = { Authorization: `Bearer ${devToken}` };

    const gTools = await rpcCall(
      `${baseUrl}/mcp/gemini/${geminiSecret}`,
      { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }
    );
    expect(gTools.status).toBe(200);
    const geminiToolNames = gTools.json.result.tools.map((t: { name: string }) => t.name);
    expect(geminiToolNames).toHaveLength(7);
    const deleteTool = gTools.json.result.tools.find(
      (t: { name: string }) => t.name === "cancel_or_delete_task"
    );
    expect(deleteTool.annotations.destructiveHint).toBe(true);

    const dTools = await rpcCall(
      `${baseUrl}/mcp/dev`,
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
      devHeaders
    );
    expect(dTools.status).toBe(200);
    const devToolNames = dTools.json.result.tools.map((t: { name: string }) => t.name);
    expect(devToolNames).toEqual([
      "list_tasks",
      "get_task_brief",
      "claim_task",
      "submit_task_result"
    ]);

    const created = await rpcCall(
      `${baseUrl}/mcp/gemini/${geminiSecret}`,
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "create_task_spec",
          arguments: {
            project: "fs-ai-bot",
            title: "Add health check timeout",
            objective: "Ensure health probe times out after 2s."
          }
        }
      }
    );
    expect(created.status).toBe(200);
    const createdText: string = created.json.result.content[0].text;
    const match = /T-\d{8}-[a-f0-9]{6}/.exec(createdText);
    expect(match).not.toBeNull();
    const taskId = match![0];

    const claim = await rpcCall(
      `${baseUrl}/mcp/dev`,
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "claim_task", arguments: { id: taskId, agentName: "antigravity" } }
      },
      devHeaders
    );
    expect(claim.json.result.isError).toBeUndefined();

    const submit = await rpcCall(
      `${baseUrl}/mcp/dev`,
      {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "submit_task_result",
          arguments: {
            id: taskId,
            agentName: "antigravity",
            summary: "Added AbortSignal.timeout(2000) to probe.",
            changedFiles: ["src/probe.ts"],
            verificationCommands: ["npm test"],
            testsPassed: true
          }
        }
      },
      devHeaders
    );
    expect(submit.json.result.content[0].text).toContain("status=in_review");

    const review = await rpcCall(
      `${baseUrl}/mcp/gemini/${geminiSecret}`,
      {
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: {
          name: "review_task",
          arguments: { id: taskId, decision: "approve", notes: "Verified." }
        }
      }
    );
    expect(review.json.result.content[0].text).toContain("status=done");
  });
});
