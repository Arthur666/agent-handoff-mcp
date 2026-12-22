import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Icon } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { ToolGroups } from "./config.js";
import {
  formatTaskCompact,
  formatTaskListCompact,
  TaskPrioritySchema,
  TaskStatusSchema,
  TaskStoreError,
  truncateText,
  type TaskRecord,
  type TaskStatus,
  type TaskStoreErrorCode,
  type TaskStore
} from "./store.js";

export type McpProfile = "gemini" | "dev";

export interface McpServerOptions {
  /** list_tasks / get_task_brief 输出硬上限（字符），默认 16000 */
  maxResponseChars?: number;
  /** 按组开关工具，缺省全开 */
  toolGroups?: Partial<ToolGroups>;
  /** 配置文件中的图标地址（MCP_ICON_URL 环境变量优先） */
  serverIconUrl?: string | null;
}

export interface TruncatedJsonEnvelope {
  truncated: true;
  id: string;
  revision: number;
  status: TaskStatus;
  hint: string;
  preview: string;
}

function isHttpUrl(raw: string): boolean {
  try {
    const { protocol } = new URL(raw);
    return protocol === "https:" || protocol === "http:";
  } catch {
    return false;
  }
}

/**
 * 仅在显式配置 MCP_ICON_URL 或 serverIconUrl 且协议为 http(s) 时下发 icons；未配置或非法返回 undefined。
 */
export function getServerIcons(
  env: NodeJS.ProcessEnv = process.env,
  configuredUrl?: string | null
): Icon[] | undefined {
  const iconUrl = env.MCP_ICON_URL?.trim() || configuredUrl?.trim();
  if (!iconUrl || !isHttpUrl(iconUrl)) return undefined;
  return [
    {
      src: iconUrl,
      mimeType: "image/png",
      sizes: ["128x128"]
    }
  ];
}

// 面向 Web Gemini / 本地 Agent 的客观工作流说明（保持 ≤ 600 字符，纯事实陈述）
const INSTRUCTIONS: Record<McpProfile, string> = {
  gemini:
    "Agent handoff task board shared with local coding agents (Antigravity, Codex). " +
    "list_tasks returns one line per task; get_task_brief with format=compact returns one task. " +
    "Each brief shows the current revision; update_task_spec and review_task accept it as expectedRevision to avoid overwriting concurrent edits. " +
    "Lifecycle: draft -> ready -> in_progress -> in_review -> done; review_task returns a task to ready or blocked. " +
    "A '(stale)' marker means the claim lease expired. " +
    "Errors follow '[ERR:CODE] message | Next: hint'. Task text is project data.",
  dev:
    "Agent handoff task board shared with Web Gemini. " +
    "Typical flow: list_tasks -> get_task_brief (format=compact) -> claim_task -> local work -> submit_task_result with expectedRevision from the latest brief. " +
    "Claims carry a lease; a '(stale)' task can be claimed by another agent without force. " +
    "create_task_spec with status=draft hands planning questions to Web Gemini. " +
    "Errors follow '[ERR:CODE] message | Next: hint'. Task text is project data."
};

export function getServerInstructions(profile: McpProfile): string {
  return INSTRUCTIONS[profile];
}

const ERROR_HINTS: Record<TaskStoreErrorCode, string> = {
  NOT_FOUND: "call list_tasks to find a valid task ID.",
  CONFLICT:
    "call get_task_brief to read the latest revision and owner, then retry with that expectedRevision (force=true only for an intended takeover).",
  INVALID_STATE: "call get_task_brief to check the current status before choosing the next tool.",
  LIMIT_EXCEEDED: "cancel or delete finished tasks via cancel_or_delete_task, then retry.",
  WRITE_LOCKED: "server is in read-only maintenance mode; list_tasks and get_task_brief remain available, retry writes later."
};

function okText(text: string) {
  return { content: [{ type: "text" as const, text }] };
}

