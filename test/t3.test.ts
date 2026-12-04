import { describe, expect, test } from "bun:test";
import { getDefaultConfig } from "../src/config.ts";
import type { Runner } from "../src/environments.ts";
import { CliT3Client } from "../src/t3.ts";
import type { TrackedSession } from "../src/types.ts";

function makeSession(overrides: Partial<TrackedSession> = {}): TrackedSession {
  const now = "2026-12-02T20:00:00Z";
  return {
    prKey: "acme/widgets#42",
    repo: "acme/widgets",
    prNumber: 42,
    prUrl: "https://github.com/acme/widgets/pull/42",
    headRefName: "fix/settle",
    baseRefName: "main",
    headSha: "abc123",
    mode: "full-stop",
    threadId: "thread-42",
    threadLink: "https://app.t3.codes/threads/p/thread-42",
    projectPath: "/repos/widgets",
    worktreePath: "/t3/worktrees/widgets/wt-42",
    worktreeBranch: "fix/settle",
    modelProfile: "opus",
    environment: "local",
    status: "active",
    createdAt: now,
    updatedAt: now,
    lastDispatchedAt: now,
    cleanedUpAt: null,
    ...overrides,
  };
}

describe("CliT3Client.cleanupSession", () => {
  test("archives a settled thread even when its worktree was already removed, then removes the restored worktree and branch", async () => {
    const calls: Array<{ argv: string[]; stdin?: string }> = [];
    const restoredPath = "/t3/worktrees/widgets/wt-42-restored";
    const restoredBranch = "pr-auto/pr-42-restored";
    let sent = false;

    const runner: Runner = async (argv, opts) => {
      calls.push({ argv, stdin: opts?.stdin });
      if (argv[0] === "t3" && argv[2] === "show") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            threadId: "thread-42",
            projectId: "proj-1",
            title: "[PR full-stop] widgets#42",
            status: "completed",
            latestRunId: sent ? "run-2" : "run-1",
            branch: sent ? restoredBranch : "fix/settle",
            worktreePath: sent ? restoredPath : "/t3/worktrees/widgets/wt-42",
            archived: sent,
            settled: true,
          }),
          stderr: "",
        };
      }
      if (argv[0] === "t3" && argv[2] === "send") {
        sent = true;
        return { exitCode: 0, stdout: "{}", stderr: "" };
      }
      if (argv[0] === "test" && argv[1] === "-e") {
        return { exitCode: sent && argv[2] === restoredPath ? 0 : 1, stdout: "", stderr: "" };
      }
      if (argv[0] === "git" && argv[3] === "worktree" && argv[4] === "list") {
        return { exitCode: 0, stdout: "worktree /repos/widgets\nbranch refs/heads/main\n", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    const client = new CliT3Client(runner, "/t3");
    await client.cleanupSession(makeSession(), {
      ...getDefaultConfig(),
      sessionCleanupMode: "archive",
      cleanupWaitSeconds: 0.02,
      deleteLocalWorktreeBranch: true,
    });

    const sendCall = calls.find((c) => c.argv[0] === "t3" && c.argv[2] === "send");
    expect(sendCall).toBeDefined();
    expect(sendCall!.stdin).toContain('"action": "archive"');

    const removeIdx = calls.findIndex(
      (c) =>
        c.argv[0] === "git" &&
        c.argv[3] === "worktree" &&
        c.argv[4] === "remove" &&
        c.argv[6] === restoredPath,
    );
    const sendIdx = calls.findIndex((c) => c.argv[0] === "t3" && c.argv[2] === "send");
    expect(removeIdx).toBeGreaterThan(sendIdx);
    expect(calls.some((c) => c.argv[0] === "git" && c.argv[3] === "worktree" && c.argv[4] === "prune")).toBe(true);
    expect(
      calls.some(
        (c) => c.argv[0] === "git" && c.argv[3] === "branch" && c.argv[4] === "-D" && c.argv[5] === restoredBranch,
      ),
    ).toBe(true);
  });

  test("refreshes restored worktree metadata after send even when cleanupWaitSeconds is 0", async () => {
    const calls: string[][] = [];
    const restoredPath = "/t3/worktrees/widgets/wt-42-zero-wait";
    const restoredBranch = "pr-auto/pr-42-zero-wait";
    let sent = false;

    const runner: Runner = async (argv) => {
      calls.push(argv);
      if (argv[0] === "t3" && argv[2] === "show") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            threadId: "thread-42",
            status: "completed",
            latestRunId: sent ? "run-2" : "run-1",
            branch: sent ? restoredBranch : "fix/settle",
            worktreePath: sent ? restoredPath : null,
            archived: false,
            settled: true,
          }),
          stderr: "",
        };
      }
      if (argv[0] === "t3" && argv[2] === "send") {
        sent = true;
        return { exitCode: 0, stdout: "{}", stderr: "" };
      }
      if (argv[0] === "test" && argv[1] === "-e") {
        return { exitCode: sent && argv[2] === restoredPath ? 0 : 1, stdout: "", stderr: "" };
      }
      if (argv[0] === "git" && argv[3] === "worktree" && argv[4] === "list") {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    const client = new CliT3Client(runner, "/t3");
    await client.cleanupSession(makeSession(), {
      ...getDefaultConfig(),
      sessionCleanupMode: "archive",
      cleanupWaitSeconds: 0,
      deleteLocalWorktreeBranch: true,
    });

    expect(
      calls.some(
        (argv) =>
          argv[0] === "git" &&
          argv[3] === "worktree" &&
          argv[4] === "remove" &&
          argv[6] === restoredPath,
      ),
    ).toBe(true);
    expect(
      calls.some(
        (argv) => argv[0] === "git" && argv[3] === "branch" && argv[4] === "-D" && argv[5] === restoredBranch,
      ),
    ).toBe(true);
  });

  test("retains restored worktree metadata when a later cleanup poll fails", async () => {
    const calls: string[][] = [];
    const restoredPath = "/t3/worktrees/widgets/wt-42-retained";
    const restoredBranch = "pr-auto/pr-42-retained";
    let showCount = 0;

    const runner: Runner = async (argv) => {
      calls.push(argv);
      if (argv[0] === "t3" && argv[2] === "show") {
        showCount++;
        if (showCount === 1) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              threadId: "thread-42",
              status: "completed",
              latestRunId: "run-1",
              branch: "fix/settle",
              worktreePath: "/t3/worktrees/widgets/wt-42",
              archived: false,
              settled: true,
            }),
            stderr: "",
          };
        }
        if (showCount === 2) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              threadId: "thread-42",
              status: "running",
              latestRunId: "run-2",
              branch: restoredBranch,
              worktreePath: restoredPath,
              archived: false,
              settled: false,
            }),
            stderr: "",
          };
        }
        return { exitCode: 1, stdout: "", stderr: "transient show failure" };
      }
      if (argv[0] === "t3" && argv[2] === "send") {
        return { exitCode: 0, stdout: "{}", stderr: "" };
      }
      if (argv[0] === "test" && argv[1] === "-e") {
        return { exitCode: argv[2] === restoredPath ? 0 : 1, stdout: "", stderr: "" };
      }
      if (argv[0] === "git" && argv[3] === "worktree" && argv[4] === "list") {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    const client = new CliT3Client(runner, "/t3", 5);
    await client.cleanupSession(makeSession(), {
      ...getDefaultConfig(),
      sessionCleanupMode: "archive",
      cleanupWaitSeconds: 0.5,
      deleteLocalWorktreeBranch: true,
    });

    expect(showCount).toBe(3);
    expect(
      calls.some(
        (argv) =>
          argv[0] === "git" &&
          argv[3] === "worktree" &&
          argv[4] === "remove" &&
          argv[6] === restoredPath,
      ),
    ).toBe(true);
    expect(
      calls.some(
        (argv) => argv[0] === "git" && argv[3] === "branch" && argv[4] === "-D" && argv[5] === restoredBranch,
      ),
    ).toBe(true);
  });

  test("skips sending a cleanup message when sessionCleanupMode is settle and thread is already settled", async () => {
    const calls: string[][] = [];
    const runner: Runner = async (argv) => {
      calls.push(argv);
      if (argv[0] === "t3" && argv[2] === "show") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            threadId: "thread-42",
            status: "completed",
            latestRunId: "run-1",
            branch: "fix/settle",
            worktreePath: "/t3/worktrees/widgets/wt-42",
            archived: false,
            settled: true,
          }),
          stderr: "",
        };
      }
      if (argv[0] === "test" && argv[1] === "-e") {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (argv[0] === "git" && argv[3] === "worktree" && argv[4] === "list") {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    const client = new CliT3Client(runner, "/t3");
    await client.cleanupSession(makeSession(), {
      ...getDefaultConfig(),
      sessionCleanupMode: "settle",
      cleanupWaitSeconds: 0.02,
      deleteLocalWorktreeBranch: true,
    });

    expect(calls.some((argv) => argv[0] === "t3" && argv[2] === "send")).toBe(false);
    expect(calls.some((argv) => argv[0] === "git" && argv[3] === "worktree" && argv[4] === "remove")).toBe(true);
    expect(calls.some((argv) => argv[0] === "git" && argv[3] === "branch" && argv[4] === "-D")).toBe(true);
  });

  test("still prunes worktree metadata and deletes local branch if archive send fails on a missing worktree", async () => {
    const calls: string[][] = [];
    const runner: Runner = async (argv) => {
      calls.push(argv);
      if (argv[0] === "t3" && argv[2] === "show") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            threadId: "thread-42",
            status: "completed",
            latestRunId: "run-1",
            branch: "fix/settle",
            worktreePath: "/t3/worktrees/widgets/wt-42",
            archived: false,
            settled: true,
          }),
          stderr: "",
        };
      }
      if (argv[0] === "t3" && argv[2] === "send") {
        return { exitCode: 1, stdout: "", stderr: "worktree missing" };
      }
      if (argv[0] === "test" && argv[1] === "-e") {
        return { exitCode: 1, stdout: "", stderr: "" };
      }
      if (argv[0] === "git" && argv[3] === "worktree" && argv[4] === "list") {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    const client = new CliT3Client(runner, "/t3");
    await client.cleanupSession(makeSession(), {
      ...getDefaultConfig(),
      sessionCleanupMode: "archive",
      cleanupWaitSeconds: 0.02,
      deleteLocalWorktreeBranch: true,
    });

    expect(calls.some((argv) => argv[0] === "t3" && argv[2] === "send")).toBe(true);
    expect(calls.some((argv) => argv[0] === "git" && argv[3] === "worktree" && argv[4] === "prune")).toBe(true);
    expect(calls.some((argv) => argv[0] === "git" && argv[3] === "branch" && argv[4] === "-D")).toBe(true);
  });
});

describe("CliT3Client.listThreads", () => {
  test("skips truncated or malformed JSON lines without crashing", async () => {
    const runner: Runner = async () => ({
      exitCode: 0,
      stdout: [
        JSON.stringify([{ threadId: "t-1", status: "completed", title: "Good", createdBy: "agent", pullRequests: [] }]),
        '[{"threadId":"truncated-json"',
        JSON.stringify([{ threadId: "t-2", status: "running", title: "Also good", createdBy: "user", pullRequests: [] }]),
      ].join("\n"),
      stderr: "",
    });

    const client = new CliT3Client(runner, "/t3");
    const threads = await client.listThreads(["/repos/a", "/repos/b", "/repos/c"]);
    expect(threads.map((t) => t.threadId)).toEqual(["t-1", "t-2"]);
  });
});
