import { describe, expect, test } from "bun:test";
import { getDefaultConfig } from "../src/config.ts";
import type { ExecutionEnvironment, HostHealth } from "../src/environments.ts";
import type { GitHubClient, PrBasicInfo } from "../src/github.ts";
import { Orchestrator, environmentCapacity } from "../src/orchestrator.ts";
import { StateStore } from "../src/state.ts";
import {
  isSafeWorktreeToRemove,
  type ProjectThreadSummary,
  type StartThreadParams,
  type T3Client,
  type T3ThreadInfo,
} from "../src/t3.ts";
import type { AppConfig, PrSnapshot, TrackedSession, TriggerEvent } from "../src/types.ts";

const REPO = "acme/widgets";
const HEALTHY: HostHealth = { reachable: true, cpus: 16, cpuBusy: 0.2, memAvailableRatio: 0.6 };

interface FakeEnv extends ExecutionEnvironment {
  started: StartThreadParams[];
  sent: Array<{ threadId: string; message: string }>;
  cleaned: TrackedSession[];
  killed: string[];
  threadStatus: Map<string, string>;
  foreignThreads: ProjectThreadSummary[];
  health: HostHealth;
  failFirstStart: boolean;
  extraRunning: string[];
}

function makeEnv(name: string, opts: { maxSessions?: number; repos?: string[] } = {}): FakeEnv {
  const repos = new Map((opts.repos ?? [REPO]).map((r) => [r, `/repos/${name}/${r.split("/")[1]}`]));
  let counter = 0;
  const env: FakeEnv = {
    name,
    maxSessions: opts.maxSessions ?? 2,
    started: [],
    sent: [],
    cleaned: [],
    killed: [],
    threadStatus: new Map(),
    foreignThreads: [],
    health: HEALTHY,
    failFirstStart: false,
    extraRunning: [],
    async probeHealth() {
      return env.health;
    },
    async listRunningThreadIds() {
      return [
        ...[...env.threadStatus].filter(([, status]) => status === "running").map(([id]) => id),
        ...env.foreignThreads.filter((t) => t.status === "running").map((t) => t.threadId),
        ...env.extraRunning,
      ];
    },
    async resolveRepoPath(repo) {
      return repos.get(repo.toLowerCase()) ?? null;
    },
    async listRepos() {
      return repos;
    },
    t3: {} as T3Client,
  };
  const t3: T3Client = {
    async listThreads() {
      return env.foreignThreads;
    },
    async planWorktree(_repoPath, headRefName) {
      return { baseRef: `origin/${headRefName}`, branchName: headRefName, usesCustomBranch: false };
    },
    async startThread(params) {
      env.started.push(params);
      if (env.failFirstStart) {
        env.failFirstStart = false;
        throw new Error("Simulated provider quota error");
      }
      const threadId = `${name}-thread-${++counter}`;
      env.threadStatus.set(threadId, "running");
      return {
        threadId,
        threadLink: `https://app.t3.codes/threads/${name}/${threadId}`,
        worktreePath: `/t3/worktrees/${threadId}`,
        worktreeBranch: params.worktreeBranch,
      };
    },
    async sendMessage(threadId, message) {
      env.sent.push({ threadId, message });
    },
    async showThread(threadId): Promise<T3ThreadInfo | null> {
      const status = env.threadStatus.get(threadId);
      if (!status) return null;
      return {
        threadId,
        projectId: "p",
        title: "t",
        link: null,
        status,
        latestRunId: "r",
        pendingRequestCount: 0,
        branch: "b",
        worktreePath: `/t3/worktrees/${threadId}`,
        archived: false,
        settled: false,
      };
    },
    async cleanupSession(session) {
      env.cleaned.push(session);
    },
    async killWorktreeProcesses(worktreePath) {
      env.killed.push(worktreePath);
      return 1;
    },
  };
  (env as { t3: T3Client }).t3 = t3;
  return env;
}

function livePr(number: number, overrides: Partial<PrBasicInfo> = {}): PrBasicInfo {
  return {
    repo: REPO,
    number,
    title: `PR ${number}`,
    url: `https://github.com/${REPO}/pull/${number}`,
    state: "OPEN",
    isDraft: false,
    merged: false,
    headRefName: `branch-${number}`,
    headSha: `sha-${number}`,
    baseRefName: "main",
    author: "octocat",
    ...overrides,
  };
}

function makeGithub(
  openPrs: PrSnapshot[],
  live: Map<number, PrBasicInfo>,
  requestReviewers: GitHubClient["requestReviewers"] = async () => {},
): GitHubClient {
  return {
    requestReviewers,
    async resolveCurrentUser() {
      return "octocat";
    },
    async fetchOpenPullRequests() {
      return openPrs;
    },
    async fetchPullRequest(_repo, number) {
      return live.get(number) ?? livePr(number);
    },
    async findOpenPrsByCommit() {
      return [];
    },
  };
}

function makeConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    ...getDefaultConfig(),
    githubUser: "octocat",
    debounceMs: 0,
    prCooldownSeconds: 300,
    ...overrides,
  };
}

