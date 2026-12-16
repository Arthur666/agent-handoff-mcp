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
});
