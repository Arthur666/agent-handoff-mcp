import fs from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { loadConfig, type AppConfig } from "../src/config.js";
import { formatToolError, getServerIcons } from "../src/mcp-server.js";
import { TaskStore } from "../src/store.js";
import { z } from "zod";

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
      limits: {
        maxTasks: 100,
        maxBodyBytes: 262144,
        maxResponseChars: 16000,
        claimLeaseTtlSec: 1800,
        maxCheckpoints: 5,
        autoPruneTerminalTasks: true,
        rateLimitPerMin: 1000
      },
      writeLocked: false,
      toolGroups: { read: true, execute: true, plan: true, review: true, admin: true }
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

  it("isolates tool schemas (8 for Gemini vs 5 for Dev) and completes cross-agent handoff", async () => {
    const devHeaders = { Authorization: `Bearer ${devToken}` };

    const gTools = await rpcCall(
      `${baseUrl}/mcp/gemini/${geminiSecret}`,
      { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }
    );
    expect(gTools.status).toBe(200);
    const geminiToolNames = gTools.json.result.tools.map((t: { name: string }) => t.name);
    expect(geminiToolNames).toHaveLength(8);
    expect(geminiToolNames).toContain("create_task_spec");
    expect(geminiToolNames).toContain("update_task_spec");
    const briefTool = gTools.json.result.tools.find(
      (t: { name: string }) => t.name === "get_task_brief"
    );
    expect(briefTool.inputSchema.properties.format.description).toContain('Prefer "compact" plain text');
    const updateTool = gTools.json.result.tools.find(
      (t: { name: string }) => t.name === "update_task_spec"
    );
    expect(updateTool.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false
    });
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
      "submit_task_result",
      "create_task_spec"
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
    expect(createdText).toContain("(ready)");
    expect(createdText).toContain("CreatedBy: gemini-web");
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

  it("completes Option 2 draft handoff loop (dev draft -> gemini update ready -> dev execute -> gemini approve)", async () => {
    const devHeaders = { Authorization: `Bearer ${devToken}` };

    // 1. /mcp/dev 调用 create_task_spec 创建草稿单（默认 draft / dev-agent）
    const createdDraft = await rpcCall(
      `${baseUrl}/mcp/dev`,
      {
        jsonrpc: "2.0",
        id: 21,
        method: "tools/call",
        params: {
          name: "create_task_spec",
          arguments: {
            project: "agent-handoff-mcp",
            title: "Design async draft workflow",
            objective: "Compare designs for draft-to-ready handoff.",
            targetFiles: ["src/store.ts", "src/mcp-server.ts"],
            contextNotes: "Current dev profile has 4 tools; need draft collaboration."
          }
        }
      },
      devHeaders
    );
    expect(createdDraft.status).toBe(200);
    expect(createdDraft.json.result.isError).toBeUndefined();
    const draftText: string = createdDraft.json.result.content[0].text;
    expect(draftText).toContain("(draft)");
    expect(draftText).toContain("CreatedBy: dev-agent");
    const match = /T-\d{8}-[a-f0-9]{6}/.exec(draftText);
    expect(match).not.toBeNull();
    const draftTaskId = match![0];

    // 2. /mcp/gemini 读取草稿单
    const brief = await rpcCall(
      `${baseUrl}/mcp/gemini/${geminiSecret}`,
      {
        jsonrpc: "2.0",
        id: 22,
        method: "tools/call",
        params: { name: "get_task_brief", arguments: { id: draftTaskId } }
      }
    );
    expect(brief.status).toBe(200);
    expect(brief.json.result.content[0].text).toContain(`[draft] (rev 1)`);

    // 3. /mcp/gemini 调 update_task_spec 补全方案并转为 ready
    const updated = await rpcCall(
      `${baseUrl}/mcp/gemini/${geminiSecret}`,
      {
        jsonrpc: "2.0",
        id: 23,
        method: "tools/call",
        params: {
          name: "update_task_spec",
          arguments: {
            id: draftTaskId,
            expectedRevision: 1,
            status: "ready",
            priority: "P0",
            objective: "Expose create_task_spec on dev and add update_task_spec on gemini.",
            constraints: ["Minimal diff", "No secrets in logs"],
            acceptanceCriteria: ["npm run check && npm test && npm run build pass"],
            contextNotes: "Plan finalized with user."
          }
        }
      }
    );
    expect(updated.status).toBe(200);
    expect(updated.json.result.isError).toBeUndefined();
    const updatedText: string = updated.json.result.content[0].text;
    expect(updatedText).toContain(`# ${draftTaskId} [P0][ready] (rev 2)`);
    expect(updatedText).toContain("Minimal diff");

    // 4. /mcp/dev 调 list_tasks 能看到该单
    const listed = await rpcCall(
      `${baseUrl}/mcp/dev`,
      {
        jsonrpc: "2.0",
        id: 24,
        method: "tools/call",
        params: { name: "list_tasks", arguments: { project: "agent-handoff-mcp" } }
      },
      devHeaders
    );
    expect(listed.status).toBe(200);
    expect(listed.json.result.content[0].text).toContain(draftTaskId);

    // 5. /mcp/dev 认领并提交结果
    const claimed = await rpcCall(
      `${baseUrl}/mcp/dev`,
      {
        jsonrpc: "2.0",
        id: 25,
        method: "tools/call",
        params: { name: "claim_task", arguments: { id: draftTaskId, agentName: "codex" } }
      },
      devHeaders
    );
    expect(claimed.json.result.isError).toBeUndefined();

    const submitted = await rpcCall(
      `${baseUrl}/mcp/dev`,
      {
        jsonrpc: "2.0",
        id: 26,
        method: "tools/call",
        params: {
          name: "submit_task_result",
          arguments: {
            id: draftTaskId,
            agentName: "codex",
            expectedRevision: 3,
            summary: "Implemented updateTask and update_task_spec.",
            changedFiles: ["src/store.ts", "src/mcp-server.ts"],
            verificationCommands: ["npm run check", "npm test", "npm run build"],
            testsPassed: true
          }
        }
      },
      devHeaders
    );
    expect(submitted.json.result.content[0].text).toContain("status=in_review");

    // 6. /mcp/gemini 验收通过
    const reviewed = await rpcCall(
      `${baseUrl}/mcp/gemini/${geminiSecret}`,
      {
        jsonrpc: "2.0",
        id: 27,
        method: "tools/call",
        params: {
          name: "review_task",
          arguments: { id: draftTaskId, decision: "approve", notes: "LGTM" }
        }
      }
    );
    expect(reviewed.json.result.content[0].text).toContain("status=done");
  });

  it("only returns serverInfo.icons when MCP_ICON_URL is configured and serves /favicon.ico and /icon.png with CORP header", async () => {
    const initPayload = {
      jsonrpc: "2.0",
      id: 99,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "test-client", version: "1.0.0" }
      }
    };

    const expectedPng = await fs.readFile(path.resolve(process.cwd(), "assets/icon.png"));
    const expectedIco = await fs.readFile(path.resolve(process.cwd(), "assets/favicon.ico"));

    const prevIconUrl = process.env.MCP_ICON_URL;
    delete process.env.MCP_ICON_URL;
    const geminiInit = await rpcCall(`${baseUrl}/mcp/gemini/${geminiSecret}`, initPayload);
    expect(geminiInit.status).toBe(200);
    // 未配置图标时不再下发内置个人域名图标
    expect(geminiInit.json.result.serverInfo.icons).toBeUndefined();
    expect(geminiInit.json.result.instructions).toContain("get_task_brief");
    expect(geminiInit.json.result.instructions.length).toBeLessThanOrEqual(600);

    process.env.MCP_ICON_URL = "https://custom.example.com/custom-icon.png";
    try {
      const devInit = await rpcCall(`${baseUrl}/mcp/dev`, initPayload, {
        Authorization: `Bearer ${devToken}`
      });
      expect(devInit.status).toBe(200);
      expect(devInit.json.result.serverInfo.icons).toEqual([
        {
          src: "https://custom.example.com/custom-icon.png",
          mimeType: "image/png",
          sizes: ["128x128"]
        }
      ]);
    } finally {
      if (prevIconUrl === undefined) {
        delete process.env.MCP_ICON_URL;
      } else {
        process.env.MCP_ICON_URL = prevIconUrl;
      }
    }

    const icoRes = await fetch(`${baseUrl}/favicon.ico`);
    expect(icoRes.status).toBe(200);
    expect(icoRes.headers.get("content-type")).toContain("image/x-icon");
    expect(icoRes.headers.get("cache-control")).toBe("public, max-age=86400");
    expect(icoRes.headers.get("cross-origin-resource-policy")).toBe("cross-origin");
    expect(Buffer.from(await icoRes.arrayBuffer()).equals(expectedIco)).toBe(true);

    const pngRes = await fetch(`${baseUrl}/icon.png`);
    expect(pngRes.status).toBe(200);
    expect(pngRes.headers.get("content-type")).toContain("image/png");
    expect(pngRes.headers.get("cache-control")).toBe("public, max-age=86400");
    expect(pngRes.headers.get("cross-origin-resource-policy")).toBe("cross-origin");
    expect(Buffer.from(await pngRes.arrayBuffer()).equals(expectedPng)).toBe(true);
  });
});

