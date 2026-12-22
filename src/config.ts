import fs from "node:fs";
import path from "node:path";
import { z } from "zod";

const RateLimitPerMinSchema = z.number().int().min(0).max(100_000).default(120);

const HttpUrlSchema = z
  .string()
  .url()
  .refine((u) => {
    try {
      const { protocol } = new URL(u);
      return protocol === "https:" || protocol === "http:";
    } catch {
      return false;
    }
  }, "serverIconUrl must use http:// or https://");

const ConfigSchema = z.object({
  host: z.string().min(1).default("127.0.0.1"),
  port: z.number().int().min(0).max(65535).default(3100),
  dataFile: z.string().min(1).default("./data/tasks.json"),
  geminiEndpoint: z.object({
    path: z.string().startsWith("/").default("/mcp/gemini"),
    pathSecretEnv: z.string().default("MCP_GEMINI_PATH_SECRET")
  }),
  devEndpoint: z.object({
    path: z.string().startsWith("/").default("/mcp/dev"),
    requireBearerAuth: z.boolean().default(true),
    bearerTokenEnv: z.string().default("MCP_DEV_TOKEN")
  }),
  limits: z
    .object({
      maxTasks: z.number().int().min(10).max(10000).default(500),
      maxBodyBytes: z.number().int().min(4096).max(5_242_880).default(262_144),
      // list_tasks / get_task_brief 单次输出硬上限（字符），超出部分截断并附续查提示
      maxResponseChars: z.number().int().min(1000).max(200_000).default(16_000),
      // in_progress 认领租约（秒），超时后视为 stale，可被其他 Agent 直接接管；0 表示关闭租约
      claimLeaseTtlSec: z.number().int().min(0).max(604_800).default(1800),
      // 永久删除/自动淘汰前滚动保留的 tasks.json 快照数量；0 表示关闭 Checkpoint
      maxCheckpoints: z.number().int().min(0).max(50).default(5),
      // 达到 maxTasks 时自动淘汰最旧的 done/cancelled 任务
      autoPruneTerminalTasks: z.boolean().default(true),
      // 每个客户端 IP 每分钟请求上限（作用于 MCP 端点）；0 表示关闭限流
      rateLimitPerMin: RateLimitPerMinSchema
    })
    .default({}),
  // 写入熔断：true 时所有写工具 Fail-Closed 返回 WRITE_LOCKED（可被 MCP_WRITE_LOCKED 覆盖）
  writeLocked: z.boolean().default(false),
  // MCP serverInfo.icons 图标地址；未配置且无 MCP_ICON_URL 时不下发 icons
  serverIconUrl: HttpUrlSchema.optional(),
  // 按组开关工具子集（默认全开）；dev 端点本身只注册 read/execute/plan 中的 5 个工具
  toolGroups: z
    .object({
      read: z.boolean().default(true), // list_tasks, get_task_brief
      execute: z.boolean().default(true), // claim_task, submit_task_result
      plan: z.boolean().default(true), // create_task_spec, update_task_spec
      review: z.boolean().default(true), // review_task
      admin: z.boolean().default(true) // cancel_or_delete_task
    })
    .default({})
});

export type ToolGroups = z.infer<typeof ConfigSchema>["toolGroups"];
export type RuntimeLimits = z.infer<typeof ConfigSchema>["limits"];

/** 解析布尔型环境变量；无法识别时返回 undefined（沿用配置文件值） */
export function parseBoolEnv(value: string | undefined): boolean | undefined {
  if (value === undefined) return undefined;
  const v = value.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(v)) return true;
  if (["0", "false", "no", "off"].includes(v)) return false;
  return undefined;
}

export type AppConfig = z.infer<typeof ConfigSchema> & {
  resolvedDataFile: string;
  geminiPathSecret: string | null;
  devBearerToken: string | null;
};

export function loadConfig(configPathArg?: string, env: NodeJS.ProcessEnv = process.env): AppConfig {
  const configPath = path.resolve(
    configPathArg ?? env.MCP_CONFIG_PATH ?? path.join(process.cwd(), "config/server.config.json")
  );
  const raw = fs.readFileSync(configPath, "utf8");
  const parsed = ConfigSchema.parse(JSON.parse(raw));
  const baseDir = process.cwd();

  const resolveMaybeRelative = (p: string): string => (path.isAbsolute(p) ? p : path.resolve(baseDir, p));

  const geminiSecretRaw = parsed.geminiEndpoint.pathSecretEnv
    ? env[parsed.geminiEndpoint.pathSecretEnv]?.trim()
    : undefined;
  const devTokenRaw = parsed.devEndpoint.bearerTokenEnv
    ? env[parsed.devEndpoint.bearerTokenEnv]?.trim()
    : undefined;

  const rateEnv = env.MCP_RATE_LIMIT_PER_MIN?.trim();
  const rateOverride =
    rateEnv && /^\d+$/.test(rateEnv) ? RateLimitPerMinSchema.parse(Number(rateEnv)) : undefined;

  return {
    ...parsed,
    limits: {
      ...parsed.limits,
      rateLimitPerMin: rateOverride ?? parsed.limits.rateLimitPerMin
    },
    writeLocked: parseBoolEnv(env.MCP_WRITE_LOCKED) ?? parsed.writeLocked,
    resolvedDataFile: resolveMaybeRelative(parsed.dataFile),
    geminiPathSecret: geminiSecretRaw && geminiSecretRaw.length > 0 ? geminiSecretRaw : null,
    devBearerToken: devTokenRaw && devTokenRaw.length > 0 ? devTokenRaw : null
  };
}