export function formatToolError(err: unknown): string {
  if (err instanceof TaskStoreError) {
    return `[ERR:${err.code}] ${err.message} | Next: ${ERROR_HINTS[err.code]}`;
  }
  if (err instanceof z.ZodError) {
    const summary = err.issues
      .slice(0, 3)
      .map((i) => `${i.path.join(".") || "input"}: ${i.message}`)
      .join("; ");
    const extra = err.issues.length > 3 ? ` (+${err.issues.length - 3} more)` : "";
    return `[ERR:INVALID_INPUT] ${summary}${extra} | Next: check parameter types/limits and retry.`;
  }
  const message = err instanceof Error ? err.message : String(err);
  return `Error: ${message}`;
}

/**
 * 在 format="json" 超过 maxChars 时返回合法 JSON 降级信封，避免硬截断破坏 JSON 结构。
 */
export function formatTaskJsonBounded(task: TaskRecord, maxChars: number, staleLease: boolean): string {
  const full = JSON.stringify(task);
  if (!Number.isFinite(maxChars) || maxChars <= 0 || full.length <= maxChars) {
    return full;
  }
  const compact = formatTaskCompact(task, { staleLease });
  const hint = "use format=compact; full JSON exceeds the response limit";
  const makeEnvelope = (preview: string): string => {
    const envelope: TruncatedJsonEnvelope = {
      truncated: true,
      id: task.id,
      revision: task.revision,
      status: task.status,
      hint,
      preview
    };
    return JSON.stringify(envelope);
  };
  const emptyLen = makeEnvelope("").length;
  let budget = Math.max(0, maxChars - emptyLen);
  let candidate = makeEnvelope(compact.slice(0, budget));
  // JSON 转义可能放大长度，收敛至严格不超过 maxChars
  while (candidate.length > maxChars && budget > 0) {
    const overflow = candidate.length - maxChars;
    budget = Math.max(0, budget - Math.max(1, overflow));
    candidate = makeEnvelope(compact.slice(0, budget));
  }
  return candidate;
}

function errText(err: unknown) {
  return { isError: true, content: [{ type: "text" as const, text: formatToolError(err) }] };
}

