import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Icon } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { readOptionalAsset } from "./assets.js";
import {
  formatTaskCompact,
  formatTaskListCompact,
  TaskPrioritySchema,
  TaskStatusSchema,
  type TaskStore
} from "./store.js";

export type McpProfile = "gemini" | "dev";

const MAX_EMBEDDED_ICON_BYTES = 64 * 1024;

export function loadServerIcons(): Icon[] | undefined {
  const iconBuffer = readOptionalAsset("assets/icon.png", "[mcp]");
  if (!iconBuffer) {
    return undefined;
  }

  if (iconBuffer.byteLength > MAX_EMBEDDED_ICON_BYTES) {
    console.warn(
      `[mcp] Skipping embedded server icon (${iconBuffer.byteLength} bytes > ${MAX_EMBEDDED_ICON_BYTES} bytes limit).`
    );
    return undefined;
  }

  return [
    {
      src: `data:image/png;base64,${iconBuffer.toString("base64")}`,
      mimeType: "image/png",
      sizes: ["128x128"]
    }
  ];
}

const SERVER_ICONS = loadServerIcons();

function okText(text: string) {
  return { content: [{ type: "text" as const, text }] };
}

function errText(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return { isError: true, content: [{ type: "text" as const, text: `Error: ${message}` }] };
}

export function createMcpServer(store: TaskStore, profile: McpProfile): McpServer {
  const server = new McpServer({
    name: profile === "dev" ? "agent-handoff-dev" : "agent-handoff-gemini",
    version: "1.1.0",
    ...(SERVER_ICONS ? { icons: SERVER_ICONS } : {})
  });

  // ===== 1~5: 双端共享的 5 个核心协作工具（Antigravity / Codex 仅见此精简集合） =====

  server.registerTool(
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
        return okText(formatTaskListCompact(list));
      } catch (err) {
        return errText(err);
      }
    }
  );

  server.registerTool(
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
        return okText(format === "json" ? JSON.stringify(task) : formatTaskCompact(task));
      } catch (err) {
        return errText(err);
      }
    }
  );

  server.registerTool(
    "claim_task",
    {
      title: "Claim Task",
      description:
        "Lock a task for execution by an agent (e.g. antigravity, codex) to prevent concurrent edits.",
      inputSchema: {
        id: z.string().min(1).describe("Task ID to claim"),
        agentName: z.string().min(1).max(64).describe("Calling agent identifier, e.g. antigravity or codex"),
        force: z.boolean().default(false).describe("Set true only to take over a stale in_progress task")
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

  server.registerTool(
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
        markBlockedIfFailed: z.boolean().default(false).describe("Transition to blocked instead of in_review if tests failed")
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

  server.registerTool(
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
    server.registerTool(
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

    server.registerTool(
      "review_task",
      {
        title: "Review Completed Task",
        description:
          "Approve an in_review task (marks done), request changes (returns to ready with feedback), or mark blocked.",
        inputSchema: {
          id: z.string().min(1).describe("Task ID in in_review or blocked state"),
          decision: z.enum(["approve", "request_changes", "block"]),
          reviewer: z.string().max(64).default("gemini-web"),
          notes: z.string().max(800).default("").describe("Concise review feedback or rework instructions")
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

    server.registerTool(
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
