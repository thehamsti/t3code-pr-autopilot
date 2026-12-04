import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ShellEnvironment,
  deriveT3ThreadStatus,
  localRunner,
  parseProcMeminfo,
  parseProcStatCpu,
  type Runner,
} from "../src/environments.ts";
import type { EnvironmentConfig } from "../src/types.ts";

function makeT3StateFixture(): { baseDir: string; cleanup: () => void } {
  const baseDir = mkdtempSync(join(tmpdir(), "t3code-pr-autopilot-env-"));
  const userdata = join(baseDir, "userdata");
  mkdirSync(userdata, { recursive: true });
  const db = new Database(join(userdata, "statev2.sqlite"));
  db.run(`
    CREATE TABLE orchestration_v2_projection_threads (
      thread_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      title TEXT NOT NULL,
      default_provider TEXT NOT NULL,
      runtime_mode TEXT NOT NULL,
      interaction_mode TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      archived_at TEXT,
      deleted_at TEXT,
      payload_json TEXT NOT NULL
    );
    CREATE TABLE orchestration_v2_projection_runs (
      run_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      ordinal INTEGER NOT NULL,
      provider TEXT NOT NULL,
      status TEXT NOT NULL,
      requested_at TEXT NOT NULL,
      completed_at TEXT,
      payload_json TEXT NOT NULL
    );
    CREATE TABLE orchestration_v2_projection_runtime_requests (
      runtime_request_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      node_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      resolved_at TEXT,
      payload_json TEXT NOT NULL
    );
  `);

  const insertThread = db.query(
    `INSERT INTO orchestration_v2_projection_threads
     (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, archived_at, deleted_at, payload_json)
     VALUES (?, 'proj-1', ?, 'codex', 'full-access', 'default', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z', ?, ?, ?)`,
  );
  const insertRun = db.query(
    `INSERT INTO orchestration_v2_projection_runs
     (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
     VALUES (?, ?, ?, 'codex', ?, '2026-12-01T00:00:00Z', ?, '{}')`,
  );

  insertThread.run(
    "t-running",
    "[PR full-stop] widgets#10 Fix",
    null,
    null,
    JSON.stringify({
      createdBy: "agent",
      settledAt: null,
      pullRequests: [{ repository: "Acme/Widgets", number: 10, snapshot: { state: "open" } }],
    }),
  );
  insertRun.run("r-1", "t-running", 1, "running", null);

  insertThread.run(
    "t-failed-settled",
    "[PR full-stop] widgets#11 Fix",
    null,
    null,
    JSON.stringify({
      createdBy: "agent",
      settledAt: "2026-12-04T00:00:00Z",
      pullRequests: [{ repository: "acme/widgets", number: 11 }],
    }),
  );
  insertRun.run("r-2", "t-failed-settled", 1, "failed", "2026-12-04T00:00:00Z");

  insertThread.run(
    "t-waiting",
    "Manual user thread",
    null,
    null,
    JSON.stringify({
      createdBy: "user",
      settledAt: null,
      pullRequests: [{ repository: "acme/widgets", number: 12 }],
    }),
  );
  insertRun.run("r-3", "t-waiting", 1, "running", null);
  db.run(
    `INSERT INTO orchestration_v2_projection_runtime_requests
     (runtime_request_id, thread_id, node_id, kind, status, created_at, resolved_at, payload_json)
     VALUES ('req-1', 't-waiting', 'n-1', 'approval', 'pending', '2026-12-04T00:00:00Z', NULL, '{}')`,
  );

  insertThread.run(
    "t-archived",
    "[PR full-stop] widgets#10 Old",
    "2026-12-02T00:00:00Z",
    null,
    JSON.stringify({
      createdBy: "agent",
      settledAt: null,
      pullRequests: [{ repository: "acme/widgets", number: 10 }],
    }),
  );
  insertRun.run("r-4", "t-archived", 1, "completed", "2026-12-02T00:00:00Z");

  db.close();
  return {
    baseDir,
    cleanup: () => rmSync(baseDir, { recursive: true, force: true }),
  };
}

