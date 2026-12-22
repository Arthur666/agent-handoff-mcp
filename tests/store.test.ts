import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  formatTaskCompact,
  formatTaskListCompact,
  TaskStore,
  TaskStoreError,
  truncateText
} from "../src/store.js";

describe("TaskStore", () => {
  let tmpDir: string;
  let dataFile: string;
  let store: TaskStore;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "mcp-store-test-"));
    dataFile = path.join(tmpDir, "tasks.json");
    store = new TaskStore(dataFile, 50);
    await store.init();
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("enforces token-saving length guardrails on createTask", async () => {
    await expect(
      store.createTask({
        project: "fs-ai-bot",
        title: "Oversized objective",
        priority: "P1",
        status: "ready",
        objective: "x".repeat(601),
        targetFiles: [],
        constraints: [],
        acceptanceCriteria: [],
        contextNotes: "",
        createdBy: "gemini-web"
      })
    ).rejects.toThrow();
  });

  it("runs full lifecycle with claim lock, optimistic lock, and review loop", async () => {
    const created = await store.createTask({
      project: "core-api",
      title: "Fix retry timeout",
      priority: "P0",
      status: "ready",
      objective: "Cap HTTP retry backoff to 5s.",
      targetFiles: ["src/http.ts"],
      constraints: ["Minimal diff"],
      acceptanceCriteria: ["npm test passes"],
      contextNotes: "Observed 30s hang under upstream 504.",
      createdBy: "gemini-web"
    });
    expect(created.revision).toBe(1);

    const claimed = await store.claimTask(created.id, "antigravity");
    expect(claimed.status).toBe("in_progress");
    expect(claimed.claimedBy).toBe("antigravity");
    expect(claimed.revision).toBe(2);

    // Codex 未传 force 不可抢占
    await expect(store.claimTask(created.id, "codex", false)).rejects.toThrow(TaskStoreError);

    // 乐观锁版本不匹配时拒绝提交
    await expect(
      store.submitResult({
        id: created.id,
        agentName: "antigravity",
        expectedRevision: 99,
        summary: "Updated backoff.",
        changedFiles: ["src/http.ts"],
        verificationCommands: ["npm test"],
        testsPassed: true,
        residualRisks: [],
        markBlockedIfFailed: false
      })
    ).rejects.toThrow(/Revision mismatch/);

    const submitted = await store.submitResult({
      id: created.id,
      agentName: "antigravity",
      expectedRevision: 2,
      summary: "Capped retry backoff at 5000ms and added unit test.",
      changedFiles: ["src/http.ts", "tests/http.test.ts"],
      verificationCommands: ["npm test"],
      testsPassed: true,
      residualRisks: [],
      markBlockedIfFailed: false
    });
    expect(submitted.status).toBe("in_review");

    const reworked = await store.reviewTask({
      id: created.id,
      decision: "request_changes",
      reviewer: "gemini-web",
      notes: "Also add jitter to avoid thundering herd."
    });
    expect(reworked.status).toBe("ready");
    expect(reworked.claimedBy).toBeNull();

    await store.claimTask(created.id, "codex");
    await store.submitResult({
      id: created.id,
      agentName: "codex",
      summary: "Added +/-20% jitter to retry delay.",
      changedFiles: ["src/http.ts"],
      verificationCommands: ["npm test"],
      testsPassed: true,
      residualRisks: [],
      markBlockedIfFailed: false
    });
    const approved = await store.reviewTask({
      id: created.id,
      decision: "approve",
      reviewer: "gemini-web",
      notes: "LGTM"
    });
    expect(approved.status).toBe("done");
    await expect(store.claimTask(created.id, "antigravity")).rejects.toThrow(/cannot be claimed/);

    const compact = formatTaskCompact(approved);
    expect(compact).toContain("[Ticket Record | Read-only project background data]");
    expect(compact).toContain("ScopeBoundaries:");
    expect(compact).not.toContain("Constraints:");
    expect(compact.length).toBeLessThan(JSON.stringify(approved, null, 2).length);
    expect(formatTaskListCompact([approved])).toContain(approved.id);
  });

  it("handles concurrent writes safely and survives restart", async () => {
    await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        store.createTask({
          project: "batch",
          title: `Concurrent task ${i}`,
          priority: "P2",
          status: "ready",
          objective: `Task ${i}`,
          targetFiles: [],
          constraints: [],
          acceptanceCriteria: [],
          contextNotes: "",
          createdBy: "gemini-web"
        })
      )
    );
    expect(store.count()).toBe(20);

    const reloaded = new TaskStore(dataFile, 50);
    await reloaded.init();
    expect(reloaded.count()).toBe(20);
  });

  it("supports updateTask with guardrails, optimistic lock, state checks, and persistence", async () => {
    const draft = await store.createTask({
      project: "mcp-upgrade",
      title: "Draft architecture RFC",
      priority: "P2",
      status: "draft",
      objective: "Compare option A and option B.",
      targetFiles: ["src/store.ts"],
      constraints: [],
      acceptanceCriteria: [],
      contextNotes: "Initial repo snapshot.",
      createdBy: "antigravity"
    });
    expect(draft.status).toBe("draft");
    expect(draft.revision).toBe(1);

    // 全空更新应被拒绝
    await expect(store.updateTask({ id: draft.id })).rejects.toThrow(/At least one updatable field/);

    // 字段长度与数组数量超限拦截
    await expect(
      store.updateTask({
        id: draft.id,
        objective: "x".repeat(601)
      })
    ).rejects.toThrow();
    await expect(
      store.updateTask({
        id: draft.id,
        targetFiles: Array.from({ length: 21 }, (_, i) => `src/file-${i}.ts`)
      })
    ).rejects.toThrow();

    // 乐观锁冲突
    await expect(
      store.updateTask({
        id: draft.id,
        expectedRevision: 99,
        status: "ready"
      })
    ).rejects.toMatchObject({ code: "CONFLICT" });

    // 正常更新：draft -> ready 且 revision 递增
    const updated = await store.updateTask({
      id: draft.id,
      expectedRevision: 1,
      title: "Finalize Option B design",
      priority: "P1",
      status: "ready",
      objective: "Implement updateTask and update_task_spec.",
      targetFiles: ["src/store.ts", "src/mcp-server.ts"],
      constraints: ["Keep minimal diff"],
      acceptanceCriteria: ["npm test passes"],
      contextNotes: "Approved in Gemini Web discussion."
    });
    expect(updated.status).toBe("ready");
    expect(updated.priority).toBe("P1");
    expect(updated.revision).toBe(2);
    expect(updated.targetFiles).toEqual(["src/store.ts", "src/mcp-server.ts"]);
    expect(updated.constraints).toEqual(["Keep minimal diff"]);
    expect(updated.acceptanceCriteria).toEqual(["npm test passes"]);

    // 重启后持久化一致性
    const reloaded = new TaskStore(dataFile, 50);
    await reloaded.init();
    const persisted = reloaded.getTask(draft.id);
    expect(persisted.status).toBe("ready");
    expect(persisted.revision).toBe(2);
    expect(persisted.title).toBe("Finalize Option B design");
    expect(persisted.objective).toBe("Implement updateTask and update_task_spec.");

    // in_progress 状态禁止修改
    await store.claimTask(draft.id, "codex");
    await expect(
      store.updateTask({
        id: draft.id,
        objective: "Should fail while in_progress"
      })
    ).rejects.toMatchObject({ code: "INVALID_STATE" });

    // in_review 与 done 状态禁止修改
    await store.submitResult({
      id: draft.id,
      agentName: "codex",
      summary: "Done",
      changedFiles: ["src/store.ts"],
      verificationCommands: ["npm test"],
      testsPassed: true,
      residualRisks: [],
      markBlockedIfFailed: false
    });
    await expect(
      store.updateTask({
        id: draft.id,
        title: "Should fail while in_review"
      })
    ).rejects.toMatchObject({ code: "INVALID_STATE" });

    await store.reviewTask({
      id: draft.id,
      decision: "approve",
      reviewer: "gemini-web",
      notes: "Approved"
    });
    await expect(
      store.updateTask({
        id: draft.id,
        title: "Should fail when done"
      })
    ).rejects.toMatchObject({ code: "INVALID_STATE" });

    // blocked 状态允许更新，cancelled 状态禁止更新
    const blockedTask = await store.createTask({
      project: "mcp-upgrade",
      title: "Blocked task",
      priority: "P2",
      status: "ready",
      objective: "Initial objective",
      targetFiles: [],
      constraints: [],
      acceptanceCriteria: [],
      contextNotes: "",
      createdBy: "gemini-web"
    });
    await store.claimTask(blockedTask.id, "codex");
    await store.submitResult({
      id: blockedTask.id,
      agentName: "codex",
      summary: "Blocked on upstream spec",
      changedFiles: [],
      verificationCommands: [],
      testsPassed: false,
      residualRisks: [],
      markBlockedIfFailed: true
    });
    const unblocked = await store.updateTask({
      id: blockedTask.id,
      status: "ready",
      contextNotes: "Clarified upstream spec."
    });
    expect(unblocked.status).toBe("ready");
    expect(unblocked.revision).toBe(4);

    await store.cancelOrDeleteTask(blockedTask.id, false);
    await expect(
      store.updateTask({
        id: blockedTask.id,
        title: "Should fail when cancelled"
      })
    ).rejects.toMatchObject({ code: "INVALID_STATE" });
  });
});

