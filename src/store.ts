import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";

export const TaskStatusSchema = z.enum([
  "draft",
  "ready",
  "in_progress",
  "in_review",
  "done",
  "blocked",
  "cancelled"
]);
export type TaskStatus = z.infer<typeof TaskStatusSchema>;

export const TaskPrioritySchema = z.enum(["P0", "P1", "P2", "P3"]);
export type TaskPriority = z.infer<typeof TaskPrioritySchema>;

export const TaskResultSchema = z.object({
  summary: z.string().min(1).max(1500),
  changedFiles: z.array(z.string().min(1).max(260)).max(50).default([]),
  verificationCommands: z.array(z.string().min(1).max(300)).max(20).default([]),
  testsPassed: z.boolean(),
  residualRisks: z.array(z.string().min(1).max(300)).max(10).default([]),
  reportedBy: z.string().min(1).max(64),
  reportedAt: z.string().datetime()
});
export type TaskResult = z.infer<typeof TaskResultSchema>;

export const TaskRecordSchema = z.object({
  id: z.string().min(1),
  revision: z.number().int().min(1),
  project: z.string().min(1).max(64),
  title: z.string().min(1).max(120),
  priority: TaskPrioritySchema,
  status: TaskStatusSchema,
  objective: z.string().min(1).max(600),
  targetFiles: z.array(z.string().min(1).max(260)).max(20),
  constraints: z.array(z.string().min(1).max(200)).max(10),
  acceptanceCriteria: z.array(z.string().min(1).max(200)).max(10),
  contextNotes: z.string().max(2000),
  createdBy: z.string().min(1).max(64),
  claimedBy: z.string().max(64).nullable(),
  result: TaskResultSchema.nullable(),
  reviewNotes: z.string().max(800).nullable(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime()
});
export type TaskRecord = z.infer<typeof TaskRecordSchema>;

export const CreateTaskInputSchema = z.object({
  project: z.string().trim().min(1).max(64),
  title: z.string().trim().min(1).max(120),
  priority: TaskPrioritySchema.default("P1"),
  status: z.enum(["draft", "ready"]).default("ready"),
  objective: z.string().trim().min(1).max(600),
  targetFiles: z.array(z.string().trim().min(1).max(260)).max(20).default([]),
  constraints: z.array(z.string().trim().min(1).max(200)).max(10).default([]),
  acceptanceCriteria: z.array(z.string().trim().min(1).max(200)).max(10).default([]),
  contextNotes: z.string().trim().max(2000).default(""),
  createdBy: z.string().trim().min(1).max(64).default("gemini-web")
});
export type CreateTaskInput = z.infer<typeof CreateTaskInputSchema>;

export const UpdateTaskInputSchema = z
  .object({
    id: z.string().trim().min(1),
    expectedRevision: z.number().int().min(1).optional(),
    title: z.string().trim().min(1).max(120).optional(),
    priority: TaskPrioritySchema.optional(),
    status: z.enum(["draft", "ready"]).optional(),
    objective: z.string().trim().min(1).max(600).optional(),
    targetFiles: z.array(z.string().trim().min(1).max(260)).max(20).optional(),
    constraints: z.array(z.string().trim().min(1).max(200)).max(10).optional(),
    acceptanceCriteria: z.array(z.string().trim().min(1).max(200)).max(10).optional(),
    contextNotes: z.string().trim().max(2000).optional()
  })
  .refine(
    (v) =>
      v.title !== undefined ||
      v.priority !== undefined ||
      v.status !== undefined ||
      v.objective !== undefined ||
      v.targetFiles !== undefined ||
      v.constraints !== undefined ||
      v.acceptanceCriteria !== undefined ||
      v.contextNotes !== undefined,
    { message: "At least one updatable field must be provided." }
  );
export type UpdateTaskInput = z.infer<typeof UpdateTaskInputSchema>;

export const SubmitResultInputSchema = z.object({
  id: z.string().trim().min(1),
  agentName: z.string().trim().min(1).max(64),
  expectedRevision: z.number().int().min(1).optional(),
  summary: z.string().trim().min(1).max(1500),
  changedFiles: z.array(z.string().trim().min(1).max(260)).max(50).default([]),
  verificationCommands: z.array(z.string().trim().min(1).max(300)).max(20).default([]),
  testsPassed: z.boolean(),
  residualRisks: z.array(z.string().trim().min(1).max(300)).max(10).default([]),
  markBlockedIfFailed: z.boolean().default(false)
});
export type SubmitResultInput = z.infer<typeof SubmitResultInputSchema>;

export const ReviewTaskInputSchema = z.object({
  id: z.string().trim().min(1),
  decision: z.enum(["approve", "request_changes", "block"]),
  reviewer: z.string().trim().min(1).max(64).default("gemini-web"),
  notes: z.string().trim().max(800).default("")
});
export type ReviewTaskInput = z.infer<typeof ReviewTaskInputSchema>;

const StoreFileSchema = z.object({
  schemaVersion: z.literal(1),
  tasks: z.array(TaskRecordSchema)
});

const PRIORITY_RANK: Record<TaskPriority, number> = { P0: 0, P1: 1, P2: 2, P3: 3 };

class AsyncMutex {
  private chain: Promise<void> = Promise.resolve();

  async run<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.chain;
    let release!: () => void;
    this.chain = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

export class TaskStoreError extends Error {
  constructor(
    public readonly code: "NOT_FOUND" | "CONFLICT" | "INVALID_STATE" | "LIMIT_EXCEEDED",
    message: string
  ) {
    super(message);
    this.name = "TaskStoreError";
  }
}

export class TaskStore {
  private readonly mutex = new AsyncMutex();
  private tasks = new Map<string, TaskRecord>();
  private initialized = false;

  constructor(
    private readonly filePath: string,
    private readonly maxTasks = 500
  ) {}

  async init(): Promise<void> {
    await this.mutex.run(async () => {
      try {
        const raw = await fs.readFile(this.filePath, "utf8");
        const parsed = StoreFileSchema.parse(JSON.parse(raw));
        this.tasks = new Map(parsed.tasks.map((t) => [t.id, t]));
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
          this.tasks = new Map();
          await this.persistLocked();
        } else {
          throw err;
        }
      }
      this.initialized = true;
    });
  }

  private ensureInit(): void {
    if (!this.initialized) {
      throw new Error("TaskStore not initialized. Call init() first.");
    }
  }

  private async persistLocked(): Promise<void> {
    const dir = path.dirname(this.filePath);
    await fs.mkdir(dir, { recursive: true });
    const payload = JSON.stringify(
      {
        schemaVersion: 1,
        tasks: Array.from(this.tasks.values())
      },
      null,
      2
    );
    const tmpPath = `${this.filePath}.tmp.${process.pid}.${crypto.randomBytes(6).toString("hex")}`;
    await fs.writeFile(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
    await fs.rename(tmpPath, this.filePath);
  }

  private generateId(): string {
    const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, "");
    const suffix = crypto.randomBytes(3).toString("hex");
    return `T-${stamp}-${suffix}`;
  }

  count(): number {
    return this.tasks.size;
  }

  async createTask(rawInput: CreateTaskInput): Promise<TaskRecord> {
    this.ensureInit();
    const input = CreateTaskInputSchema.parse(rawInput);

    return this.mutex.run(async () => {
      if (this.tasks.size >= this.maxTasks) {
        throw new TaskStoreError(
          "LIMIT_EXCEEDED",
          `Task store limit (${this.maxTasks}) reached. Delete or archive completed tasks first.`
        );
      }
      const now = new Date().toISOString();
      let id = this.generateId();
      while (this.tasks.has(id)) {
        id = this.generateId();
      }
      const record: TaskRecord = {
        id,
        revision: 1,
        project: input.project,
        title: input.title,
        priority: input.priority,
        status: input.status,
        objective: input.objective,
        targetFiles: input.targetFiles,
        constraints: input.constraints,
        acceptanceCriteria: input.acceptanceCriteria,
        contextNotes: input.contextNotes,
        createdBy: input.createdBy,
        claimedBy: null,
        result: null,
        reviewNotes: null,
        createdAt: now,
        updatedAt: now
      };
      this.tasks.set(id, record);
      await this.persistLocked();
      return structuredClone(record);
    });
  }

  async updateTask(rawInput: UpdateTaskInput): Promise<TaskRecord> {
    this.ensureInit();
    const input = UpdateTaskInputSchema.parse(rawInput);

    return this.mutex.run(async () => {
      const task = this.tasks.get(input.id);
      if (!task) {
        throw new TaskStoreError("NOT_FOUND", `Task '${input.id}' not found.`);
      }
      if (task.status !== "draft" && task.status !== "ready" && task.status !== "blocked") {
        throw new TaskStoreError(
          "INVALID_STATE",
          `Task '${input.id}' is '${task.status}'. Only 'draft', 'ready', or 'blocked' tasks can be updated.`
        );
      }
      if (input.expectedRevision !== undefined && task.revision !== input.expectedRevision) {
        throw new TaskStoreError(
          "CONFLICT",
          `Revision mismatch for '${input.id}': expected ${input.expectedRevision}, actual ${task.revision}.`
        );
      }

      const updated: TaskRecord = {
        ...task,
        title: input.title ?? task.title,
        priority: input.priority ?? task.priority,
        status: input.status ?? task.status,
        objective: input.objective ?? task.objective,
        targetFiles: input.targetFiles ?? task.targetFiles,
        constraints: input.constraints ?? task.constraints,
        acceptanceCriteria: input.acceptanceCriteria ?? task.acceptanceCriteria,
        contextNotes: input.contextNotes ?? task.contextNotes,
        revision: task.revision + 1,
        updatedAt: new Date().toISOString()
      };
      this.tasks.set(input.id, updated);
      await this.persistLocked();
      return structuredClone(updated);
    });
  }

  listTasks(filters?: {
    project?: string;
    statuses?: TaskStatus[];
    limit?: number;
  }): TaskRecord[] {
    this.ensureInit();
    const limit = Math.min(Math.max(filters?.limit ?? 20, 1), 50);
    const statusSet = filters?.statuses && filters.statuses.length > 0 ? new Set(filters.statuses) : null;
    const projectFilter = filters?.project?.trim().toLowerCase();

    return Array.from(this.tasks.values())
      .filter((t) => (!statusSet || statusSet.has(t.status)))
      .filter((t) => (!projectFilter || t.project.toLowerCase() === projectFilter))
      .sort((a, b) => {
        const pDiff = PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority];
        if (pDiff !== 0) return pDiff;
        return b.updatedAt.localeCompare(a.updatedAt);
      })
      .slice(0, limit)
      .map((t) => structuredClone(t));
  }

  getTask(id: string): TaskRecord {
    this.ensureInit();
    const task = this.tasks.get(id);
    if (!task) {
      throw new TaskStoreError("NOT_FOUND", `Task '${id}' not found.`);
    }
    return structuredClone(task);
  }

  async claimTask(id: string, agentName: string, force = false): Promise<TaskRecord> {
    this.ensureInit();
    const cleanAgent = agentName.trim();
    if (!cleanAgent) {
      throw new TaskStoreError("INVALID_STATE", "agentName is required.");
    }

    return this.mutex.run(async () => {
      const task = this.tasks.get(id);
      if (!task) {
        throw new TaskStoreError("NOT_FOUND", `Task '${id}' not found.`);
      }
      if (task.status === "done" || task.status === "cancelled") {
        throw new TaskStoreError(
          "INVALID_STATE",
          `Task '${id}' is '${task.status}' and cannot be claimed.`
        );
      }
      if (
        task.status === "in_progress" &&
        task.claimedBy &&
        task.claimedBy !== cleanAgent &&
        !force
      ) {
        throw new TaskStoreError(
          "CONFLICT",
          `Task '${id}' is already claimed by '${task.claimedBy}'. Pass force=true to take over.`
        );
      }

      const updated: TaskRecord = {
        ...task,
        status: "in_progress",
        claimedBy: cleanAgent,
        revision: task.revision + 1,
        updatedAt: new Date().toISOString()
      };
      this.tasks.set(id, updated);
      await this.persistLocked();
      return structuredClone(updated);
    });
  }

  async submitResult(rawInput: SubmitResultInput): Promise<TaskRecord> {
    this.ensureInit();
    const input = SubmitResultInputSchema.parse(rawInput);

    return this.mutex.run(async () => {
      const task = this.tasks.get(input.id);
      if (!task) {
        throw new TaskStoreError("NOT_FOUND", `Task '${input.id}' not found.`);
      }
      if (task.status === "cancelled" || task.status === "done") {
        throw new TaskStoreError(
          "INVALID_STATE",
          `Task '${input.id}' is '${task.status}'; cannot submit result.`
        );
      }
      if (input.expectedRevision !== undefined && task.revision !== input.expectedRevision) {
        throw new TaskStoreError(
          "CONFLICT",
          `Revision mismatch for '${input.id}': expected ${input.expectedRevision}, actual ${task.revision}.`
        );
      }

      const now = new Date().toISOString();
      const nextStatus: TaskStatus =
        !input.testsPassed && input.markBlockedIfFailed ? "blocked" : "in_review";

      const updated: TaskRecord = {
        ...task,
        status: nextStatus,
        claimedBy: task.claimedBy ?? input.agentName,
        result: {
          summary: input.summary,
          changedFiles: input.changedFiles,
          verificationCommands: input.verificationCommands,
          testsPassed: input.testsPassed,
          residualRisks: input.residualRisks,
          reportedBy: input.agentName,
          reportedAt: now
        },
        revision: task.revision + 1,
        updatedAt: now
      };
      this.tasks.set(input.id, updated);
      await this.persistLocked();
      return structuredClone(updated);
    });
  }

  async reviewTask(rawInput: ReviewTaskInput): Promise<TaskRecord> {
    this.ensureInit();
    const input = ReviewTaskInputSchema.parse(rawInput);

    return this.mutex.run(async () => {
      const task = this.tasks.get(input.id);
      if (!task) {
        throw new TaskStoreError("NOT_FOUND", `Task '${input.id}' not found.`);
      }
      if (task.status !== "in_review" && task.status !== "blocked") {
        throw new TaskStoreError(
          "INVALID_STATE",
          `Task '${input.id}' is '${task.status}'. Only 'in_review' or 'blocked' tasks can be reviewed.`
        );
      }

      const nextStatus: TaskStatus =
        input.decision === "approve"
          ? "done"
          : input.decision === "request_changes"
            ? "ready"
            : "blocked";

      const updated: TaskRecord = {
        ...task,
        status: nextStatus,
        claimedBy: input.decision === "request_changes" ? null : task.claimedBy,
        reviewNotes: input.notes
          ? `[${input.reviewer} @ ${new Date().toISOString()}] ${input.notes}`
          : task.reviewNotes,
        revision: task.revision + 1,
        updatedAt: new Date().toISOString()
      };
      this.tasks.set(input.id, updated);
      await this.persistLocked();
      return structuredClone(updated);
    });
  }

  async cancelOrDeleteTask(id: string, permanent = false): Promise<{ action: "cancelled" | "deleted"; id: string }> {
    this.ensureInit();
    return this.mutex.run(async () => {
      const task = this.tasks.get(id);
      if (!task) {
        throw new TaskStoreError("NOT_FOUND", `Task '${id}' not found.`);
      }
      if (permanent) {
        this.tasks.delete(id);
        await this.persistLocked();
        return { action: "deleted", id };
      }
      const updated: TaskRecord = {
        ...task,
        status: "cancelled",
        revision: task.revision + 1,
        updatedAt: new Date().toISOString()
      };
      this.tasks.set(id, updated);
      await this.persistLocked();
      return { action: "cancelled", id };
    });
  }
}