describe("procfs parsers", () => {
  test("parseProcStatCpu extracts busy and idle jiffies", () => {
    const sample = "cpu  100 10 40 500 50 5 15 20 0 0\ncpu0 50 5 20 250 25 2 8 10 0 0\n";
    expect(parseProcStatCpu(sample)).toEqual({ busy: 190, idle: 550 });
    expect(parseProcStatCpu("not-cpu 1 2 3")).toBeNull();
  });

  test("parseProcMeminfo computes MemAvailable ratio and falls back to MemFree", () => {
    expect(parseProcMeminfo("MemTotal:       1000 kB\nMemFree:         200 kB\nMemAvailable:    600 kB\n")).toBeCloseTo(
      0.6,
      5,
    );
    expect(parseProcMeminfo("MemTotal:       1000 kB\nMemFree:         250 kB\n")).toBeCloseTo(0.25, 5);
    expect(Number.isNaN(parseProcMeminfo("invalid"))).toBe(true);
  });
});

describe("deriveT3ThreadStatus", () => {
  test("maps pending requests to waiting, active runs to running, and empty runs to idle", () => {
    expect(deriveT3ThreadStatus("running", null, true)).toBe("waiting");
    expect(deriveT3ThreadStatus("running", null, false)).toBe("running");
    expect(deriveT3ThreadStatus("failed", "2026-12-04T00:00:00Z", false)).toBe("failed");
    expect(deriveT3ThreadStatus(null, null, false)).toBe("idle");
  });
});

describe("ShellEnvironment direct SQLite queries", () => {
  test("reads running threads, tracked states, and PR-linked threads without spawning subprocesses", async () => {
    const { baseDir, cleanup } = makeT3StateFixture();
    try {
      const cfg: EnvironmentConfig = {
        name: "local",
        t3BaseDir: baseDir,
        scanDirs: [],
        scanMaxDepth: 1,
        repoMap: {},
        maxSessions: 3,
      };
      const env = new ShellEnvironment(cfg, localRunner, { useDirectLocal: true });

      const running = await env.listRunningThreadIds();
      expect(running?.sort()).toEqual(["t-running", "t-waiting"]);

      const states = await env.listThreadStates(["t-running", "t-failed-settled", "t-waiting", "t-archived", "t-missing"]);
      expect(states).not.toBeNull();
      expect(states!.get("t-running")).toEqual({
        threadId: "t-running",
        status: "running",
        archived: false,
        settled: false,
      });
      expect(states!.get("t-failed-settled")).toEqual({
        threadId: "t-failed-settled",
        status: "failed",
        archived: false,
        settled: true,
      });
      expect(states!.get("t-waiting")).toEqual({
        threadId: "t-waiting",
        status: "waiting",
        archived: false,
        settled: false,
      });
      expect(states!.get("t-archived")?.archived).toBe(true);
      expect(states!.has("t-missing")).toBe(false);

      const pr10Threads = await env.findThreadsForPr("acme/widgets", 10, "/repos/widgets");
      expect(pr10Threads.map((t) => t.threadId)).toEqual(["t-running"]);
      expect(pr10Threads[0]!.pullRequests).toEqual([
        { repository: "Acme/Widgets", number: 10, state: "open" },
      ]);

      const pr12Threads = await env.findThreadsForPr("ACME/WIDGETS", 12, "/repos/widgets");
      expect(pr12Threads).toHaveLength(1);
      expect(pr12Threads[0]!.status).toBe("waiting");
      expect(pr12Threads[0]!.createdBy).toBe("user");
    } finally {
      cleanup();
    }
  });

  test("falls back to single-project t3 thread list when remote SQLite PR lookup fails", async () => {
    const calls: string[][] = [];
    const runner: Runner = async (argv) => {
      calls.push(argv);
      if (argv[0] === "sqlite3") {
        return { exitCode: 1, stdout: "", stderr: "no such table" };
      }
      if (argv[0] === "sh" && argv[1] === "-c") {
        return {
          exitCode: 0,
          stdout: `${JSON.stringify([
            {
              threadId: "cli-thread-1",
              status: "running",
              title: "Fallback thread",
              createdBy: "user",
              link: null,
              pullRequests: [{ repository: "acme/widgets", number: 99 }],
            },
          ])}\n`,
          stderr: "",
        };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    const cfg: EnvironmentConfig = {
      name: "remote",
      ssh: "remote-host",
      t3BaseDir: "/remote/.t3",
      scanDirs: [],
      scanMaxDepth: 1,
      repoMap: {},
      maxSessions: 3,
    };
    const env = new ShellEnvironment(cfg, runner);
    const found = await env.findThreadsForPr("acme/widgets", 99, "/remote/repos/widgets");

    expect(found.map((t) => t.threadId)).toEqual(["cli-thread-1"]);
    const shCall = calls.find((c) => c[0] === "sh");
    expect(shCall?.slice(4)).toEqual(["/remote/repos/widgets"]);
  });
});