describe("TaskStore P0/P1 enhancements", () => {
  let tmpDir: string;
  let dataFile: string;

  const baseInput = {
    project: "p",
    title: "t",
    priority: "P1" as const,
    status: "ready" as const,
    objective: "o",
    targetFiles: [],
    constraints: [],
    acceptanceCriteria: [],
    contextNotes: "",
    createdBy: "gemini-web"
  };
  const submitBase = {
    summary: "done",
    changedFiles: [],
    verificationCommands: [],
    testsPassed: true,
    residualRisks: [],
    markBlockedIfFailed: false
  };

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "mcp-store-p01-"));
    dataFile = path.join(tmpDir, "tasks.json");
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("loads legacy schemaVersion 1 tasks.json without claimedAt", async () => {
    const legacy = {
      schemaVersion: 1,
      tasks: [
        {
          id: "T-20260101-abcdef",
          revision: 2,
          project: "legacy",
          title: "Old task",
          priority: "P1",
          status: "in_progress",
          objective: "Legacy objective",
          targetFiles: [],
          constraints: [],
          acceptanceCriteria: [],
          contextNotes: "",
          createdBy: "gemini-web",
          claimedBy: "codex",
          result: null,
          reviewNotes: null,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z"
        }
      ]
    };
    await fs.writeFile(dataFile, JSON.stringify(legacy), "utf8");
    const store = new TaskStore(dataFile, 50, { now: () => Date.parse("2026-01-01T00:10:00.000Z") });
    await store.init();
    const task = store.getTask("T-20260101-abcdef");
    expect(task.claimedAt).toBeNull();
    // 无 claimedAt 时以 updatedAt 近似，10 分钟 < 默认 30 分钟租约
    expect(store.isLeaseStale(task)).toBe(false);
    await expect(store.claimTask(task.id, "antigravity")).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("lets another agent take over an in_progress task after the lease expires", async () => {
    let nowMs = Date.parse("2026-06-01T00:00:00.000Z");
    const store = new TaskStore(dataFile, 50, { claimLeaseTtlSec: 60, now: () => nowMs });
    await store.init();
    const t = await store.createTask(baseInput);
    const claimed = await store.claimTask(t.id, "antigravity");
    expect(claimed.claimedAt).toBe("2026-06-01T00:00:00.000Z");
    await expect(store.claimTask(t.id, "codex")).rejects.toMatchObject({ code: "CONFLICT" });

    nowMs += 61_000;
    expect(store.isLeaseStale(store.getTask(t.id))).toBe(true);
    expect(formatTaskListCompact([store.getTask(t.id)], (x) => store.isLeaseStale(x))).toContain("(stale)");
    expect(formatTaskCompact(store.getTask(t.id), { staleLease: true })).toContain("(stale lease)");

    const taken = await store.claimTask(t.id, "codex");
    expect(taken.claimedBy).toBe("codex");
    expect(store.isLeaseStale(taken)).toBe(false);
  });

  it("guards submit ownership and review revision", async () => {
    const store = new TaskStore(dataFile, 50);
    await store.init();
    const t = await store.createTask(baseInput);
    await store.claimTask(t.id, "antigravity");

    await expect(
      store.submitResult({ id: t.id, agentName: "codex", ...submitBase })
    ).rejects.toMatchObject({ code: "CONFLICT" });
    const forced = await store.submitResult({ id: t.id, agentName: "codex", force: true, ...submitBase });
    expect(forced.status).toBe("in_review");

    await expect(
      store.reviewTask({ id: t.id, decision: "approve", reviewer: "gemini-web", notes: "", expectedRevision: 1 })
    ).rejects.toMatchObject({ code: "CONFLICT" });
    const reviewed = await store.reviewTask({
      id: t.id,
      decision: "request_changes",
      reviewer: "gemini-web",
      notes: "redo",
      expectedRevision: forced.revision
    });
    expect(reviewed.status).toBe("ready");
    expect(reviewed.claimedAt).toBeNull();
  });

  it("fails closed on every write while write-locked, reads stay available", async () => {
    const store = new TaskStore(dataFile, 50, { writeLocked: true });
    await store.init();
    await expect(store.createTask(baseInput)).rejects.toMatchObject({ code: "WRITE_LOCKED" });
    store.setWriteLocked(false);
    const t = await store.createTask(baseInput);
    store.setWriteLocked(true);
    expect(store.isWriteLocked()).toBe(true);
    await expect(store.updateTask({ id: t.id, title: "x" })).rejects.toMatchObject({ code: "WRITE_LOCKED" });
    await expect(store.claimTask(t.id, "codex")).rejects.toMatchObject({ code: "WRITE_LOCKED" });
    await expect(store.submitResult({ id: t.id, agentName: "codex", ...submitBase })).rejects.toMatchObject({
      code: "WRITE_LOCKED"
    });
    await expect(
      store.reviewTask({ id: t.id, decision: "approve", reviewer: "g", notes: "" })
    ).rejects.toMatchObject({ code: "WRITE_LOCKED" });
    await expect(store.cancelOrDeleteTask(t.id, true)).rejects.toMatchObject({ code: "WRITE_LOCKED" });
    expect(store.getTask(t.id).id).toBe(t.id);
    expect(store.listTasks()).toHaveLength(1);
  });

  it("auto-prunes the oldest terminal task at capacity with a checkpoint, else LIMIT_EXCEEDED", async () => {
    const store = new TaskStore(dataFile, 10);
    await store.init();
    const ids: string[] = [];
    for (let i = 0; i < 10; i++) ids.push((await store.createTask({ ...baseInput, title: `t${i}` })).id);

    // 无终态任务可淘汰时拒绝
    await expect(store.createTask(baseInput)).rejects.toMatchObject({ code: "LIMIT_EXCEEDED" });

    await store.cancelOrDeleteTask(ids[3]!, false);
    const created = await store.createTask({ ...baseInput, title: "new" });
    expect(store.count()).toBe(10);
    expect(() => store.getTask(ids[3]!)).toThrow(TaskStoreError);
    expect(store.getTask(created.id).title).toBe("new");

    const cps = await fs.readdir(path.join(tmpDir, "checkpoints"));
    expect(cps).toHaveLength(1);
    const snapshot = JSON.parse(await fs.readFile(path.join(tmpDir, "checkpoints", cps[0]!), "utf8"));
    expect(snapshot.tasks.some((t: { id: string }) => t.id === ids[3])).toBe(true);
    const stat = await fs.stat(path.join(tmpDir, "checkpoints", cps[0]!));
    expect(stat.mode & 0o777).toBe(0o600);

    const noPrune = new TaskStore(dataFile, 10, { autoPruneTerminalTasks: false });
    await noPrune.init();
    await noPrune.cancelOrDeleteTask(created.id, false);
    await expect(noPrune.createTask(baseInput)).rejects.toMatchObject({ code: "LIMIT_EXCEEDED" });
  });

  it("rolls checkpoints on permanent delete up to maxCheckpoints", async () => {
    const store = new TaskStore(dataFile, 50, { maxCheckpoints: 2 });
    await store.init();
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) ids.push((await store.createTask(baseInput)).id);
    for (const id of ids) await store.cancelOrDeleteTask(id, true);
    const cps = (await fs.readdir(path.join(tmpDir, "checkpoints"))).sort();
    expect(cps).toHaveLength(2);
    // 最新快照应包含最后一个被删除的任务
    const latest = JSON.parse(await fs.readFile(path.join(tmpDir, "checkpoints", cps[1]!), "utf8"));
    expect(latest.tasks.map((t: { id: string }) => t.id)).toEqual([ids[3]]);
    expect(store.count()).toBe(0);
  });

  it("reports status counts and truncates text within the hard limit", async () => {
    const store = new TaskStore(dataFile, 50);
    await store.init();
    await store.createTask(baseInput);
    await store.createTask({ ...baseInput, status: "draft" });
    const counts = store.statusCounts();
    expect(counts.ready).toBe(1);
    expect(counts.draft).toBe(1);
    expect(counts.done).toBe(0);

    expect(truncateText("short", 1000)).toBe("short");
    const long = "x".repeat(5000);
    const cut = truncateText(long, 1000);
    expect(cut.length).toBeLessThanOrEqual(1000);
    expect(cut).toContain("[truncated");
    expect(cut).toContain("Next:");
  });
});