function trigger(prNumber: number, mode: "full-stop" | "full-send" = "full-stop"): TriggerEvent {
  return {
    dedupeKey: `ci:${prNumber}:${mode}`,
    kind: mode === "full-send" ? "merge_queue_failure" : "ci_failure",
    mode,
    repo: REPO,
    prNumber,
    prUrl: `https://github.com/${REPO}/pull/${prNumber}`,
    prTitle: `PR ${prNumber}`,
    headRefName: `branch-${prNumber}`,
    headSha: `sha-${prNumber}`,
    baseRefName: "main",
    source: "poll",
    summary: `CI failed on ${prNumber}`,
    details: "test: failure",
    occurredAt: new Date().toISOString(),
  };
}

function queue(orchestrator: Orchestrator, t: TriggerEvent): void {
  orchestrator.enqueueTrigger(t, true);
  orchestrator.flushPrBatch(`${t.repo.toLowerCase()}#${t.prNumber}`);
}

describe("Orchestrator", () => {
  test("falls back across models, escalates to full-send on the same thread, and cleans up on merge", async () => {
    const state = new StateStore(":memory:");
    const env = makeEnv("alpha");
    env.failFirstStart = true;
    const openPrs: PrSnapshot[] = [
      {
        repo: REPO,
        number: 796,
        title: "PR 796",
        url: `https://github.com/${REPO}/pull/796`,
        state: "OPEN",
        isDraft: false,
        merged: false,
        headRefName: "branch-796",
        headSha: "sha-796",
        headCommitCommittedAt: "2026-11-30T10:00:00Z",
        baseRefName: "main",
        author: "octocat",
        failingChecks: [{ name: "test", conclusion: "failure" }],
        unresolvedThreads: [],
        reviews: [],
        issueComments: [],
        mergeQueueEntry: null,
        mergeQueueTimeline: [],
      },
    ];
    const live = new Map<number, PrBasicInfo>();
    const orchestrator = new Orchestrator(makeConfig(), state, makeGithub(openPrs, live), [env]);

    const poll1 = await orchestrator.runPollCycle();
    expect(poll1.sessionsDispatched).toBe(1);
    expect(env.started.map((p) => p.modelProfile.name)).toEqual(["gemini-4-neon-high", "opus-5.5-medium"]);
    expect(env.started[1]!.message).toContain("full stop");
    expect(env.started[1]!.message).toContain("Do NOT call `watch_pull_request`");

    const poll2 = await orchestrator.runPollCycle();
    expect(poll2.triggersFound).toBe(0);

    const threadId = state.getActiveSession(`${REPO}#796`)!.threadId;
    env.threadStatus.set(threadId, "completed");
    queue(orchestrator, trigger(796, "full-send"));
    await orchestrator.runSchedulerTick();
    expect(env.sent).toHaveLength(1);
    expect(env.sent[0]!.threadId).toBe(threadId);
    expect(env.sent[0]!.message).toContain("ESCALATION to full send");
    expect(state.getActiveSession(`${REPO}#796`)?.mode).toBe("full-send");

    openPrs.length = 0;
    live.set(796, livePr(796, { state: "MERGED", merged: true }));
    const poll3 = await orchestrator.runPollCycle();
    expect(poll3.sessionsCleanedUp).toBe(1);
    expect(env.cleaned[0]!.threadId).toBe(threadId);
    expect(state.getSession(`${REPO}#796`)?.status).toBe("cleaned_up");
    orchestrator.stop();
    state.close();
  });

  for (const closed of [
    { state: "CLOSED" as const, merged: false },
    { state: "MERGED" as const, merged: true },
  ]) {
    test(`drops a queued trigger without messaging the thread once the PR is ${closed.state}`, async () => {
      const state = new StateStore(":memory:");
      const env = makeEnv("alpha");
      const now = new Date().toISOString();
      state.upsertSession({
        prKey: `${REPO}#900`,
        repo: REPO,
        prNumber: 900,
        prUrl: `https://github.com/${REPO}/pull/900`,
        headRefName: "branch-900",
        baseRefName: "main",
        headSha: "sha-900",
        mode: "full-stop",
        threadId: "t-900",
        threadLink: null,
        projectPath: "/repos/alpha/widgets",
        worktreePath: "/t3/worktrees/t-900",
        worktreeBranch: "branch-900",
        modelProfile: "opus",
        environment: "alpha",
        status: "active",
        createdAt: now,
        updatedAt: now,
        lastDispatchedAt: now,
        cleanedUpAt: null,
      });
      const live = new Map([[900, livePr(900, closed)]]);
      const orchestrator = new Orchestrator(makeConfig(), state, makeGithub([], live), [env]);

      queue(orchestrator, trigger(900));
      await orchestrator.runSchedulerTick();

      expect(env.sent).toHaveLength(0);
      expect(env.started).toHaveLength(0);
      expect(state.listJobs()).toHaveLength(0);
      orchestrator.stop();
      state.close();
    });
  }

  test("a reported failing check stays quiet across polls while a newly failing check still dispatches", async () => {
    const state = new StateStore(":memory:");
    const env = makeEnv("alpha");
    const snapshot = (checks: string[]): PrSnapshot => ({
      repo: REPO,
      number: 41,
      title: "PR 41",
      url: `https://github.com/${REPO}/pull/41`,
      state: "OPEN",
      isDraft: false,
      merged: false,
      headRefName: "branch-41",
      headSha: "sha-41",
      headCommitCommittedAt: "2026-11-30T10:00:00Z",
      baseRefName: "main",
      author: "octocat",
      failingChecks: checks.map((name) => ({ name, conclusion: "failure" })),
      unresolvedThreads: [],
      reviews: [],
      issueComments: [],
      mergeQueueEntry: null,
      mergeQueueTimeline: [],
    });
    const openPrs = [snapshot(["Check"])];
    const live = new Map([[41, livePr(41)]]);
    const orchestrator = new Orchestrator(makeConfig(), state, makeGithub(openPrs, live), [env]);

    expect((await orchestrator.runPollCycle()).sessionsDispatched).toBe(1);
    const threadId = state.getActiveSession(`${REPO}#41`)!.threadId;
    env.threadStatus.set(threadId, "completed");

    expect((await orchestrator.runPollCycle()).triggersFound).toBe(0);
    expect(env.sent).toHaveLength(0);

    openPrs[0] = snapshot(["Check", "Integration"]);
    expect((await orchestrator.runPollCycle()).triggersFound).toBe(1);
    expect(state.listJobs().flatMap((j) => j.triggers.map((t) => t.dedupeKey))).toEqual(["ci:sha-41:Integration"]);
    orchestrator.stop();
    state.close();
  });

  test("re-polling does not re-count triggers already waiting in the queue", async () => {
    const state = new StateStore(":memory:");
    const env = makeEnv("alpha");
    env.health = { ...HEALTHY, cpuBusy: 0.95 };
    const snapshot: PrSnapshot = {
      repo: REPO,
      number: 40,
      title: "PR 40",
      url: `https://github.com/${REPO}/pull/40`,
      state: "OPEN",
      isDraft: false,
      merged: false,
      headRefName: "branch-40",
      headSha: "sha-40",
      headCommitCommittedAt: "2026-11-30T10:00:00Z",
      baseRefName: "main",
      author: "octocat",
      failingChecks: [{ name: "test", conclusion: "failure" }],
      unresolvedThreads: [],
      reviews: [],
      issueComments: [],
      mergeQueueEntry: null,
      mergeQueueTimeline: [],
    };
    const orchestrator = new Orchestrator(makeConfig(), state, makeGithub([snapshot], new Map()), [env]);
    expect((await orchestrator.runPollCycle()).triggersFound).toBe(1);
    expect((await orchestrator.runPollCycle()).triggersFound).toBe(0);
    expect(state.listJobs()).toHaveLength(1);
    orchestrator.stop();
    state.close();
  });

  test("caps busy sessions per environment and balances new work across environments", async () => {
    const state = new StateStore(":memory:");
    const a = makeEnv("alpha", { maxSessions: 3 });
    const b = makeEnv("beta", { maxSessions: 3 });
    const orchestrator = new Orchestrator(makeConfig(), state, makeGithub([], new Map()), [a, b]);

    for (const n of [1, 2, 3, 4, 5, 6, 7, 8]) queue(orchestrator, trigger(n));
    const tick1 = await orchestrator.runSchedulerTick();
    expect(tick1.dispatched).toBe(6);
    expect(a.started).toHaveLength(3);
    expect(b.started).toHaveLength(3);
    expect(state.listJobs()).toHaveLength(2);

    expect((await orchestrator.runSchedulerTick()).dispatched).toBe(0);

    const finished = state.listActiveSessions().find((s) => s.environment === "beta")!;
    b.threadStatus.set(finished.threadId, "completed");
    expect((await orchestrator.runSchedulerTick()).dispatched).toBe(1);
    expect(b.started).toHaveLength(4);
    expect(a.started).toHaveLength(3);
    orchestrator.stop();
    state.close();
  });

  test("a warm host stops growing and an overloaded host takes nothing new", async () => {
    const state = new StateStore(":memory:");
    const warm = makeEnv("alpha", { maxSessions: 3 });
    const orchestrator = new Orchestrator(makeConfig(), state, makeGithub([], new Map()), [warm]);
    queue(orchestrator, trigger(50));
    await orchestrator.runSchedulerTick();
    expect(warm.started).toHaveLength(1);

    warm.health = { ...HEALTHY, cpuBusy: 0.7 };
    queue(orchestrator, trigger(51));
    await orchestrator.runSchedulerTick();
    expect(warm.started).toHaveLength(1);

    warm.health = HEALTHY;
    await orchestrator.runSchedulerTick();
    expect(warm.started).toHaveLength(2);
    orchestrator.stop();
    state.close();
  });

  test("routes away from an overloaded host and to the host that has the clone", async () => {
    const state = new StateStore(":memory:");
    const overloaded = makeEnv("alpha");
    overloaded.health = { reachable: true, cpus: 24, cpuBusy: 0.97, memAvailableRatio: 0.1 };
    const mac = makeEnv("beta");
    const noClone = makeEnv("tiny", { repos: [] });
    const orchestrator = new Orchestrator(makeConfig(), state, makeGithub([], new Map()), [
      overloaded,
      noClone,
      mac,
    ]);

    queue(orchestrator, trigger(10));
    await orchestrator.runSchedulerTick();
    expect(overloaded.started).toHaveLength(0);
    expect(noClone.started).toHaveLength(0);
    expect(mac.started).toHaveLength(1);
    expect(state.getActiveSession(`${REPO}#10`)?.environment).toBe("beta");
    orchestrator.stop();
    state.close();
  });

  test("defers when another T3 thread is already working on the PR", async () => {
    const state = new StateStore(":memory:");
    const env = makeEnv("alpha");
    env.foreignThreads = [
      {
        threadId: "human-thread",
        status: "running",
        title: "manual fix",
        createdBy: "user",
        link: null,
        pullRequests: [{ repository: REPO, number: 20 }],
      },
    ];
    const orchestrator = new Orchestrator(makeConfig(), state, makeGithub([], new Map()), [env]);

    queue(orchestrator, trigger(20));
    await orchestrator.runSchedulerTick();
    expect(env.started).toHaveLength(0);
    const job = state.getJob(`${REPO}#20`);
    expect(job?.deferReason).toContain("already working on this PR");
    expect(Date.parse(job!.notBefore)).toBeGreaterThan(Date.now());
    orchestrator.stop();
    state.close();
  });

  test("re-attaches to an idle dispatcher thread for the PR but never messages a user's thread", async () => {
    const state = new StateStore(":memory:");
    const env = makeEnv("beta");
    env.threadStatus.set("earlier-dispatch", "completed");
    env.threadStatus.set("users-thread", "completed");
    env.foreignThreads = [
      {
        threadId: "users-thread",
        status: "completed",
        title: "Multi-region API routing",
        createdBy: "user",
        link: null,
        pullRequests: [{ repository: REPO, number: 21 }, { repository: REPO, number: 22 }],
      },
      {
        threadId: "earlier-dispatch",
        status: "completed",
        title: "[PR full-stop] widgets#21 Fix",
        createdBy: "agent",
        link: null,
        pullRequests: [{ repository: REPO, number: 21 }],
      },
    ];
    const orchestrator = new Orchestrator(makeConfig(), state, makeGithub([], new Map()), [env]);

    queue(orchestrator, trigger(21));
    queue(orchestrator, trigger(22));
    await orchestrator.runSchedulerTick();
    expect(env.sent.map((s) => s.threadId)).toEqual(["earlier-dispatch"]);
    expect(env.started.map((p) => p.worktreeBranch)).toEqual(["branch-22"]);
    expect(env.sent.some((s) => s.threadId === "users-thread")).toBe(false);
    orchestrator.stop();
    state.close();
  });

  test("counts every busy thread on the host, including ones it did not start", async () => {
    const state = new StateStore(":memory:");
    const env = makeEnv("alpha", { maxSessions: 3 });
    env.foreignThreads = ["u1", "u2"].map((threadId) => ({
      threadId,
      status: "running",
      title: "user work",
      createdBy: "user",
      link: null,
      pullRequests: [],
    }));
    const orchestrator = new Orchestrator(makeConfig(), state, makeGithub([], new Map()), [env]);

    for (const n of [60, 61, 62]) queue(orchestrator, trigger(n));
    const tick = await orchestrator.runSchedulerTick();
    expect(tick.dispatched).toBe(1);
    expect(tick.environments[0]!.busy).toBe(3);
    orchestrator.stop();
    state.close();
  });

  test("sheds load after the grace period and requeues the newest session to resume", async () => {
    const state = new StateStore(":memory:");
    const env = makeEnv("alpha", { maxSessions: 2 });
    const orchestrator = new Orchestrator(makeConfig(), state, makeGithub([], new Map()), [env]);
    queue(orchestrator, trigger(30));
    queue(orchestrator, trigger(31));
    await orchestrator.runSchedulerTick();
    expect(env.started).toHaveLength(2);

    env.health = { reachable: true, cpus: 24, cpuBusy: 0.99, memAvailableRatio: 0.05 };
    await orchestrator.runSchedulerTick();
    expect(env.killed).toHaveLength(0);

    const realNow = Date.now;
    Date.now = () => realNow() + 3 * 60_000;
    try {
      await orchestrator.runSchedulerTick();
    } finally {
      Date.now = realNow;
    }
    expect(env.killed).toHaveLength(1);
    expect(env.sent.at(-1)!.message).toContain("Load shedding");
    expect(state.listJobs().map((j) => j.kind)).toEqual(["resume"]);
    orchestrator.stop();
    state.close();
  });

  test("counts subagents and threads in unscanned projects from the host's running runs", async () => {
    const state = new StateStore(":memory:");
    const env = makeEnv("alpha", { maxSessions: 3 });
    env.extraRunning = ["subagent-of-586", "user-thread-elsewhere"];
    const orchestrator = new Orchestrator(makeConfig(), state, makeGithub([], new Map()), [env]);

    for (const n of [70, 71]) queue(orchestrator, trigger(n));
    const tick = await orchestrator.runSchedulerTick();
    expect(tick.dispatched).toBe(1);
    expect(env.started).toHaveLength(1);
    orchestrator.stop();
    state.close();
  });

  test("takes nothing when the running-thread census is unavailable", async () => {
    const state = new StateStore(":memory:");
    const env = makeEnv("alpha");
    env.listRunningThreadIds = async () => null;
    const orchestrator = new Orchestrator(makeConfig(), state, makeGithub([], new Map()), [env]);
    queue(orchestrator, trigger(80));
    expect((await orchestrator.runSchedulerTick()).dispatched).toBe(0);
    orchestrator.stop();
    state.close();
  });

  test("does not shed sessions on a busy but healthy host", async () => {
    const state = new StateStore(":memory:");
    const env = makeEnv("alpha", { maxSessions: 1 });
    const orchestrator = new Orchestrator(makeConfig(), state, makeGithub([], new Map()), [env]);
    queue(orchestrator, trigger(90));
    await orchestrator.runSchedulerTick();
    env.extraRunning = ["user-a", "user-b", "user-c"];
    const realNow = Date.now;
    try {
      await orchestrator.runSchedulerTick();
      Date.now = () => realNow() + 5 * 60_000;
      await orchestrator.runSchedulerTick();
    } finally {
      Date.now = realNow;
    }
    expect(env.killed).toHaveLength(0);
    orchestrator.stop();
    state.close();
  });

  test("environmentCapacity holds steady when warm and drops to zero when overloaded", () => {
    const config = { overloadCpuBusy: 0.85, minMemAvailableRatio: 0.15 };
    expect(environmentCapacity(2, 0, HEALTHY, config)).toBe(2);
    expect(environmentCapacity(2, 1, { ...HEALTHY, cpuBusy: 0.7 }, config)).toBe(1);
    expect(environmentCapacity(2, 1, { ...HEALTHY, cpuBusy: 0.9 }, config)).toBe(0);
    expect(environmentCapacity(2, 0, { ...HEALTHY, memAvailableRatio: 0.1 }, config)).toBe(0);
    expect(environmentCapacity(2, 0, { ...HEALTHY, reachable: false }, config)).toBe(0);
  });

  test("isSafeWorktreeToRemove refuses primary repo root and unrelated paths", () => {
    expect(isSafeWorktreeToRemove("/home/u/repo", "/home/u/repo", "/home/u/.t3")).toBe(false);
    expect(isSafeWorktreeToRemove("/home/u/.t3/worktrees/repo/x", "/home/u/repo", "/home/u/.t3")).toBe(true);
    expect(isSafeWorktreeToRemove("/tmp/other", "/home/u/repo", "/home/u/.t3")).toBe(false);
  });

  test("dispatches full-stop for merge conflicts, dedupes on same headSha, and follows up on a new conflicting headSha", async () => {
    const state = new StateStore(":memory:");
    const env = makeEnv("alpha");
    const prSnapshot: PrSnapshot = {
      repo: REPO,
      number: 512,
      title: "PR with conflicts",
      url: `https://github.com/${REPO}/pull/512`,
      state: "OPEN",
      isDraft: false,
      merged: false,
      mergeable: "CONFLICTING",
      mergeStateStatus: "DIRTY",
      headRefName: "branch-512",
      headSha: "sha-512-a",
      headCommitCommittedAt: "2026-11-30T10:00:00Z",
      baseRefName: "main",
      author: "octocat",
      failingChecks: [],
      unresolvedThreads: [],
      reviews: [],
      issueComments: [],
      mergeQueueEntry: null,
      mergeQueueTimeline: [],
    };
    const live = new Map<number, PrBasicInfo>([
      [512, livePr(512, { headSha: "sha-512-a" })],
    ]);
    const orchestrator = new Orchestrator(
      makeConfig({ prCooldownSeconds: 0 }),
      state,
      makeGithub([prSnapshot], live),
      [env],
    );

    const poll1 = await orchestrator.runPollCycle();
    expect(poll1.triggersFound).toBe(1);
    expect(poll1.sessionsDispatched).toBe(1);
    expect(env.started).toHaveLength(1);
    expect(env.started[0]!.message).toContain("merge_conflict");
    expect(env.started[0]!.message).toContain("origin/main");

    const poll2 = await orchestrator.runPollCycle();
    expect(poll2.triggersFound).toBe(0);
    expect(env.sent).toHaveLength(0);

    const threadId = state.getActiveSession(`${REPO}#512`)!.threadId;
    env.threadStatus.set(threadId, "completed");
    prSnapshot.headSha = "sha-512-b";
    live.set(512, livePr(512, { headSha: "sha-512-b" }));

    const poll3 = await orchestrator.runPollCycle();
    expect(poll3.triggersFound).toBe(1);
    expect(poll3.sessionsDispatched).toBe(1);
    expect(env.sent).toHaveLength(1);
    expect(env.sent[0]!.message).toContain("resolve the merge conflicts");

    orchestrator.stop();
    state.close();
  });

  test("drops stale merge_conflict triggers at dispatch while preserving other triggers in the job", async () => {
    const state = new StateStore(":memory:");
    const env = makeEnv("alpha");
    const live = new Map<number, PrBasicInfo>([
      [601, livePr(601, { headSha: "sha-601", baseRefName: "main", mergeable: "MERGEABLE", mergeStateStatus: "CLEAN" })],
      [602, livePr(602, { headSha: "sha-602-new", baseRefName: "main", mergeable: "UNKNOWN", mergeStateStatus: "UNKNOWN" })],
    ]);
    const orchestrator = new Orchestrator(makeConfig(), state, makeGithub([], live), [env]);

    queue(orchestrator, {
      ...trigger(601),
      dedupeKey: "merge-conflict:sha-601:main",
      kind: "merge_conflict",
      headSha: "sha-601",
      baseRefName: "main",
      summary: "Merge conflicts with main on sha-601",
    });

    queue(orchestrator, {
      ...trigger(602),
      dedupeKey: "merge-conflict:sha-602-old:main",
      kind: "merge_conflict",
      headSha: "sha-602-old",
      baseRefName: "main",
      summary: "Merge conflicts with main on sha-602",
    });
    queue(orchestrator, trigger(602));

    const tick = await orchestrator.runSchedulerTick();
    expect(tick.dispatched).toBe(1);
    expect(state.listJobs()).toHaveLength(0);
    expect(env.started).toHaveLength(1);
    expect(env.started[0]!.worktreeBranch).toBe("branch-602");
    expect(env.started[0]!.message).not.toContain("merge_conflict");
    expect(env.started[0]!.message).toContain("ci_failure");

    orchestrator.stop();
    state.close();
  });

  test("retains triggers added during live lookup when dropping a stale merge_conflict trigger", async () => {
    const state = new StateStore(":memory:");
    const env = makeEnv("alpha");
    let injected = false;
    const github: GitHubClient = {
      async requestReviewers() {},
      async resolveCurrentUser() {
        return "octocat";
      },
      async fetchOpenPullRequests() {
        return [];
      },
      async fetchPullRequest(_repo, number) {
        if (!injected) {
          injected = true;
          queue(orchestrator, {
            ...trigger(number),
            dedupeKey: "merge-conflict:sha-603-new:main",
            kind: "merge_conflict",
            headSha: "sha-603-new",
            baseRefName: "main",
            summary: "Merge conflicts with main on sha-603-new",
          });
        }
        return livePr(number, {
          headSha: "sha-603-new",
          baseRefName: "main",
          mergeable: "CONFLICTING",
          mergeStateStatus: "DIRTY",
        });
      },
      async findOpenPrsByCommit() {
        return [];
      },
    };
    const orchestrator = new Orchestrator(makeConfig(), state, github, [env]);

    queue(orchestrator, {
      ...trigger(603),
      dedupeKey: "merge-conflict:sha-603-old:main",
      kind: "merge_conflict",
      headSha: "sha-603-old",
      baseRefName: "main",
      summary: "Merge conflicts with main on sha-603-old",
    });

    await orchestrator.runSchedulerTick();
    expect(state.getJob(`${REPO}#603`)?.triggers.map((t) => t.dedupeKey)).toEqual([
      "merge-conflict:sha-603-new:main",
    ]);

    await orchestrator.runSchedulerTick();
    expect(env.started).toHaveLength(1);
    expect(env.started[0]!.message).toContain("sha-603-new");
    expect(state.listJobs()).toHaveLength(0);

    orchestrator.stop();
    state.close();
  });

  test("retains concurrently queued triggers when dispatching a mixed job with a stale merge_conflict", async () => {
    const state = new StateStore(":memory:");
    const env = makeEnv("alpha");
    let injected = false;
    const github: GitHubClient = {
      async requestReviewers() {},
      async resolveCurrentUser() {
        return "octocat";
      },
      async fetchOpenPullRequests() {
        return [];
      },
      async fetchPullRequest(_repo, number) {
        if (!injected) {
          injected = true;
          queue(orchestrator, {
            ...trigger(number),
            dedupeKey: "merge-conflict:sha-604-new:main",
            kind: "merge_conflict",
            headSha: "sha-604-new",
            baseRefName: "main",
            summary: "Merge conflicts with main on sha-604-new",
          });
        }
        return livePr(number, {
          headSha: "sha-604-new",
          baseRefName: "main",
          mergeable: "CONFLICTING",
          mergeStateStatus: "DIRTY",
        });
      },
      async findOpenPrsByCommit() {
        return [];
      },
    };
    const orchestrator = new Orchestrator(makeConfig({ prCooldownSeconds: 0 }), state, github, [env]);

    queue(orchestrator, {
      ...trigger(604),
      dedupeKey: "merge-conflict:sha-604-old:main",
      kind: "merge_conflict",
      headSha: "sha-604-old",
      baseRefName: "main",
      summary: "Merge conflicts with main on sha-604-old",
    });
    queue(orchestrator, trigger(604));

    await orchestrator.runSchedulerTick();
    expect(env.started).toHaveLength(1);
    expect(env.started[0]!.message).toContain("ci_failure");
    expect(env.started[0]!.message).not.toContain("sha-604-old");
    expect(state.getJob(`${REPO}#604`)?.triggers.map((t) => t.dedupeKey)).toEqual([
      "merge-conflict:sha-604-new:main",
    ]);

    const threadId = state.getActiveSession(`${REPO}#604`)!.threadId;
    env.threadStatus.set(threadId, "completed");
    await orchestrator.runSchedulerTick();
    expect(env.sent).toHaveLength(1);
    expect(env.sent[0]!.message).toContain("sha-604-new");
    expect(state.listJobs()).toHaveLength(0);

    orchestrator.stop();
    state.close();
  });

  test("skips GitHub PR fetches when all environments are at capacity and no job has a busy session", async () => {
    const state = new StateStore(":memory:");
    const env = makeEnv("alpha", { maxSessions: 1 });
    env.extraRunning = ["other-user-thread"];
    let fetchCalls = 0;
    const github: GitHubClient = {
      ...makeGithub([], new Map()),
      async fetchPullRequest(_repo, number) {
        fetchCalls++;
        return livePr(number);
      },
    };
    const orchestrator = new Orchestrator(makeConfig(), state, github, [env]);

    queue(orchestrator, trigger(701));
    queue(orchestrator, trigger(702));
    const tick = await orchestrator.runSchedulerTick();
    expect(tick.dispatched).toBe(0);
    expect(fetchCalls).toBe(0);
    expect(state.listJobs()).toHaveLength(2);

    orchestrator.stop();
    state.close();
  });

  test("uses fast listThreadStates/findThreadsForPr without calling listThreads, skips settled failures, and logs exhaustion once", async () => {
    const state = new StateStore(":memory:");
    const env = makeEnv("alpha", { maxSessions: 3 });
    let listThreadsCalls = 0;
    env.t3.listThreads = async () => {
      listThreadsCalls++;
      return [];
    };

    const threadStates = new Map([
      ["t-settled", { threadId: "t-settled", status: "failed", archived: false, settled: true }],
      ["t-unsettled", { threadId: "t-unsettled", status: "failed", archived: false, settled: false }],
    ]);
    env.listThreadStates = async () => threadStates;
    env.findThreadsForPr = async () => [];

    const now = new Date().toISOString();
    state.upsertSession({
      prKey: `${REPO}#801`,
      repo: REPO,
      prNumber: 801,
      prUrl: `https://github.com/${REPO}/pull/801`,
      headRefName: "b-801",
      baseRefName: "main",
      headSha: "s-801",
      mode: "full-stop",
      threadId: "t-settled",
      threadLink: null,
      projectPath: "/repos/alpha/widgets",
      worktreePath: "/t3/worktrees/t-settled",
      worktreeBranch: "b-801",
      modelProfile: "opus",
      environment: "alpha",
      status: "active",
      createdAt: now,
      updatedAt: now,
      lastDispatchedAt: now,
      cleanedUpAt: null,
    });
    state.upsertSession({
      prKey: `${REPO}#802`,
      repo: REPO,
      prNumber: 802,
      prUrl: `https://github.com/${REPO}/pull/802`,
      headRefName: "b-802",
      baseRefName: "main",
      headSha: "s-802",
      mode: "full-stop",
      threadId: "t-unsettled",
      threadLink: null,
      projectPath: "/repos/alpha/widgets",
      worktreePath: "/t3/worktrees/t-unsettled",
      worktreeBranch: "b-802",
      modelProfile: "opus",
      environment: "alpha",
      status: "active",
      createdAt: now,
      updatedAt: now,
      lastDispatchedAt: now,
      cleanedUpAt: null,
    });
    state.setMeta(`resume_attempts:${REPO}#802:t-unsettled`, "3");

    const orchestrator = new Orchestrator(makeConfig(), state, makeGithub([], new Map()), [env]);

    await orchestrator.runSchedulerTick();
    expect(listThreadsCalls).toBe(0);
    expect(state.getJob(`${REPO}#801`)).toBeNull();
    expect(state.getJob(`${REPO}#802`)).toBeNull();
    expect(state.getMeta(`resume_exhausted:${REPO}#802:t-unsettled`)).toBe("1");

    const status = orchestrator.getStatus() as { environments: Array<Record<string, unknown>> };
    expect(status.environments[0]!.threads).toBeUndefined();

    const session802 = state.getActiveSession(`${REPO}#802`)!;
    orchestrator.enqueueResume(session802, "manual requeue", 0, true);
    expect(state.getJob(`${REPO}#802`)?.kind).toBe("resume");
    expect(state.getMeta(`resume_exhausted:${REPO}#802:t-unsettled`)).toBe("0");

    orchestrator.stop();
    state.close();
  });

  test("drops queued jobs, ignores triggers, and skips auto-resume for ignored PRs", async () => {
    const env = makeEnv("alpha", { maxSessions: 2 });
    const state = new StateStore(":memory:");
    let fetchCalls = 0;
    const github: GitHubClient = {
      async requestReviewers() {},
      async resolveCurrentUser() {
        return "octocat";
      },
      async fetchOpenPullRequests() {
        return [];
      },
      async fetchPullRequest() {
        fetchCalls++;
        return null;
      },
      async findOpenPrsByCommit() {
        return [];
      },
    };

    const now = new Date().toISOString();
    state.upsertSession({
      prKey: `${REPO}#193`,
      repo: REPO,
      prNumber: 193,
      prUrl: `https://github.com/${REPO}/pull/193`,
      headRefName: "b-193",
      baseRefName: "main",
      headSha: "s-193",
      mode: "full-stop",
      threadId: "t-193",
      threadLink: null,
      projectPath: "/repos/alpha/widgets",
      worktreePath: "/t3/worktrees/t-193",
      worktreeBranch: "b-193",
      modelProfile: "opus",
      environment: "alpha",
      status: "active",
      createdAt: now,
      updatedAt: now,
      lastDispatchedAt: now,
      cleanedUpAt: null,
    });
    env.threadStatus.set("t-193", "failed");

    state.upsertJob({
      prKey: `${REPO}#193`,
      repo: REPO,
      prNumber: 193,
      kind: "triggers",
      mode: "full-stop",
      triggers: [
        {
          dedupeKey: "ci:s-193:test",
          kind: "ci_failure",
          mode: "full-stop",
          repo: REPO,
          prNumber: 193,
          prUrl: `https://github.com/${REPO}/pull/193`,
          source: "poll",
          summary: "Failing CI",
          details: "- test: failure",
          occurredAt: now,
        },
      ],
    });

    const orchestrator = new Orchestrator(
      makeConfig({ ignorePrs: [`${REPO}#193`] }),
      state,
      github,
      [env],
    );

    orchestrator.enqueueTrigger(
      {
        dedupeKey: "comment:1",
        kind: "issue_comment",
        mode: "full-stop",
        repo: REPO,
        prNumber: 193,
        prUrl: `https://github.com/${REPO}/pull/193`,
        source: "webhook",
        summary: "Comment",
        details: "Body",
        occurredAt: now,
      },
      true,
    );
    expect(orchestrator.flushPrBatch(`${REPO}#193`)).toBe(false);

    const summary = await orchestrator.runSchedulerTick();
    expect(summary.dispatched).toBe(0);
    expect(summary.queued).toBe(0);
    expect(state.getJob(`${REPO}#193`)).toBeNull();
    expect(fetchCalls).toBe(0);
    expect(env.started).toHaveLength(0);
    expect(env.sent).toHaveLength(0);

    orchestrator.stop();
    state.close();
  });
});

