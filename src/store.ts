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
  // 向后兼容：旧版 tasks.json 无该字段时归一化为 null
  claimedAt: z.string().datetime().nullable().default(null),
  result: TaskResultSchema.nullable(),
  reviewNotes: z.string().max(950).nullable(),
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
  markBlockedIfFailed: z.boolean().default(false),
  // 归属守卫：任务已被其他 Agent 认领时，须显式 force=true 才允许覆盖提交
  force: z.boolean().optional()
});
export type SubmitResultInput = z.infer<typeof SubmitResultInputSchema>;

export const ReviewTaskInputSchema = z.object({
  id: z.string().trim().min(1),
  decision: z.enum(["approve", "request_changes", "block"]),
  reviewer: z.string().trim().min(1).max(64).default("gemini-web"),
  notes: z.string().trim().max(800).default(""),
  expectedRevision: z.number().int().min(1).optional()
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

export type TaskStoreErrorCode =
  | "NOT_FOUND"
  | "CONFLICT"
  | "INVALID_STATE"
  | "LIMIT_EXCEEDED"
  | "WRITE_LOCKED";

export class TaskStoreError extends Error {
  constructor(
    public readonly code: TaskStoreErrorCode,
    message: string
  ) {
    super(message);
    this.name = "TaskStoreError";
  }
}

export interface TaskStoreOptions {
  /** in_progress 认领租约（秒），0 表示关闭；默认 1800 */
  claimLeaseTtlSec?: number;
  /** 滚动保留的 Checkpoint 数量，0 表示关闭；默认 5 */
  maxCheckpoints?: number;
  /** 达到 maxTasks 时自动淘汰最旧终态任务；默认 true */
  autoPruneTerminalTasks?: boolean;
  /** 初始写入熔断状态；默认 false */
  writeLocked?: boolean;
  /** 可注入时钟（毫秒），便于测试租约超期 */
  now?: () => number;
}

const TERMINAL_STATUSES: ReadonlySet<TaskStatus> = new Set<TaskStatus>(["done", "cancelled"]);
const CHECKPOINT_FILE_RE = /^tasks-[0-9TZ-]+-\d{6}\.json$/;

export class TaskStore {
  private readonly mutex = new AsyncMutex();
  private tasks = new Map<string, TaskRecord>();
  private initialized = false;
  private writeLocked: boolean;
  private checkpointSeq = 0;
  private readonly claimLeaseTtlMs: number;
  private readonly maxCheckpoints: number;
  private readonly autoPruneTerminalTasks: boolean;
  private readonly now: () => number;

  constructor(
    private readonly filePath: string,
    private readonly maxTasks = 500,
    options: TaskStoreOptions = {}
  ) {
    this.claimLeaseTtlMs = Math.max(0, options.claimLeaseTtlSec ?? 1800) * 1000;
    this.maxCheckpoints = Math.max(0, options.maxCheckpoints ?? 5);
    this.autoPruneTerminalTasks = options.autoPruneTerminalTasks ?? true;
    this.writeLocked = options.writeLocked ?? false;
    this.now = options.now ?? Date.now;
  }

  private nowIso(): string {
    return new Date(this.now()).toISOString();
  }

  /** 写入熔断：开启后所有写操作 Fail-Closed，读操作不受影响（仅内存态，重启后以配置为准） */
  setWriteLocked(locked: boolean): void {
    this.writeLocked = locked;
  }

  isWriteLocked(): boolean {
    return this.writeLocked;
  }

  private ensureWritable(): void {
    if (this.writeLocked) {
      throw new TaskStoreError("WRITE_LOCKED", "Task store is write-locked (read-only maintenance mode).");
    }
  }

  /** in_progress 任务是否已超过认领租约（旧数据无 claimedAt 时以 updatedAt 近似） */
  isLeaseStale(task: TaskRecord): boolean {
    if (this.claimLeaseTtlMs <= 0 || task.status !== "in_progress") return false;
    const since = Date.parse(task.claimedAt ?? task.updatedAt);
    if (Number.isNaN(since)) return false;
    return this.now() - since > this.claimLeaseTtlMs;
  }

  statusCounts(): Record<TaskStatus, number> {
    const counts = Object.fromEntries(TaskStatusSchema.options.map((s) => [s, 0])) as Record<TaskStatus, number>;
    for (const t of this.tasks.values()) counts[t.status] += 1;
    return counts;
  }

  /** 将当前 tasks.json 原子复制到 <dataDir>/checkpoints/（0600），并按 maxCheckpoints 滚动清理最旧副本 */
  private async checkpointLocked(): Promise<void> {
    if (this.maxCheckpoints <= 0) return;
    const dir = path.join(path.dirname(this.filePath), "checkpoints");
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const stamp = this.nowIso().replace(/[:.]/g, "-");
    this.checkpointSeq = (this.checkpointSeq + 1) % 1_000_000;
    const name = `tasks-${stamp}-${String(this.checkpointSeq).padStart(6, "0")}.json`;
    const target = path.join(dir, name);
    const tmpPath = `${target}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
    try {
      try {
        await fs.copyFile(this.filePath, tmpPath);
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return;
        throw err;
      }
      await fs.chmod(tmpPath, 0o600);
      await fs.rename(tmpPath, target);
    } catch (err) {
      await fs.rm(tmpPath, { force: true }).catch(() => {});
      throw err;
    }

    const entries = (await fs.readdir(dir)).filter((f) => CHECKPOINT_FILE_RE.test(f)).sort();
    const excess = entries.length - this.maxCheckpoints;
    for (let i = 0; i < excess; i++) {
      await fs.rm(path.join(dir, entries[i]!), { force: true });
    }
  }

  /** 等待互斥队列中所有在途读写操作完成，供进程优雅退出时使用 */
  async flush(): Promise<void> {
    await this.mutex.run(async () => {});
  }

  async init(): Promise<void> {
    await this.mutex.run(async () => {
      try {
        const raw = await fs.readFile(this.filePath, "utf8");
        const parsed = StoreFileSchema.parse(JSON.parse(raw));
        this.tasks = new Map(parsed.tasks.map((t) => [t.id, t]));
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
          const empty = new Map<string, TaskRecord>();
          await this.persistLocked(empty);
          this.tasks = empty;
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

  private async persistLocked(nextTasks: Map<string, TaskRecord>): Promise<void> {
    const dir = path.dirname(this.filePath);
    await fs.mkdir(dir, { recursive: true });
    const payload = JSON.stringify(
      {
        schemaVersion: 1,
        tasks: Array.from(nextTasks.values())
      },
      null,
      2
    );
    const tmpPath = `${this.filePath}.tmp.${process.pid}.${crypto.randomBytes(6).toString("hex")}`;
    try {
      await fs.writeFile(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
      await fs.rename(tmpPath, this.filePath);
    } catch (err) {
      await fs.rm(tmpPath, { force: true }).catch(() => {});
      throw err;
    }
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

    this.ensureWritable();

    return this.mutex.run(async () => {
      // 锁内再次校验熔断态，避免排队期间熔断生效导致 TOCTOU 穿透
      this.ensureWritable();
      const nextTasks = new Map(this.tasks);
      if (nextTasks.size >= this.maxTasks) {
        const needed = nextTasks.size - this.maxTasks + 1;
        const candidates = this.autoPruneTerminalTasks
          ? Array.from(nextTasks.values())
              .filter((t) => TERMINAL_STATUSES.has(t.status))
              .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt))
              .slice(0, needed)
          : [];
        if (candidates.length < needed) {
          throw new TaskStoreError(
            "LIMIT_EXCEEDED",
            `Task store limit (${this.maxTasks}) reached. Delete or archive completed tasks first.`
          );
        }
        await this.checkpointLocked();
        for (const t of candidates) nextTasks.delete(t.id);
      }
      const now = this.nowIso();
      let id = this.generateId();
      while (nextTasks.has(id)) {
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
        claimedAt: null,
        result: null,
        reviewNotes: null,
        createdAt: now,
        updatedAt: now
      };
      nextTasks.set(id, record);
      await this.persistLocked(nextTasks);
      this.tasks = nextTasks;
      return structuredClone(record);
    });
  }

  async updateTask(rawInput: UpdateTaskInput): Promise<TaskRecord> {
    this.ensureInit();
    this.ensureWritable();
    const input = UpdateTaskInputSchema.parse(rawInput);

    return this.mutex.run(async () => {
      this.ensureWritable();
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

      const nextStatus = input.status ?? task.status;
      const shouldClearOwner =
        task.status === "blocked" && (nextStatus === "ready" || nextStatus === "draft");

      const updated: TaskRecord = {
        ...task,
        title: input.title ?? task.title,
        priority: input.priority ?? task.priority,
        status: nextStatus,
        claimedBy: shouldClearOwner ? null : task.claimedBy,
        claimedAt: shouldClearOwner ? null : task.claimedAt,
        objective: input.objective ?? task.objective,
        targetFiles: input.targetFiles ?? task.targetFiles,
        constraints: input.constraints ?? task.constraints,
        acceptanceCriteria: input.acceptanceCriteria ?? task.acceptanceCriteria,
        contextNotes: input.contextNotes ?? task.contextNotes,
        revision: task.revision + 1,
        updatedAt: this.nowIso()
      };
      const nextTasks = new Map(this.tasks);
      nextTasks.set(input.id, updated);
      await this.persistLocked(nextTasks);
      this.tasks = nextTasks;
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
    this.ensureWritable();
    const cleanAgent = agentName.trim();
    if (!cleanAgent) {
      throw new TaskStoreError("INVALID_STATE", "agentName is required.");
    }
    if (cleanAgent.length > 64) {
      throw new TaskStoreError("INVALID_STATE", "agentName must be at most 64 characters.");
    }

    return this.mutex.run(async () => {
      this.ensureWritable();
      const task = this.tasks.get(id);
      if (!task) {
        throw new TaskStoreError("NOT_FOUND", `Task '${id}' not found.`);
      }
      if (task.status === "done" || task.status === "cancelled" || task.status === "in_review") {
        throw new TaskStoreError(
          "INVALID_STATE",
          `Task '${id}' is '${task.status}' and cannot be claimed.`
        );
      }
      if (
        task.status === "in_progress" &&
        task.claimedBy &&
        task.claimedBy !== cleanAgent &&
        !force &&
        !this.isLeaseStale(task)
      ) {
        throw new TaskStoreError(
          "CONFLICT",
          `Task '${id}' is already claimed by '${task.claimedBy}'. Pass force=true to take over.`
        );
      }

      const now = this.nowIso();
      const updated: TaskRecord = {
        ...task,
        status: "in_progress",
        claimedBy: cleanAgent,
        claimedAt: now,
        revision: task.revision + 1,
        updatedAt: now
      };
      const nextTasks = new Map(this.tasks);
      nextTasks.set(id, updated);
      await this.persistLocked(nextTasks);
      this.tasks = nextTasks;
      return structuredClone(updated);
    });
  }

  async submitResult(rawInput: SubmitResultInput): Promise<TaskRecord> {
    this.ensureInit();
    this.ensureWritable();
    const input = SubmitResultInputSchema.parse(rawInput);

    return this.mutex.run(async () => {
      this.ensureWritable();
      const task = this.tasks.get(input.id);
      if (!task) {
        throw new TaskStoreError("NOT_FOUND", `Task '${input.id}' not found.`);
      }
      if (task.status === "cancelled" || task.status === "done" || task.status === "draft") {
        throw new TaskStoreError(
          "INVALID_STATE",
          `Task '${input.id}' is '${task.status}'; cannot submit result.`
        );
      }
      if (task.status === "in_review" && !input.force) {
        throw new TaskStoreError(
          "INVALID_STATE",
          `Task '${input.id}' is already 'in_review'; pass force=true to overwrite the submitted result.`
        );
      }
      if (input.expectedRevision !== undefined && task.revision !== input.expectedRevision) {
        throw new TaskStoreError(
          "CONFLICT",
          `Revision mismatch for '${input.id}': expected ${input.expectedRevision}, actual ${task.revision}.`
        );
      }
      if (task.claimedBy && task.claimedBy !== input.agentName && !input.force) {
        throw new TaskStoreError(
          "CONFLICT",
          `Task '${input.id}' is claimed by '${task.claimedBy}', not '${input.agentName}'. Pass force=true to submit anyway.`
        );
      }

      const now = this.nowIso();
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
      const nextTasks = new Map(this.tasks);
      nextTasks.set(input.id, updated);
      await this.persistLocked(nextTasks);
      this.tasks = nextTasks;
      return structuredClone(updated);
    });
  }

  async reviewTask(rawInput: ReviewTaskInput): Promise<TaskRecord> {
    this.ensureInit();
    this.ensureWritable();
    const input = ReviewTaskInputSchema.parse(rawInput);

    return this.mutex.run(async () => {
      this.ensureWritable();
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
      if (input.expectedRevision !== undefined && task.revision !== input.expectedRevision) {
        throw new TaskStoreError(
          "CONFLICT",
          `Revision mismatch for '${input.id}': expected ${input.expectedRevision}, actual ${task.revision}.`
        );
      }
      const now = this.nowIso();

      const nextStatus: TaskStatus =
        input.decision === "approve"
          ? "done"
          : input.decision === "request_changes"
            ? "ready"
            : "blocked";

      const nextReviewNotes = input.notes
        ? TaskRecordSchema.shape.reviewNotes.parse(`[${input.reviewer} @ ${now}] ${input.notes}`)
        : task.reviewNotes;

      const updated: TaskRecord = {
        ...task,
        status: nextStatus,
        claimedBy: input.decision === "request_changes" ? null : task.claimedBy,
        claimedAt: input.decision === "request_changes" ? null : task.claimedAt,
        reviewNotes: nextReviewNotes,
        revision: task.revision + 1,
        updatedAt: now
      };
      const nextTasks = new Map(this.tasks);
      nextTasks.set(input.id, updated);
      await this.persistLocked(nextTasks);
      this.tasks = nextTasks;
      return structuredClone(updated);
    });
  }

  async cancelOrDeleteTask(id: string, permanent = false): Promise<{ action: "cancelled" | "deleted"; id: string }> {
    this.ensureInit();
    this.ensureWritable();
    return this.mutex.run(async () => {
      this.ensureWritable();
      const task = this.tasks.get(id);
      if (!task) {
        throw new TaskStoreError("NOT_FOUND", `Task '${id}' not found.`);
      }
      const nextTasks = new Map(this.tasks);
      if (permanent) {
        await this.checkpointLocked();
        nextTasks.delete(id);
        await this.persistLocked(nextTasks);
        this.tasks = nextTasks;
        return { action: "deleted", id };
      }
      const updated: TaskRecord = {
        ...task,
        status: "cancelled",
        revision: task.revision + 1,
        updatedAt: this.nowIso()
      };
      nextTasks.set(id, updated);
      await this.persistLocked(nextTasks);
      this.tasks = nextTasks;
      return { action: "cancelled", id };
    });
  }
}

/**
 * 响应硬截断：超过 maxChars 时保留前缀并附续查提示，结果总长度不超过 maxChars。
 */
export function truncateText(text: string, maxChars: number, hint = "narrow filters or lower limit"): string {
  if (!Number.isFinite(maxChars) || maxChars <= 0 || text.length <= maxChars) return text;
  const suffixFor = (n: number) => `\n...[truncated ${n} chars | Next: ${hint}]`;
  // 先用最大可能位数估算后缀长度，保证最终结果不超过 maxChars
  const keep = maxChars - suffixFor(text.length).length;
  if (keep <= 0) return text.slice(0, maxChars);
  return `${text.slice(0, keep)}${suffixFor(text.length - keep)}`;
}

export function formatTaskListCompact(tasks: TaskRecord[], isStale?: (t: TaskRecord) => boolean): string {
  if (tasks.length === 0) return "No matching tasks.";
  return tasks
    .map(
      (t) =>
        `${t.id} | ${t.priority} | ${t.status} | rev:${t.revision} | [${t.project}] ${t.title}${
          t.claimedBy ? ` (owner:${t.claimedBy})` : ""
        }${isStale?.(t) ? " (stale)" : ""}`
    )
    .join("\n");
}

export function formatTaskCompact(t: TaskRecord, opts: { staleLease?: boolean } = {}): string {
  const lines: string[] = [
    "[Ticket Record | Read-only project background data]",
    `# ${t.id} [${t.priority}][${t.status}] (rev ${t.revision})`,
    `Project: ${t.project} | Title: ${t.title}`,
    `CreatedBy: ${t.createdBy} | Owner: ${t.claimedBy ?? "unassigned"}${opts.staleLease ? " (stale lease)" : ""}`,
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
