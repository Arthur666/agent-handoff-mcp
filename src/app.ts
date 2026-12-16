import express, { type NextFunction, type Request, type Response } from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { AppConfig } from "./config.js";
import { createMcpServer, type McpProfile } from "./mcp-server.js";
import { timingSafeStringEqual, verifyBearerToken } from "./security.js";
import type { TaskStore } from "./store.js";

export interface AppDependencies {
  config: AppConfig;
  store: TaskStore;
}

export function createApp(deps: AppDependencies) {
  const { config, store } = deps;
  const app = express();
  app.disable("x-powered-by");

  app.use(express.json({ limit: config.limits.maxBodyBytes }));

  // 仅用于本机/运维探活，Nginx 对外屏蔽该路径
  app.get("/healthz", (_req, res) => {
    res.json({
      ok: true,
      service: "agent-handoff-mcp",
      tasksCount: store.count()
    });
  });

  const handleMcpPost = (profile: McpProfile) => async (req: Request, res: Response) => {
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