describe("stalled review re-requests", () => {
  test("re-requests once per reviewer and head, and again after a new push", async () => {
    const state = new StateStore(":memory:");
    const env = makeEnv("alpha");
    const sent: Array<{ repo: string; number: number; reviewers: string[] }> = [];
    const reviewedAt = new Date(Date.now() - 3 * 3_600_000).toISOString();
    const pushedAt = new Date(Date.now() - 2 * 3_600_000).toISOString();
    const snapshot: PrSnapshot = {
      repo: REPO,
      number: 50,
      title: "PR 50",
      url: `https://github.com/${REPO}/pull/50`,
      state: "OPEN",
      isDraft: false,
      merged: false,
      headRefName: "branch-50",
      headSha: "sha-50-b",
      headCommitCommittedAt: pushedAt,
      baseRefName: "main",
      author: "octocat",
      failingChecks: [],
      unresolvedThreads: [],
      reviews: [
        {
          id: "rev-50",
          author: "reviewer",
          state: "CHANGES_REQUESTED",
          body: "fix it",
          submittedAt: reviewedAt,
          commitOid: "sha-50-a",
        },
      ],
      issueComments: [],
      mergeQueueEntry: null,
      mergeQueueTimeline: [],
    };
    state.markTriggerProcessed(`${REPO}#50`, "review:rev-50", "pr_review", "poll");
    const orchestrator = new Orchestrator(
      makeConfig({ stalledReviewMinutes: 60 }),
      state,
      makeGithub([snapshot], new Map(), async (repo, number, reviewers) => {
        sent.push({ repo, number, reviewers });
      }),
      [env],
    );

    await orchestrator.runPollCycle();
    await orchestrator.runPollCycle();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toEqual({ repo: REPO, number: 50, reviewers: ["reviewer"] });
    expect(env.started).toHaveLength(0);

    snapshot.headSha = "sha-50-c";
    await orchestrator.runPollCycle();
    expect(sent).toHaveLength(2);
    orchestrator.stop();
    state.close();
  });

  test("retries on the next poll when the request fails", async () => {
    const state = new StateStore(":memory:");
    const env = makeEnv("alpha");
    let ok = false;
    let calls = 0;
    const snapshot: PrSnapshot = {
      repo: REPO,
      number: 51,
      title: "PR 51",
      url: `https://github.com/${REPO}/pull/51`,
      state: "OPEN",
      isDraft: false,
      merged: false,
      headRefName: "branch-51",
      headSha: "sha-51-b",
      headCommitCommittedAt: new Date(Date.now() - 2 * 3_600_000).toISOString(),
      baseRefName: "main",
      author: "octocat",
      failingChecks: [],
      unresolvedThreads: [],
      reviews: [
        {
          id: "rev-51",
          author: "reviewer",
          state: "CHANGES_REQUESTED",
          body: "fix it",
          submittedAt: new Date(Date.now() - 3 * 3_600_000).toISOString(),
          commitOid: "sha-51-a",
        },
      ],
      issueComments: [],
      mergeQueueEntry: null,
      mergeQueueTimeline: [],
    };
    state.markTriggerProcessed(`${REPO}#51`, "review:rev-51", "pr_review", "poll");
    const orchestrator = new Orchestrator(
      makeConfig({ stalledReviewMinutes: 60 }),
      state,
      makeGithub([snapshot], new Map(), async () => {
        calls++;
        if (!ok) throw new Error("GitHub unavailable");
      }),
      [env],
    );
    await orchestrator.runPollCycle();
    ok = true;
    await orchestrator.runPollCycle();
    await orchestrator.runPollCycle();
    expect(calls).toBe(2);
    orchestrator.stop();
    state.close();
  });
  test("does nothing when stalledReviewMinutes is 0", async () => {
    const state = new StateStore(":memory:");
    let calls = 0;
    const snapshot: PrSnapshot = {
      repo: REPO,
      number: 52,
      title: "PR 52",
      url: `https://github.com/${REPO}/pull/52`,
      state: "OPEN",
      isDraft: false,
      merged: false,
      headRefName: "branch-52",
      headSha: "sha-52-b",
      headCommitCommittedAt: new Date(Date.now() - 2 * 3_600_000).toISOString(),
      baseRefName: "main",
      author: "octocat",
      failingChecks: [],
      unresolvedThreads: [],
      reviews: [
        {
          id: "rev-52",
          author: "reviewer",
          state: "CHANGES_REQUESTED",
          body: "fix it",
          submittedAt: new Date(Date.now() - 3 * 3_600_000).toISOString(),
          commitOid: "sha-52-a",
        },
      ],
      issueComments: [],
      mergeQueueEntry: null,
      mergeQueueTimeline: [],
    };
    state.markTriggerProcessed(`${REPO}#52`, "review:rev-52", "pr_review", "poll");
    const orchestrator = new Orchestrator(
      makeConfig(),
      state,
      makeGithub([snapshot], new Map(), async () => {
        calls++;
      }),
      [makeEnv("alpha")],
    );
    await orchestrator.runPollCycle();
    expect(calls).toBe(0);
    orchestrator.stop();
    state.close();
  });
});
