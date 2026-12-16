import express, { type NextFunction, type Request, type Response } from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { readOptionalAsset } from "./assets.js";
import type { AppConfig } from "./config.js";
import { createMcpServer, type McpProfile } from "./mcp-server.js";
import { timingSafeStringEqual, verifyBearerToken } from "./security.js";
import type { TaskStore } from "./store.js";

const STATIC_ICON_ASSETS = [
  { route: "/favicon.ico", contentType: "image/x-icon", buffer: readOptionalAsset("assets/favicon.ico", "[http]") },
  { route: "/icon.png", contentType: "image/png", buffer: readOptionalAsset("assets/icon.png", "[http]") }
] as const;

export interface AppDependencies {
  config: AppConfig;
  store: TaskStore;
}

export function createApp(deps: AppDependencies) {
  const { config, store } = deps;
  const app = express();
  app.disable("x-powered-by");

  const enableAccessLog = process.env.NODE_ENV !== "test" && !process.env.VITEST;

  const getRedactedEndpoint = (reqPath: string): string => {
    if (
      reqPath === config.geminiEndpoint.path ||
      reqPath.startsWith(`${config.geminiEndpoint.path}/`)
    ) {
      return "gemini";
    }
    if (reqPath === config.devEndpoint.path) {
      return "dev";
    }
    if (reqPath === "/healthz") {
      return "/healthz";
    }
    return "other";
  };

  // 标准 MCP Streamable HTTP CORS 支持（兼容浏览器端调试及 Gemini 跨源校验）
  app.use((req: Request, res: Response, next: NextFunction) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, HEAD, DELETE, OPTIONS");
    res.setHeader(
      "Access-Control-Allow-Headers",
      "Content-Type, Accept, Authorization, Mcp-Session-Id, MCP-Protocol-Version"
    );
    res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id, MCP-Protocol-Version");

    if (req.method === "OPTIONS") {
      res.status(204).end();
      return;
    }
    next();
  });

  app.use(express.json({ limit: config.limits.maxBodyBytes }));

  // 严格脱敏的访问观测日志：仅记录端点标签、HTTP/RPC 方法、状态码与关键协议头，严禁打印密钥/Token/Body
  app.use((req: Request, res: Response, next: NextFunction) => {
    const startMs = Date.now();
    const rawAccept = typeof req.headers.accept === "string" ? req.headers.accept : "-";
    res.on("finish", () => {
      if (!enableAccessLog) return;
      const endpoint = getRedactedEndpoint(req.path);
      if (endpoint === "/healthz") return;
      const elapsedMs = Date.now() - startMs;
      const protoVer =
        typeof req.headers["mcp-protocol-version"] === "string"
          ? req.headers["mcp-protocol-version"]
          : "-";
      const ua =
        typeof req.headers["user-agent"] === "string"
          ? req.headers["user-agent"].slice(0, 80)
          : "-";
      const rpcMethod =
        req.body && typeof req.body === "object" && typeof (req.body as { method?: unknown }).method === "string"
          ? (req.body as { method: string }).method
          : "-";
      console.info(
        `[http] endpoint=${endpoint} method=${req.method} rpc=${rpcMethod} status=${res.statusCode} ms=${elapsedMs} proto=${protoVer} accept="${rawAccept}" ua="${ua}"`
      );
    });
    next();
  });

  // 仅用于本机/运维探活，Nginx 对外屏蔽该路径
  app.get("/healthz", (_req, res) => {
    res.json({
      ok: true,
      service: "agent-handoff-mcp",
      tasksCount: store.count()
    });
  });

  // 静态图标路由（供浏览器与远程 MCP 客户端直接拉取 favicon / icon）
  for (const asset of STATIC_ICON_ASSETS) {
    app.get(asset.route, (_req, res) => {
      if (!asset.buffer) {
        res.status(404).end();
        return;
      }
      res.setHeader("Content-Type", asset.contentType);
      res.setHeader("Cache-Control", "public, max-age=86400");
      res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
      res.status(200).send(asset.buffer);
    });
  }

  const handleMcpPost = (profile: McpProfile) => async (req: Request, res: Response) => {
    // 兼容部分远程 MCP 客户端仅发送 Accept: application/json、*/* 或缺省 Accept，避免 SDK 误返 406
    const acceptHeader = typeof req.headers.accept === "string" ? req.headers.accept : "";
    const hasJson = acceptHeader.includes("application/json");
    const hasSse = acceptHeader.includes("text/event-stream");
    if (!hasJson || !hasSse) {
      req.headers.accept = "application/json, text/event-stream";
    }

    const server = createMcpServer(store, profile);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true
    });

    res.on("close", () => {
      void transport.close();
      void server.close();
    });

    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: "2.0",
          error: { code: -32603, message: "Internal MCP server error" },
          id: null
        });
      }
      console.error(`[${profile}] MCP transport error:`, err);
    }
  };

  const handleHeadOk = (_req: Request, res: Response) => {
    res.status(200).end();
  };

  const handleMethodNotAllowed = (_req: Request, res: Response) => {
    res.status(405).json({
      jsonrpc: "2.0",
      error: { code: -32000, message: "Method not allowed in stateless Streamable HTTP mode." },
      id: null
    });
  };

  // ===== Gemini 端点（源 IP 由 GCP VPC 防火墙控制，应用层支持高熵路径密钥） =====
  const geminiRoute = config.geminiPathSecret
    ? `${config.geminiEndpoint.path}/:secret`
    : config.geminiEndpoint.path;

  const geminiGuard = (req: Request, res: Response, next: NextFunction) => {
    if (config.geminiPathSecret) {
      const provided = String(req.params.secret ?? "");
      if (!timingSafeStringEqual(provided, config.geminiPathSecret)) {
        res.status(403).json({ error: "Forbidden: invalid endpoint secret" });
        return;
      }
    }
    next();
  };

  app.post(geminiRoute, geminiGuard, handleMcpPost("gemini"));
  app.head(geminiRoute, geminiGuard, handleHeadOk);
  app.get(geminiRoute, geminiGuard, handleMethodNotAllowed);
  app.delete(geminiRoute, geminiGuard, handleMethodNotAllowed);

  // ===== Antigravity / Codex 端点（强制 Bearer Token 鉴权） =====
  const devGuard = (req: Request, res: Response, next: NextFunction) => {
    if (config.devEndpoint.requireBearerAuth) {
      if (!verifyBearerToken(req.headers.authorization, config.devBearerToken)) {
        res.status(401).json({ error: "Unauthorized: invalid or missing Bearer token" });
        return;
      }
    }
    next();
  };

  app.post(config.devEndpoint.path, devGuard, handleMcpPost("dev"));
  app.head(config.devEndpoint.path, devGuard, handleHeadOk);
  app.get(config.devEndpoint.path, devGuard, handleMethodNotAllowed);
  app.delete(config.devEndpoint.path, devGuard, handleMethodNotAllowed);

  // 统一 JSON 解析错误与兜底错误处理（不泄露内部堆栈）
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof SyntaxError && "body" in err) {
      res.status(400).json({
        jsonrpc: "2.0",
        error: { code: -32700, message: "Parse error: invalid JSON payload" },
        id: null
      });
      return;
    }
    res.status(500).json({
      jsonrpc: "2.0",
      error: { code: -32603, message: "Internal server error" },
      id: null
    });
  });

  return app;
}