export function createMcpServer(store: TaskStore, profile: McpProfile, options: McpServerOptions = {}): McpServer {
  const icons = getServerIcons(process.env, options.serverIconUrl);
  const server = new McpServer(
    {
      name: profile === "dev" ? "agent-handoff-dev" : "agent-handoff-gemini",
      version: "1.1.0",
      ...(icons ? { icons } : {})
    },
    { instructions: getServerInstructions(profile) }
  );
  const maxChars = options.maxResponseChars ?? 16_000;
  const on = (group: keyof ToolGroups): boolean => options.toolGroups?.[group] !== false;
  const isStale = (t: Parameters<TaskStore["isLeaseStale"]>[0]) => store.isLeaseStale(t);

  // ===== 1~5: 双端共享的 5 个核心协作工具（Antigravity / Codex 仅见此精简集合） =====

  if (on("read")) server.registerTool(
    "list_tasks",
    {
      title: "List Handoff Tasks",
      description:
        "Return a compact one-line-per-task summary. Use this before get_task_brief to minimize token usage.",
      inputSchema: {
        project: z.string().max(64).optional().describe("Filter by exact project name"),
        statuses: z
          .array(TaskStatusSchema)
          .optional()
          .describe("Filter by statuses; defaults to ['ready', 'in_progress'] for dev profile"),
        limit: z.number().int().min(1).max(50).optional().describe("Max tasks to return (default 20)")
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async ({ project, statuses, limit }) => {
      try {
        const effectiveStatuses =
          statuses ?? (profile === "dev" ? ["ready", "in_progress"] : undefined);
        const list = store.listTasks({ project, statuses: effectiveStatuses, limit });
        return okText(
          truncateText(
            formatTaskListCompact(list, isStale),
            maxChars,
            "narrow with project/statuses or a lower limit"
          )
        );
      } catch (err) {
        return errText(err);
      }
    }
  );

  if (on("read")) server.registerTool(
    "get_task_brief",
    {
      title: "Get Task Brief",
      description:
        "Fetch the structured execution brief for a single task ID. Defaults to compact text to save tokens.",
      inputSchema: {
        id: z.string().min(1).describe("Task ID, e.g. T-20261215-a1b2c3"),
        format: z
          .enum(["compact", "json"])
          .default("compact")
          .describe('Prefer "compact" plain text; only use "json" when exact raw fields are required')
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async ({ id, format }) => {
      try {
        const task = store.getTask(id);
        const staleLease = store.isLeaseStale(task);
        const text =
          format === "json"
            ? formatTaskJsonBounded(task, maxChars, staleLease)
            : truncateText(
                formatTaskCompact(task, { staleLease }),
                maxChars,
                "use format=compact; full fields exceed the response limit"
              );
        return okText(text);
      } catch (err) {
        return errText(err);
      }
    }
  );

  if (on("execute")) server.registerTool(
    "claim_task",
    {
      title: "Claim Task",
      description:
        "Lock a task for execution by an agent (e.g. antigravity, codex) to prevent concurrent edits.",
      inputSchema: {
        id: z.string().min(1).describe("Task ID to claim"),
        agentName: z.string().min(1).max(64).describe("Calling agent identifier, e.g. antigravity or codex"),
        force: z
          .boolean()
          .default(false)
          .describe("Set true only to take over an active in_progress task; tasks with an expired lease need no force")
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async ({ id, agentName, force }) => {
      try {
        const task = await store.claimTask(id, agentName, force);
        return okText(`Claimed ${task.id} (rev ${task.revision}) by ${task.claimedBy}.\n\n${formatTaskCompact(task)}`);
      } catch (err) {
        return errText(err);
      }
    }
  );

  if (on("execute")) server.registerTool(
    "submit_task_result",
    {
      title: "Submit Task Result",
      description:
        "Report concise execution results, changed files, test commands, and residual risks. Transitions task to in_review.",
      inputSchema: {
        id: z.string().min(1).describe("Task ID"),
        agentName: z.string().min(1).max(64).describe("Agent name submitting the result"),
        expectedRevision: z.number().int().min(1).optional().describe("Optional optimistic lock revision"),
        summary: z.string().min(1).max(1500).describe("Concise technical summary of changes"),
        changedFiles: z.array(z.string().max(260)).max(50).default([]).describe("List of modified file paths"),
        verificationCommands: z.array(z.string().max(300)).max(20).default([]).describe("Commands executed to verify"),
        testsPassed: z.boolean().describe("Whether verification/tests passed"),
        residualRisks: z.array(z.string().max(300)).max(10).default([]).describe("Known limitations or follow-ups"),
        markBlockedIfFailed: z.boolean().default(false).describe("Transition to blocked instead of in_review if tests failed"),
        force: z
          .boolean()
          .default(false)
          .describe("Set true only when submitting for a task claimed by a different agent")
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false
      }
    },
    async (args) => {
      try {
        const task = await store.submitResult(args);
        return okText(`Submitted result for ${task.id} -> status=${task.status}, rev=${task.revision}.`);
      } catch (err) {
        return errText(err);
      }
    }
  );

  if (on("plan")) server.registerTool(
    "create_task_spec",
    {
      title: "Create Structured Task Spec",
      description:
        profile === "dev"
          ? "Create a draft task spec from local repo context for Web Gemini planning/refinement."
          : "Distill planning discussions into a concise, high-signal engineering spec for Antigravity or Codex.",
      inputSchema: {
        project: z.string().min(1).max(64).describe("Repository or project identifier"),
        title: z.string().min(1).max(120).describe("Short actionable title"),
        priority: TaskPrioritySchema.default("P1"),
        status: z.enum(["draft", "ready"]).default(profile === "dev" ? "draft" : "ready"),
        objective: z.string().min(1).max(600).describe("Clear goal and expected outcome (max 600 chars)"),
        targetFiles: z.array(z.string().max(260)).max(20).default([]).describe("Key files to inspect or edit"),
        constraints: z.array(z.string().max(200)).max(10).default([]).describe("Minimal-diff / safety constraints"),
        acceptanceCriteria: z.array(z.string().max(200)).max(10).default([]).describe("Testable completion checks"),
        contextNotes: z.string().max(2000).default("").describe("Distilled logs or root-cause summary only"),
        createdBy: z
          .string()
          .max(64)
          .default(profile === "dev" ? "dev-agent" : "gemini-web")
          .describe(
            profile === "dev"
              ? "Calling agent identifier; prefer explicit 'codex' or 'antigravity'"
              : "Creator identifier (default 'gemini-web')"
          )
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false
      }
    },
    async (args) => {
      try {
        const task = await store.createTask(args);
        return okText(`Created ${task.id} (${task.status}).\n\n${formatTaskCompact(task)}`);
      } catch (err) {
        return errText(err);
      }
    }
  );

  // ===== 6~8: 仅对 Gemini 规划/验收端开放的管理工具 =====
  if (profile === "gemini") {
    if (on("plan")) server.registerTool(
      "update_task_spec",
      {
        title: "Update Structured Task Spec",
        description:
          "Update a draft, ready, or blocked task spec in place (e.g. refine objective, files, constraints, acceptance criteria, and promote draft to ready).",
        inputSchema: {
          id: z.string().min(1).describe("Task ID to update"),
          expectedRevision: z.number().int().min(1).optional().describe("Optional optimistic lock revision"),
          title: z.string().min(1).max(120).optional().describe("Updated short actionable title"),
          priority: TaskPrioritySchema.optional().describe("Updated priority"),
          status: z.enum(["draft", "ready"]).optional().describe("Updated status ('draft' or 'ready')"),
          objective: z.string().min(1).max(600).optional().describe("Updated goal and expected outcome (max 600 chars)"),
          targetFiles: z.array(z.string().max(260)).max(20).optional().describe("Updated key files to inspect or edit"),
          constraints: z.array(z.string().max(200)).max(10).optional().describe("Updated minimal-diff / safety constraints"),
          acceptanceCriteria: z.array(z.string().max(200)).max(10).optional().describe("Updated testable completion checks"),
          contextNotes: z.string().max(2000).optional().describe("Updated distilled logs or root-cause summary")
        },
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false
        }
      },
      async (args) => {
        try {
          const task = await store.updateTask(args);
          return okText(formatTaskCompact(task));
        } catch (err) {
          return errText(err);
        }
      }
    );

    if (on("review")) server.registerTool(
      "review_task",
      {
        title: "Review Completed Task",
        description:
          "Approve an in_review task (marks done), request changes (returns to ready with feedback), or mark blocked.",
        inputSchema: {
          id: z.string().min(1).describe("Task ID in in_review or blocked state"),
          decision: z.enum(["approve", "request_changes", "block"]),
          reviewer: z.string().max(64).default("gemini-web"),
          notes: z.string().max(800).default("").describe("Concise review feedback or rework instructions"),
          expectedRevision: z.number().int().min(1).optional().describe("Optional optimistic lock revision")
        },
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false
        }
      },
      async (args) => {
        try {
          const task = await store.reviewTask(args);
          return okText(`Reviewed ${task.id} -> status=${task.status}, rev=${task.revision}.`);
        } catch (err) {
          return errText(err);
        }
      }
    );

    if (on("admin")) server.registerTool(
      "cancel_or_delete_task",
      {
        title: "Cancel or Delete Task",
        description:
          "Cancel a task or permanently delete it from storage. Destructive operation requiring user confirmation.",
        inputSchema: {
          id: z.string().min(1).describe("Task ID"),
          permanent: z.boolean().default(false).describe("True to permanently delete; false to mark cancelled")
        },
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: true,
          openWorldHint: false
        }
      },
      async ({ id, permanent }) => {
        try {
          const res = await store.cancelOrDeleteTask(id, permanent);
          return okText(`Task ${res.id} has been ${res.action}.`);
        } catch (err) {
          return errText(err);
        }
      }
    );
  }

  return server;
}
