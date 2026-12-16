import fs from "node:fs";
import path from "node:path";
import { z } from "zod";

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
      maxBodyBytes: z.number().int().min(4096).max(5_242_880).default(262_144)
    })
    .default({})
});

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

  return {
    ...parsed,
    resolvedDataFile: resolveMaybeRelative(parsed.dataFile),
    geminiPathSecret: geminiSecretRaw && geminiSecretRaw.length > 0 ? geminiSecretRaw : null,
    devBearerToken: devTokenRaw && devTokenRaw.length > 0 ? devTokenRaw : null
  };
}
