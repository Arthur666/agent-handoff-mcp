import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  formatTaskCompact,
  formatTaskListCompact,
  TaskStore,
  TaskStoreError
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