describe("P0/P1 guardrails over HTTP (write fuse, 413, 429, healthz, tool groups)", () => {
  let tmpDir: string;
  let store: TaskStore;
  const servers: Server[] = [];
  const devToken = "guard-dev-token-123";

  function makeConfig(dataFile: string, overrides: Partial<AppConfig["limits"]> = {}, extra: Partial<AppConfig> = {}): AppConfig {
    return {
      host: "127.0.0.1",
      port: 0,
      dataFile,
      resolvedDataFile: dataFile,
      geminiPathSecret: null,
      devBearerToken: devToken,
      geminiEndpoint: { path: "/mcp/gemini", pathSecretEnv: "MCP_GEMINI_PATH_SECRET" },
      devEndpoint: { path: "/mcp/dev", requireBearerAuth: true, bearerTokenEnv: "MCP_DEV_TOKEN" },
      limits: {
        maxTasks: 100,
        maxBodyBytes: 4096,
        maxResponseChars: 16000,
        claimLeaseTtlSec: 1800,
        maxCheckpoints: 5,
        autoPruneTerminalTasks: true,
        rateLimitPerMin: 1000,
        ...overrides
      },
      writeLocked: false,
      toolGroups: { read: true, execute: true, plan: true, review: true, admin: true },
      ...extra
    };
  }

  async function listen(config: AppConfig): Promise<string> {
    const app = createApp({ config, store });
    const server = await new Promise<Server>((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    servers.push(server);
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "mcp-guard-"));
    store = new TaskStore(path.join(tmpDir, "tasks.json"), 100);
    await store.init();
  });

  afterAll(async () => {
    await Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("rejects oversized bodies with a normalized 413 JSON-RPC error", async () => {
    const baseUrl = await listen(makeConfig(path.join(tmpDir, "tasks.json")));
    const res = await rpcCall(`${baseUrl}/mcp/gemini`, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "list_tasks", arguments: { project: "x".repeat(8000) } }
    });
    expect(res.status).toBe(413);
    expect(res.json.error.code).toBe(-32000);
    expect(res.json.error.message).toContain("Payload too large");
    expect(JSON.stringify(res.json)).not.toContain("at ");
  });

  it("returns 429 with Retry-After once the per-IP budget is exhausted", async () => {
    const baseUrl = await listen(makeConfig(path.join(tmpDir, "tasks.json"), { rateLimitPerMin: 3 }));
    const payload = { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} };
    for (let i = 0; i < 3; i++) {
      const ok = await rpcCall(`${baseUrl}/mcp/gemini`, payload);
      expect(ok.status).toBe(200);
    }
    const res = await fetch(`${baseUrl}/mcp/gemini`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify(payload)
    });
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    expect((await res.json()).error.code).toBe(-32000);

    // /healthz 不计入限流且暴露脱敏指标
    const health = await (await fetch(`${baseUrl}/healthz`)).json();
    expect(health.ok).toBe(true);
    expect(health.writeLocked).toBe(false);
    expect(typeof health.uptimeSec).toBe("number");
    expect(health.rssMb).toBeGreaterThan(0);
    expect(health.statusCounts).toHaveProperty("ready");
    expect(health.rateLimitKeys).toBe(1);
  });

  it("toggles the write fuse via /admin/write-lock and keeps reads available", async () => {
    const baseUrl = await listen(makeConfig(path.join(tmpDir, "tasks.json")));
    const devHeaders = { Authorization: `Bearer ${devToken}` };

    const forwarded = await fetch(`${baseUrl}/admin/write-lock`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Forwarded-For": "203.0.113.9" },
      body: JSON.stringify({ locked: true })
    });
    expect(forwarded.status).toBe(403);

    const badBody = await fetch(`${baseUrl}/admin/write-lock`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ locked: "yes" })
    });
    expect(badBody.status).toBe(400);

    const lock = await fetch(`${baseUrl}/admin/write-lock`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...devHeaders, "X-Forwarded-For": "203.0.113.9" },
      body: JSON.stringify({ locked: true })
    });
    expect(lock.status).toBe(200);
    expect((await lock.json()).writeLocked).toBe(true);

    const create = await rpcCall(`${baseUrl}/mcp/gemini`, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "create_task_spec", arguments: { project: "p", title: "t", objective: "o" } }
    });
    expect(create.json.result.isError).toBe(true);
    expect(create.json.result.content[0].text).toMatch(/^\[ERR:WRITE_LOCKED\] .+ \| Next: /);

    const list = await rpcCall(`${baseUrl}/mcp/dev`, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "list_tasks", arguments: {} }
    }, devHeaders);
    expect(list.json.result.isError).toBeUndefined();

    const health = await (await fetch(`${baseUrl}/healthz`)).json();
    expect(health.writeLocked).toBe(true);

    const unlock = await fetch(`${baseUrl}/admin/write-lock`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ locked: false })
    });
    expect(unlock.status).toBe(200);
    const created = await rpcCall(`${baseUrl}/mcp/gemini`, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "create_task_spec", arguments: { project: "p", title: "t", objective: "o" } }
    });
    expect(created.json.result.isError).toBeUndefined();

    const missing = await rpcCall(`${baseUrl}/mcp/gemini`, {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "get_task_brief", arguments: { id: "T-00000000-000000" } }
    });
    expect(missing.json.result.content[0].text).toContain("[ERR:NOT_FOUND]");
    expect(missing.json.result.content[0].text).toContain("Next: call list_tasks");
  });

  it("hides tools of disabled groups and truncates oversized list output", async () => {
    const baseUrl = await listen(
      makeConfig(path.join(tmpDir, "tasks.json"), { maxResponseChars: 1000 }, {
        toolGroups: { read: true, execute: true, plan: true, review: true, admin: false }
      })
    );
    const tools = await rpcCall(`${baseUrl}/mcp/gemini`, { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    const names = tools.json.result.tools.map((t: { name: string }) => t.name);
    expect(names).toHaveLength(7);
    expect(names).not.toContain("cancel_or_delete_task");

    for (let i = 0; i < 20; i++) {
      await store.createTask({
        project: "trunc",
        title: `Task with a fairly long descriptive title number ${i}`,
        priority: "P2",
        status: "ready",
        objective: "o",
        targetFiles: [],
        constraints: [],
        acceptanceCriteria: [],
        contextNotes: "",
        createdBy: "gemini-web"
      });
    }
    const list = await rpcCall(`${baseUrl}/mcp/gemini`, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "list_tasks", arguments: { project: "trunc", limit: 50 } }
    });
    const text: string = list.json.result.content[0].text;
    expect(text.length).toBeLessThanOrEqual(1000);
    expect(text).toContain("[truncated");
  });

  it("DEF-005: scopes CORS away from /admin and /healthz and blocks Origin/proxy headers on loopback admin", async () => {
    const baseUrl = await listen(makeConfig(path.join(tmpDir, "tasks.json")));

    const health = await fetch(`${baseUrl}/healthz`, { headers: { Origin: "https://evil.example" } });
    expect(health.headers.get("access-control-allow-origin")).toBeNull();

    const adminPreflight = await fetch(`${baseUrl}/admin/write-lock`, {
      method: "OPTIONS",
      headers: { Origin: "https://evil.example", "Access-Control-Request-Method": "POST" }
    });
    expect(adminPreflight.headers.get("access-control-allow-origin")).toBeNull();

    for (const extraHeaders of [
      { Origin: "https://evil.example" },
      { Forwarded: "for=203.0.113.1" },
      { "CF-Connecting-IP": "203.0.113.1" },
      { Via: "1.1 proxy" }
    ] as Record<string, string>[]) {
      const res = await fetch(`${baseUrl}/admin/write-lock`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...extraHeaders },
        body: JSON.stringify({ locked: true })
      });
      expect(res.status).toBe(403);
    }

    // MCP 端点仍正常返回 CORS
    const mcpPreflight = await fetch(`${baseUrl}/mcp/dev`, {
      method: "OPTIONS",
      headers: { Origin: "https://gemini.google.com" }
    });
    expect(mcpPreflight.status).toBe(204);
    expect(mcpPreflight.headers.get("access-control-allow-origin")).toBe("*");
  });

  it("DEF-007: normalizes ZodError, preserves valid JSON envelope on truncation, and validates config/icons", async () => {
    const baseUrl = await listen(makeConfig(path.join(tmpDir, "tasks.json"), { maxResponseChars: 1000 }));

    // 1) formatToolError 归一化 ZodError
    const parsed = z.object({ title: z.string().min(1) }).safeParse({ title: "" });
    expect(parsed.success).toBe(false);
    const formatted = formatToolError(parsed.error);
    expect(formatted).toMatch(/^\[ERR:INVALID_INPUT\] title: .+ \| Next: /);

    // 通过 MCP 工具触发 store 层 trim 校验（纯空白绕过 SDK min(1)）
    const blankTitle = await rpcCall(`${baseUrl}/mcp/gemini`, {
      jsonrpc: "2.0",
      id: 30,
      method: "tools/call",
      params: {
        name: "create_task_spec",
        arguments: { project: "p", title: "   ", objective: "o" }
      }
    });
    expect(blankTitle.json.result.isError).toBe(true);
    expect(blankTitle.json.result.content[0].text).toMatch(/^\[ERR:INVALID_INPUT\] title: .+ \| Next: /);

    // 2) get_task_brief(format="json") 超长时仍返回合法 JSON 信封
    const bigTask = await store.createTask({
      project: "big-json",
      title: "Big JSON payload test",
      priority: "P1",
      status: "ready",
      objective: "o".repeat(500),
      targetFiles: Array.from({ length: 10 }, (_, i) => `src/module-${i}.ts`),
      constraints: ["Minimal diff"],
      acceptanceCriteria: ["Valid JSON envelope"],
      contextNotes: "c".repeat(1500),
      createdBy: "gemini-web"
    });
    const brief = await rpcCall(`${baseUrl}/mcp/gemini`, {
      jsonrpc: "2.0",
      id: 31,
      method: "tools/call",
      params: { name: "get_task_brief", arguments: { id: bigTask.id, format: "json" } }
    });
    const rawJson: string = brief.json.result.content[0].text;
    expect(rawJson.length).toBeLessThanOrEqual(1000);
    const envelope = JSON.parse(rawJson);
    expect(envelope.truncated).toBe(true);
    expect(envelope.id).toBe(bigTask.id);
    expect(envelope.revision).toBe(bigTask.revision);
    expect(envelope.status).toBe("ready");
    expect(typeof envelope.hint).toBe("string");
    expect(typeof envelope.preview).toBe("string");

    // 3) getServerIcons 与 loadConfig 严格校验 URL 协议与限流上限
    expect(getServerIcons({ MCP_ICON_URL: "javascript:alert(1)" })).toBeUndefined();
    expect(getServerIcons({ MCP_ICON_URL: "file:///etc/passwd" })).toBeUndefined();
    expect(getServerIcons({ MCP_ICON_URL: "https://example.com/icon.png" })).toHaveLength(1);

    expect(() =>
      loadConfig(path.resolve(process.cwd(), "config/server.config.json"), {
        MCP_RATE_LIMIT_PER_MIN: "999999"
      })
    ).toThrow();

    const badCfgPath = path.join(tmpDir, "bad-config.json");
    const baseCfg = JSON.parse(await fs.readFile(path.resolve(process.cwd(), "config/server.config.json"), "utf8"));
    baseCfg.serverIconUrl = "javascript:alert(1)";
    await fs.writeFile(badCfgPath, JSON.stringify(baseCfg), "utf8");
    expect(() => loadConfig(badCfgPath, {})).toThrow(/http/);
  });
});