export function formatTaskListCompact(tasks: TaskRecord[]): string {
  if (tasks.length === 0) return "No matching tasks.";
  return tasks
    .map(
      (t) =>
        `${t.id} | ${t.priority} | ${t.status} | rev:${t.revision} | [${t.project}] ${t.title}${
          t.claimedBy ? ` (owner:${t.claimedBy})` : ""
        }`
    )
    .join("\n");
}

export function formatTaskCompact(t: TaskRecord): string {
  const lines: string[] = [
    "[Ticket Record | Read-only project background data]",
    `# ${t.id} [${t.priority}][${t.status}] (rev ${t.revision})`,
    `Project: ${t.project} | Title: ${t.title}`,
    `CreatedBy: ${t.createdBy} | Owner: ${t.claimedBy ?? "unassigned"}`,
    `Objective: ${t.objective}`
  ];
  if (t.targetFiles.length > 0) {
    lines.push(`TargetFiles: ${t.targetFiles.join(", ")}`);
  }
  if (t.constraints.length > 0) {
    lines.push("ScopeBoundaries:");
    for (const c of t.constraints) lines.push(`- ${c}`);
  }
  if (t.acceptanceCriteria.length > 0) {
    lines.push("AcceptanceCriteria:");
    for (const a of t.acceptanceCriteria) lines.push(`- ${a}`);
  }
  if (t.contextNotes) {
    lines.push(`Context: ${t.contextNotes}`);
  }
  if (t.reviewNotes) {
    lines.push(`ReviewNotes: ${t.reviewNotes}`);
  }
  if (t.result) {
    lines.push(
      `Result (${t.result.testsPassed ? "TESTS_PASS" : "TESTS_FAIL"} by ${t.result.reportedBy}): ${t.result.summary}`
    );
    if (t.result.changedFiles.length > 0) {
      lines.push(`ChangedFiles: ${t.result.changedFiles.join(", ")}`);
    }
    if (t.result.verificationCommands.length > 0) {
      lines.push(`VerifiedWith: ${t.result.verificationCommands.join(" ; ")}`);
    }
    if (t.result.residualRisks.length > 0) {
      lines.push(`Risks: ${t.result.residualRisks.join(" ; ")}`);
    }
  }
  return lines.join("\n");
}
