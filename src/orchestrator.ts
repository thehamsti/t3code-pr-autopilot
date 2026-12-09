import { classifySnapshot, classifyWebhookEvent, findStalledReviews, isPrIgnored } from "./classifier.ts";
import type { ExecutionEnvironment, HostHealth, TrackedThreadState } from "./environments.ts";
import type { GitHubClient } from "./github.ts";
import { log } from "./logger.ts";
import { selectModelOrder } from "./models.ts";
import {
  DISPATCHER_TITLE_PREFIX,
  buildFollowUpPrompt,
  buildInitialPrompt,
  buildResumePrompt,
  buildThreadTitle,
} from "./prompts.ts";
import type { PrJob, StateStore } from "./state.ts";
import type { ProjectThreadSummary } from "./t3.ts";
import {
  type ActionMode,
  type AppConfig,
  type PrClosedEvent,
  type PrSnapshot,
  type TrackedSession,
  type TriggerEvent,
  makePrKey,
} from "./types.ts";

export const BUSY_THREAD_STATUSES = new Set(["preparing", "queued", "starting", "running"]);
const FOREIGN_BLOCKING_STATUSES = new Set([...BUSY_THREAD_STATUSES, "waiting"]);
const RESUMABLE_FAILURE_STATUSES = new Set(["failed"]);
const MAX_AUTO_RESUMES = 3;
const FOREIGN_SESSION_RECHECK_MS = 15 * 60_000;
const NO_CLONE_RECHECK_MS = 60 * 60_000;
const SHED_GRACE_MS = 2 * 60_000;

interface PendingBatch {
  triggers: TriggerEvent[];
  timer: ReturnType<typeof setTimeout> | null;
}

export interface PollSummary {
  openPrsChecked: number;
  triggersFound: number;
  sessionsDispatched: number;
  sessionsCleanedUp: number;
}

export interface EnvironmentSnapshot {
  name: string;
  health: HostHealth;
  capacity: number;
  busy: number;
  busyThreads: Array<{ prKey: string; threadId: string; worktreePath: string | null; lastDispatchedAt: string }>;
  threads: ProjectThreadSummary[];
}

export interface SchedulerSummary {
  dispatched: number;
  queued: number;
  environments: EnvironmentSnapshot[];
}

type DispatchOutcome =
  | { kind: "dispatched"; environment: string; addsBusy: boolean }
  | { kind: "deferred"; delayMs: number; reason: string }
  | { kind: "no-capacity" }
  | { kind: "dropped"; reason: string; droppedDedupeKeys?: string[] };

export function isHostOverloaded(
  health: HostHealth,
  config: Pick<AppConfig, "overloadCpuBusy" | "minMemAvailableRatio">,
): boolean {
  return (
    health.reachable &&
    (health.cpuBusy >= config.overloadCpuBusy ||
      health.memAvailableRatio < config.minMemAvailableRatio)
  );
}

export function environmentCapacity(
  maxSessions: number,
  busy: number,
  health: HostHealth,
  config: Pick<AppConfig, "overloadCpuBusy" | "minMemAvailableRatio">,
): number {
  if (!health.reachable || isHostOverloaded(health, config)) return 0;
  if (health.cpuBusy >= config.overloadCpuBusy * 0.7) {
    return Math.min(maxSessions, busy);
  }
  return maxSessions;
}

function isDispatcherThread(thread: ProjectThreadSummary): boolean {
  return (
    thread.createdBy === "agent" &&
    Object.values(DISPATCHER_TITLE_PREFIX).some((prefix) => thread.title.startsWith(prefix))
  );
}

function linksPr(thread: ProjectThreadSummary, repo: string, prNumber: number): boolean {
  return thread.pullRequests.some(
    (pr) => pr.repository.toLowerCase() === repo.toLowerCase() && pr.number === prNumber,
  );
}

export class Orchestrator {
  private readonly pending = new Map<string, PendingBatch>();
  private readonly environmentsByName: Map<string, ExecutionEnvironment>;
  private readonly overloadedSince = new Map<string, number>();
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private schedulerTimer: ReturnType<typeof setInterval> | null = null;
  private polling = false;
  private scheduling: Promise<SchedulerSummary> | null = null;
  private scheduleAgain = false;
  private stopped = false;
  private lastSnapshots: EnvironmentSnapshot[] = [];

  constructor(
    private readonly config: AppConfig,
    private readonly state: StateStore,
    private readonly github: GitHubClient,
    private readonly environments: ExecutionEnvironment[],
  ) {
    this.environmentsByName = new Map(environments.map((e) => [e.name, e]));
  }

  /**
   * Re-request review once per reviewer and head commit when a PR waits on a reviewer who
   * requested changes. Reviewer bots that pause after a round cap resume on a new request.
   */
  private async rerequestStalledReviews(pr: PrSnapshot): Promise<number> {
    if (this.config.stalledReviewMinutes <= 0) return 0;
    const prKey = makePrKey(pr.repo, pr.number);
    if (this.state.getJob(prKey)) return 0;
    let requested = 0;
    for (const stalled of findStalledReviews(pr, this.config)) {
      const key = `stalled-review:${prKey}:${stalled.reviewer.toLowerCase()}@${stalled.headSha}`;
      if (this.state.hasRerequestedReview(key)) continue;
      if (this.config.dryRun) {
        log.info("[DRY RUN] Would re-request stalled review", { pr: prKey, reviewer: stalled.reviewer });
        continue;
      }
      try {
        await this.github.requestReviewers(pr.repo, pr.number, [stalled.reviewer]);
      } catch (err) {
        log.warn("Failed to re-request stalled review", {
          pr: prKey,
          reviewer: stalled.reviewer,
          error: err instanceof Error ? err.message.slice(0, 200) : String(err),
        });
        continue;
      }
      this.state.markReviewRerequested(key, prKey);
      log.info("Re-requested stalled review", {
        pr: prKey,
        reviewer: stalled.reviewer,
        reviewedSha: stalled.reviewedSha,
        headSha: stalled.headSha,
      });
      requested++;
    }
    return requested;
  }

  startPollingLoop(): void {
    if (this.pollTimer) return;
    log.info("Starting periodic PR reconciliation poller", {
      intervalSeconds: this.config.pollIntervalSeconds,
      githubUser: this.config.githubUser,
      environments: this.environments.map((e) => ({ name: e.name, maxSessions: e.maxSessions })),
    });

    const runPoll = () =>
      void this.runPollCycle().catch((err) => {
        log.error("Poll cycle failed", { error: err instanceof Error ? err.message : String(err) });
      });
    runPoll();
    this.pollTimer = setInterval(runPoll, Math.max(15, this.config.pollIntervalSeconds) * 1000);
    this.startScheduler();
  }

  startScheduler(): void {
    if (this.schedulerTimer) return;
    this.schedulerTimer = setInterval(
      () => this.kickScheduler(),
      Math.max(5, this.config.schedulerIntervalSeconds) * 1000,
    );
  }

  stop(): void {
    this.stopped = true;
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.schedulerTimer) clearInterval(this.schedulerTimer);
    this.pollTimer = null;
    this.schedulerTimer = null;
    for (const batch of this.pending.values()) {
      if (batch.timer) clearTimeout(batch.timer);
    }
    this.pending.clear();
  }

  getStatus(): Record<string, unknown> {
    return {
      githubUser: this.config.githubUser,
      dryRun: this.config.dryRun,
      pollIntervalSeconds: this.config.pollIntervalSeconds,
      lastPollAt: this.state.getMeta("last_poll_at"),
      pollingInProgress: this.polling,
      environments: this.lastSnapshots.map((s) => ({
        name: s.name,
        health: s.health,
        capacity: s.capacity,
        busy: s.busy,
        busyThreads: s.busyThreads,
      })),
      queue: this.state.listJobs().map((j) => ({
        prKey: j.prKey,
        kind: j.kind,
        mode: j.mode,
        triggers: j.triggers.length,
        enqueuedAt: j.enqueuedAt,
        notBefore: j.notBefore,
        deferReason: j.deferReason,
      })),
      activeSessions: this.state.listActiveSessions(),
    };
  }

  async handleWebhook(
    eventName: string,
    deliveryId: string,
    payload: Record<string, any>,
  ): Promise<void> {
    log.debug("Processing webhook event", { eventName, deliveryId });
    const { triggers, closedPrs } = await classifyWebhookEvent(
      eventName,
      payload,
      this.config,
      this.github,
    );

    for (const closed of closedPrs) {
      await this.handlePrClosed(closed);
    }

    for (const trigger of triggers) {
      this.enqueueTrigger(trigger, false);
    }
  }

  enqueueTrigger(trigger: TriggerEvent, immediate = false): void {
    if (isPrIgnored(trigger.repo, trigger.prNumber, this.config)) return;
    const prKey = makePrKey(trigger.repo, trigger.prNumber);
    if (this.state.hasProcessedTrigger(prKey, trigger.dedupeKey)) return;

    let batch = this.pending.get(prKey);
    if (!batch) {
      batch = { triggers: [], timer: null };
      this.pending.set(prKey, batch);
    }

    if (!batch.triggers.some((t) => t.dedupeKey === trigger.dedupeKey)) {
      batch.triggers.push(trigger);
      log.info("Queued trigger", {
        prKey,
        kind: trigger.kind,
        mode: trigger.mode,
        source: trigger.source,
        summary: trigger.summary,
      });
    }

    if (batch.timer) clearTimeout(batch.timer);
    batch.timer = null;
    if (immediate || this.config.debounceMs <= 0) return;

    batch.timer = setTimeout(() => {
      if (this.flushPrBatch(prKey)) this.kickScheduler();
    }, this.config.debounceMs);
  }

  flushPrBatch(prKey: string): boolean {
    const batch = this.pending.get(prKey);
    this.pending.delete(prKey);
    if (!batch) return false;
    if (batch.timer) clearTimeout(batch.timer);

    const fresh = batch.triggers.filter((t) => !this.state.hasProcessedTrigger(prKey, t.dedupeKey));
    if (fresh.length === 0) return false;

    const first = fresh[0]!;
    this.state.upsertJob({
      prKey,
      repo: first.repo,
      prNumber: first.prNumber,
      kind: "triggers",
      mode: fresh.some((t) => t.mode === "full-send") ? "full-send" : "full-stop",
      triggers: fresh,
    });
    return true;
  }

  enqueueResume(session: TrackedSession, reason: string, delayMs = 0, force = false): void {
    const attemptsKey = `resume_attempts:${session.prKey}:${session.threadId}`;
    const exhaustedKey = `resume_exhausted:${session.prKey}:${session.threadId}`;
    if (force) {
      this.state.setMeta(exhaustedKey, "0");
      this.state.setMeta(attemptsKey, "0");
    } else {
      if (this.state.getMeta(exhaustedKey) === "1") return;
      const attempts = Number.parseInt(this.state.getMeta(attemptsKey) ?? "0", 10);
      if (attempts >= MAX_AUTO_RESUMES) {
        this.state.setMeta(exhaustedKey, "1");
        log.warn("Session exhausted automatic resumes; leaving it for a human", {
          prKey: session.prKey,
          threadId: session.threadId,
          attempts,
        });
        return;
      }
      this.state.setMeta(attemptsKey, String(attempts + 1));
    }
    this.state.upsertJob({
      prKey: session.prKey,
      repo: session.repo,
      prNumber: session.prNumber,
      kind: "resume",
      mode: session.mode,
      triggers: [],
    });
    if (delayMs > 0) {
      this.state.deferJob(session.prKey, new Date(Date.now() + delayMs).toISOString(), reason);
    }
    log.info("Requeued session to resume", { prKey: session.prKey, threadId: session.threadId, reason });
  }

  kickScheduler(): void {
    if (this.stopped) return;
    void this.runSchedulerTick().catch((err) => {
      log.error("Scheduler tick failed", { error: err instanceof Error ? err.message : String(err) });
    });
  }

  async runSchedulerTick(): Promise<SchedulerSummary> {
    if (this.scheduling) {
      this.scheduleAgain = true;
      return this.scheduling;
    }
    this.scheduling = this.schedulerTick().finally(() => {
      this.scheduling = null;
      if (this.scheduleAgain && !this.stopped) {
        this.scheduleAgain = false;
        this.kickScheduler();
      }
    });
    return this.scheduling;
  }

  private async snapshotEnvironments(): Promise<{
    snapshots: EnvironmentSnapshot[];
    trackedStatesByEnv: Map<string, Map<string, TrackedThreadState> | null>;
  }> {
    const sessionsByEnv = new Map<string, TrackedSession[]>();
    for (const s of this.state.listActiveSessions()) {
      const list = sessionsByEnv.get(s.environment) ?? [];
      list.push(s);
      sessionsByEnv.set(s.environment, list);
    }

    const trackedStatesByEnv = new Map<string, Map<string, TrackedThreadState> | null>();
    const snapshots = await Promise.all(
      this.environments.map(async (env) => {
        const health = await env.probeHealth();
        const busyThreads: EnvironmentSnapshot["busyThreads"] = [];
        let threads: ProjectThreadSummary[] = [];
        let runningIds: Set<string> | null = null;
        const envSessions = sessionsByEnv.get(env.name) ?? [];

        if (health.reachable && !this.config.dryRun) {
          if (env.listThreadStates) {
            const [running, trackedStates] = await Promise.all([
              env.listRunningThreadIds(),
              env.listThreadStates(envSessions.map((s) => s.threadId)),
            ]);
            runningIds = running ? new Set(running) : null;
            trackedStatesByEnv.set(env.name, trackedStates);

            for (const session of envSessions) {
              const isRunning = runningIds?.has(session.threadId) ?? false;
              if (isRunning) {
                busyThreads.push({
                  prKey: session.prKey,
                  threadId: session.threadId,
                  worktreePath: session.worktreePath,
                  lastDispatchedAt: session.lastDispatchedAt,
                });
                continue;
              }
              const state = trackedStates?.get(session.threadId);
              if (
                state &&
                !state.archived &&
                !state.settled &&
                !isPrIgnored(session.repo, session.prNumber, this.config) &&
                RESUMABLE_FAILURE_STATUSES.has(state.status) &&
                !this.state.getJob(session.prKey)
              ) {
                this.enqueueResume(session, `thread status ${state.status}`);
              }
            }
          } else {
            const [running, listed] = await Promise.all([
              env.listRunningThreadIds(),
              env.listRepos().then((repos) => env.t3.listThreads([...new Set(repos.values())])),
            ]);
            threads = listed;
            runningIds = running ? new Set(running) : null;
            const census = new Map(threads.map((t) => [t.threadId, t.status]));
            for (const session of envSessions) {
              const isRunning = runningIds?.has(session.threadId) ?? false;
              let status: string | undefined = isRunning ? "running" : census.get(session.threadId);
              let skipResume = false;
              if (!isRunning && status === undefined) {
                const shown = await env.t3.showThread(session.threadId);
                status = shown?.status;
                if (!shown || shown.archived || shown.settled) skipResume = true;
              }
              if (isRunning) {
                busyThreads.push({
                  prKey: session.prKey,
                  threadId: session.threadId,
                  worktreePath: session.worktreePath,
                  lastDispatchedAt: session.lastDispatchedAt,
                });
              } else if (
                !skipResume &&
                !isPrIgnored(session.repo, session.prNumber, this.config) &&
                status &&
                RESUMABLE_FAILURE_STATUSES.has(status) &&
                !this.state.getJob(session.prKey)
              ) {
                this.enqueueResume(session, `thread status ${status}`);
              }
            }
          }
        }
        const busy = runningIds?.size ?? 0;
        return {
          name: env.name,
          health,
          busy,
          capacity:
            runningIds || this.config.dryRun
              ? environmentCapacity(env.maxSessions, busy, health, this.config)
              : 0,
          busyThreads,
          threads,
        };
      }),
    );

    return { snapshots, trackedStatesByEnv };
  }

  private async shedOverload(snapshots: EnvironmentSnapshot[]): Promise<void> {
    for (const snap of snapshots) {
      const overloaded =
        snap.busyThreads.length > 0 && isHostOverloaded(snap.health, this.config);
      if (!overloaded) {
        this.overloadedSince.delete(snap.name);
        continue;
      }
      const since = this.overloadedSince.get(snap.name) ?? Date.now();
      this.overloadedSince.set(snap.name, since);
      if (Date.now() - since < SHED_GRACE_MS) continue;

      const victim = [...snap.busyThreads].sort((a, b) =>
        b.lastDispatchedAt.localeCompare(a.lastDispatchedAt),
      )[0];
      const env = this.environmentsByName.get(snap.name);
      if (!victim?.worktreePath || !env) continue;

      const killed = await env.t3.killWorktreeProcesses(victim.worktreePath);
      log.warn("Environment overloaded; stopped heavy processes in the newest session's worktree", {
        environment: snap.name,
        cpuBusy: Number(snap.health.cpuBusy.toFixed(2)),
        memAvailableRatio: Number(snap.health.memAvailableRatio.toFixed(2)),
        prKey: victim.prKey,
        threadId: victim.threadId,
        processesSignalled: killed,
      });
      await env.t3.sendMessage(
        victim.threadId,
        [
          "Load shedding by t3code-pr-autopilot: this host is overloaded, so the test/build processes in your worktree were stopped.",
          "Stop work now and end your turn without restarting them. The scheduler will resume this thread with a follow-up message once a slot frees up.",
        ].join("\n"),
      );
      const session = this.state.getActiveSession(victim.prKey);
      if (session) this.enqueueResume(session, "load shedding", SHED_GRACE_MS);
      this.overloadedSince.set(snap.name, Date.now());
    }
  }

  private async schedulerTick(): Promise<SchedulerSummary> {
    const { snapshots, trackedStatesByEnv } = await this.snapshotEnvironments();
    this.lastSnapshots = snapshots;
    if (!this.config.dryRun) await this.shedOverload(snapshots);

    let dispatched = 0;
    const nowIso = new Date().toISOString();

    for (const job of this.state.listReadyJobs(nowIso)) {
      if (this.stopped) break;
      const anySlot = snapshots.some((s) => this.hasSlot(s));
      const existingSession = this.state.getActiveSession(job.prKey);
      const existingIsBusy = Boolean(
        existingSession &&
          job.kind !== "resume" &&
          snapshots.some(
            (s) =>
              s.name === existingSession.environment &&
              s.busyThreads.some((bt) => bt.prKey === job.prKey),
          ),
      );
      if (!anySlot && !existingIsBusy) continue;

      const outcome = await this.dispatchJob(job, snapshots, trackedStatesByEnv).catch(
        (err): DispatchOutcome => ({
          kind: "deferred",
          delayMs: 5 * 60_000,
          reason: err instanceof Error ? err.message.slice(0, 300) : String(err),
        }),
      );

      if (outcome.kind === "dispatched") {
        if (job.kind === "triggers") {
          this.state.removeJobTriggers(job.prKey, new Set(job.triggers.map((t) => t.dedupeKey)));
        } else {
          this.state.deleteJob(job.prKey);
        }
        dispatched++;
        if (outcome.addsBusy) {
          const snap = snapshots.find((s) => s.name === outcome.environment);
          if (snap) snap.busy++;
        }
      } else if (outcome.kind === "deferred") {
        log.info("Deferred queued PR job", { prKey: job.prKey, reason: outcome.reason });
        this.state.deferJob(
          job.prKey,
          new Date(Date.now() + outcome.delayMs).toISOString(),
          outcome.reason,
        );
      } else if (outcome.kind === "dropped") {
        log.info("Dropped queued PR job", { prKey: job.prKey, reason: outcome.reason });
        if (outcome.droppedDedupeKeys) {
          this.state.removeJobTriggers(job.prKey, new Set(outcome.droppedDedupeKeys));
        } else {
          this.state.deleteJob(job.prKey);
        }
      }
    }

    const queued = this.state.listJobs().length;
    if (dispatched > 0 || queued > 0) {
      log.info("Scheduler tick", {
        dispatched,
        queued,
        environments: snapshots.map((s) => ({
          name: s.name,
          busy: s.busy,
          capacity: s.capacity,
          cpuBusy: Number(s.health.cpuBusy.toFixed(2)),
          memAvailable: Number(s.health.memAvailableRatio.toFixed(2)),
        })),
      });
    }
    return { dispatched, queued, environments: snapshots };
  }

  private hasSlot(snap: EnvironmentSnapshot | undefined): boolean {
    return Boolean(snap && snap.busy < snap.capacity);
  }

  private async dispatchJob(
    job: PrJob,
    snapshots: EnvironmentSnapshot[],
    trackedStatesByEnv: Map<string, Map<string, TrackedThreadState> | null>,
  ): Promise<DispatchOutcome> {
    if (isPrIgnored(job.repo, job.prNumber, this.config)) {
      return { kind: "dropped", reason: "PR is ignored" };
    }
    const livePr = await this.github.fetchPullRequest(job.repo, job.prNumber);
    if (!livePr) return { kind: "deferred", delayMs: 5 * 60_000, reason: "PR metadata unavailable" };
    if (livePr.state !== "OPEN") {
      await this.handlePrClosed({
        repo: livePr.repo,
        prNumber: livePr.number,
        prUrl: livePr.url,
        merged: livePr.merged,
        headRefName: livePr.headRefName,
        source: "poll",
      });
      return { kind: "dropped", reason: `PR is ${livePr.state}` };
    }
    const { headRefName, baseRefName, headSha, title: prTitle, url: prUrl } = livePr;
    const pr = { headRefName, baseRefName, headSha, prTitle, prUrl };

    let activeJob = job;
    if (job.kind === "triggers") {
      const liveIsClean =
        livePr.mergeable === "MERGEABLE" && livePr.mergeStateStatus !== "DIRTY";
      const activeTriggers = job.triggers.filter((t) => {
        if (t.kind !== "merge_conflict") return true;
        if (liveIsClean) return false;
        if (t.headSha && livePr.headSha && t.headSha !== livePr.headSha) return false;
        if (t.baseRefName && livePr.baseRefName && t.baseRefName !== livePr.baseRefName) {
          return false;
        }
        return true;
      });
      if (activeTriggers.length === 0) {
        return {
          kind: "dropped",
          reason: "merge conflict already resolved",
          droppedDedupeKeys: job.triggers.map((t) => t.dedupeKey),
        };
      }
      if (activeTriggers.length !== job.triggers.length) {
        activeJob = { ...job, triggers: activeTriggers };
      }
    }

    const existing = this.state.getActiveSession(activeJob.prKey);
    if (existing) {
      const outcome = await this.followUpExisting(
        activeJob,
        existing,
        pr,
        snapshots,
        trackedStatesByEnv,
      );
      if (outcome) return outcome;
    }

    if (activeJob.kind === "resume") return { kind: "dropped", reason: "no live session left to resume" };

    const candidates: Array<{ env: ExecutionEnvironment; snap: EnvironmentSnapshot; projectPath: string }> = [];
    for (const snap of snapshots) {
      const env = this.environmentsByName.get(snap.name);
      if (!env || !snap.health.reachable) continue;
      const projectPath = await env.resolveRepoPath(activeJob.repo);
      if (projectPath) candidates.push({ env, snap, projectPath });
    }
    if (candidates.length === 0) {
      return { kind: "deferred", delayMs: NO_CLONE_RECHECK_MS, reason: `no clone of ${activeJob.repo} on any reachable environment` };
    }

    if (!this.config.dryRun) {
      const adopted = await this.findForeignSession(activeJob, candidates);
      if (adopted === "blocking") {
        return {
          kind: "deferred",
          delayMs: FOREIGN_SESSION_RECHECK_MS,
          reason: "another T3 thread is already working on this PR",
        };
      }
      if (adopted) {
        this.state.upsertSession(adopted);
        const outcome = await this.followUpExisting(
          activeJob,
          adopted,
          pr,
          snapshots,
          trackedStatesByEnv,
        );
        if (outcome) return outcome;
      }
    }

    const target = candidates
      .filter((c) => this.hasSlot(c.snap))
      .sort(
        (a, b) =>
          a.snap.busy / Math.max(1, a.snap.capacity) - b.snap.busy / Math.max(1, b.snap.capacity) ||
          a.snap.health.cpuBusy - b.snap.health.cpuBusy,
      )[0];
    if (!target) return { kind: "no-capacity" };

    return this.startNewSession(activeJob, target.env, target.projectPath, pr);
  }

  private async findForeignSession(
    job: PrJob,
    candidates: Array<{ env: ExecutionEnvironment; snap: EnvironmentSnapshot; projectPath: string }>,
  ): Promise<TrackedSession | "blocking" | null> {
    for (const { env, snap, projectPath } of candidates) {
      const linked = env.findThreadsForPr
        ? await env.findThreadsForPr(job.repo, job.prNumber, projectPath)
        : snap.threads.filter((t) => linksPr(t, job.repo, job.prNumber));
      if (linked.some((t) => FOREIGN_BLOCKING_STATUSES.has(t.status))) return "blocking";
      for (const t of linked) {
        if (!isDispatcherThread(t) || (t.status !== "completed" && t.status !== "idle")) continue;
        const info = await env.t3.showThread(t.threadId);
        if (!info?.worktreePath || info.archived) continue;
        const now = new Date().toISOString();
        log.info("Re-attaching to an earlier dispatcher thread for this PR", {
          prKey: job.prKey,
          environment: env.name,
          threadId: t.threadId,
        });
        return {
          prKey: job.prKey,
          repo: job.repo,
          prNumber: job.prNumber,
          prUrl: `https://github.com/${job.repo}/pull/${job.prNumber}`,
          headRefName: info.branch ?? "",
          baseRefName: "",
          headSha: "",
          mode: t.title.startsWith(DISPATCHER_TITLE_PREFIX["full-send"]) ? "full-send" : "full-stop",
          threadId: t.threadId,
          threadLink: info.link,
          projectPath,
          worktreePath: info.worktreePath,
          worktreeBranch: info.branch,
          modelProfile: "reattached",
          environment: env.name,
          status: "active",
          createdAt: now,
          updatedAt: now,
          lastDispatchedAt: new Date(0).toISOString(),
          cleanedUpAt: null,
        };
      }
    }
    return null;
  }

  private async followUpExisting(
    job: PrJob,
    existing: TrackedSession,
    pr: { headRefName: string; baseRefName: string; headSha: string; prTitle?: string; prUrl: string },
    snapshots: EnvironmentSnapshot[],
    trackedStatesByEnv: Map<string, Map<string, TrackedThreadState> | null>,
  ): Promise<DispatchOutcome | null> {
    if (!this.config.reuseSessionPerPr && job.kind === "triggers") return null;
    const env = this.environmentsByName.get(existing.environment);
    const snap = snapshots.find((s) => s.name === existing.environment);
    if (!env || !snap) {
      this.state.markSessionFailed(existing.prKey);
      return null;
    }
    if (!snap.health.reachable) {
      return { kind: "deferred", delayMs: 5 * 60_000, reason: `${env.name} unreachable` };
    }

    const trackedState = trackedStatesByEnv.get(env.name)?.get(existing.threadId);
    if (
      !this.config.dryRun &&
      trackedState &&
      !trackedState.archived &&
      !BUSY_THREAD_STATUSES.has(trackedState.status) &&
      !this.hasSlot(snap)
    ) {
      return { kind: "no-capacity" };
    }

    const thread = this.config.dryRun ? null : await env.t3.showThread(existing.threadId);
    if (!this.config.dryRun && (!thread || thread.archived)) {
      log.info("Tracked T3 session is gone or archived; it will be replaced", {
        prKey: existing.prKey,
        threadId: existing.threadId,
      });
      this.state.markSessionFailed(existing.prKey);
      return null;
    }

    const isEscalation = existing.mode === "full-stop" && job.mode === "full-send";
    const effectiveMode: ActionMode =
      existing.mode === "full-send" || job.mode === "full-send" ? "full-send" : "full-stop";
    const threadBusy = Boolean(thread && BUSY_THREAD_STATUSES.has(thread.status));
    if (threadBusy && job.kind === "resume") {
      return { kind: "deferred", delayMs: SHED_GRACE_MS, reason: "thread still running" };
    }

    if (!threadBusy) {
      if (!isEscalation && job.kind === "triggers" && this.config.prCooldownSeconds > 0) {
        const elapsedMs = Date.now() - Date.parse(existing.lastDispatchedAt);
        const cooldownMs = this.config.prCooldownSeconds * 1000;
        if (elapsedMs < cooldownMs) {
          return { kind: "deferred", delayMs: cooldownMs - elapsedMs, reason: "PR cooldown" };
        }
      }
      if (!this.hasSlot(snap)) return { kind: "no-capacity" };
    }

    const message =
      job.kind === "resume"
        ? buildResumePrompt({
            prUrl: pr.prUrl,
            prNumber: existing.prNumber,
            mode: effectiveMode,
            prompts: this.config.prompts,
          })
        : buildFollowUpPrompt({
            repo: existing.repo,
            prNumber: existing.prNumber,
            prUrl: pr.prUrl,
            prTitle: pr.prTitle,
            headRefName: pr.headRefName,
            baseRefName: pr.baseRefName,
            headSha: pr.headSha,
            worktreeBranch: existing.worktreeBranch ?? undefined,
            mode: effectiveMode,
            triggers: job.triggers,
            prompts: this.config.prompts,
            escalatedToFullSend: isEscalation,
          });

    if (this.config.dryRun) {
      log.info("[DRY RUN] Would message existing T3 session", {
        prKey: existing.prKey,
        environment: env.name,
        threadId: existing.threadId,
        kind: job.kind,
        mode: effectiveMode,
      });
      return { kind: "dispatched", environment: env.name, addsBusy: !threadBusy };
    }

    await env.t3.sendMessage(existing.threadId, message);
    const nowIso = new Date().toISOString();
    this.state.upsertSession({
      ...existing,
      prUrl: pr.prUrl,
      headRefName: pr.headRefName,
      baseRefName: pr.baseRefName,
      headSha: pr.headSha,
      mode: effectiveMode,
      updatedAt: nowIso,
      lastDispatchedAt: nowIso,
    });
    for (const t of job.triggers) {
      this.state.markTriggerProcessed(existing.prKey, t.dedupeKey, t.kind, t.source);
    }
    log.info("Sent message to existing T3 session", {
      prKey: existing.prKey,
      environment: env.name,
      threadId: existing.threadId,
      threadLink: existing.threadLink,
      kind: job.kind,
      mode: effectiveMode,
      escalatedToFullSend: isEscalation,
      threadWasBusy: threadBusy,
    });
    return { kind: "dispatched", environment: env.name, addsBusy: !threadBusy };
  }

  private async startNewSession(
    job: PrJob,
    env: ExecutionEnvironment,
    projectPath: string,
    pr: { headRefName: string; baseRefName: string; headSha: string; prTitle?: string; prUrl: string },
  ): Promise<DispatchOutcome> {
    const candidateModels = selectModelOrder(
      this.config.models,
      this.config.modelSelectionStrategy,
      this.state,
    );
    const title = buildThreadTitle({
      repo: job.repo,
      prNumber: job.prNumber,
      mode: job.mode,
      prTitle: pr.prTitle,
    });

    if (this.config.dryRun) {
      log.info("[DRY RUN] Would launch T3 Code session", {
        prKey: job.prKey,
        environment: env.name,
        projectPath,
        mode: job.mode,
        title,
        modelProfile: candidateModels[0]!.name,
        triggers: job.triggers.map((t) => t.summary),
      });
      return { kind: "dispatched", environment: env.name, addsBusy: true };
    }

    const worktreePlan = await env.t3.planWorktree(projectPath, pr.headRefName, job.prNumber);
    const prompt = buildInitialPrompt({
      repo: job.repo,
      prNumber: job.prNumber,
      prUrl: pr.prUrl,
      prTitle: pr.prTitle,
      headRefName: pr.headRefName,
      baseRefName: pr.baseRefName,
      headSha: pr.headSha,
      worktreeBranch: worktreePlan.branchName,
      mode: job.mode,
      triggers: job.triggers,
      prompts: this.config.prompts,
    });

    let lastError: unknown;
    for (const modelProfile of candidateModels) {
      try {
        log.info("Launching T3 Code session", {
          prKey: job.prKey,
          environment: env.name,
          projectPath,
          mode: job.mode,
          modelProfile: modelProfile.name,
          worktreeBaseRef: worktreePlan.baseRef,
          worktreeBranch: worktreePlan.branchName,
        });
        const started = await env.t3.startThread({
          projectPath,
          title,
          message: prompt,
          modelProfile,
          worktreeBaseRef: worktreePlan.baseRef,
          worktreeBranch: worktreePlan.branchName,
        });
        const nowIso = new Date().toISOString();
        this.state.upsertSession({
          prKey: job.prKey,
          repo: job.repo,
          prNumber: job.prNumber,
          prUrl: pr.prUrl,
          headRefName: pr.headRefName,
          baseRefName: pr.baseRefName,
          headSha: pr.headSha,
          mode: job.mode,
          threadId: started.threadId,
          threadLink: started.threadLink,
          projectPath,
          worktreePath: started.worktreePath,
          worktreeBranch: started.worktreeBranch ?? worktreePlan.branchName,
          modelProfile: modelProfile.name,
          environment: env.name,
          status: "active",
          createdAt: nowIso,
          updatedAt: nowIso,
          lastDispatchedAt: nowIso,
          cleanedUpAt: null,
        });
        for (const t of job.triggers) {
          this.state.markTriggerProcessed(job.prKey, t.dedupeKey, t.kind, t.source);
        }
        log.info("T3 Code session started", {
          prKey: job.prKey,
          environment: env.name,
          threadId: started.threadId,
          threadLink: started.threadLink,
          worktreePath: started.worktreePath,
          modelProfile: modelProfile.name,
          mode: job.mode,
        });
        return { kind: "dispatched", environment: env.name, addsBusy: true };
      } catch (err) {
        lastError = err;
        log.warn("Failed to launch T3 session with model profile; trying next fallback", {
          prKey: job.prKey,
          environment: env.name,
          modelProfile: modelProfile.name,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return {
      kind: "deferred",
      delayMs: 10 * 60_000,
      reason: `all model profiles failed: ${lastError instanceof Error ? lastError.message.slice(0, 200) : String(lastError)}`,
    };
  }

  async handlePrClosed(event: PrClosedEvent): Promise<boolean> {
    const prKey = makePrKey(event.repo, event.prNumber);
    const pending = this.pending.get(prKey);
    if (pending?.timer) clearTimeout(pending.timer);
    this.pending.delete(prKey);
    this.state.deleteJob(prKey);

    const shouldCleanup = event.merged
      ? this.config.cleanupOnMerged
      : this.config.cleanupOnClosedUnmerged;
    if (!shouldCleanup) return false;

    const session = this.state.getActiveSession(prKey);
    if (!session) return false;
    const env = this.environmentsByName.get(session.environment);

    if (this.config.dryRun || !env) {
      log.info(env ? "[DRY RUN] Would clean up merged/closed PR session" : "Session environment no longer configured; marking cleaned up", {
        prKey,
        environment: session.environment,
        threadId: session.threadId,
        worktreePath: session.worktreePath,
      });
      if (!env) this.state.markSessionCleanedUp(prKey);
      return true;
    }

    log.info("Cleaning up session & worktree for closed/merged PR", {
      prKey,
      environment: env.name,
      merged: event.merged,
      threadId: session.threadId,
      worktreePath: session.worktreePath,
    });
    await env.t3.cleanupSession(session, this.config);
    this.state.markSessionCleanedUp(prKey);
    return true;
  }

  async runPollCycle(): Promise<PollSummary> {
    if (this.polling) {
      return { openPrsChecked: 0, triggersFound: 0, sessionsDispatched: 0, sessionsCleanedUp: 0 };
    }

    this.polling = true;
    let triggersFound = 0;
    let sessionsCleanedUp = 0;

    try {
      log.info("Starting PR reconciliation poll", { githubUser: this.config.githubUser });
      const openPrs = await this.github.fetchOpenPullRequests(this.config.githubUser, {
        maxOpenPrs: this.config.maxOpenPrs,
        includeRepos: this.config.includeRepos,
      });
      const openPrKeys = new Set<string>();
      const prKeysToFlush = new Set<string>();

      for (const pr of openPrs) {
        const prKey = makePrKey(pr.repo, pr.number);
        openPrKeys.add(prKey);
        const queuedKeys = new Set(this.state.getJob(prKey)?.triggers.map((t) => t.dedupeKey));
        for (const t of classifySnapshot(pr, this.config)) {
          if (queuedKeys.has(t.dedupeKey) || this.state.hasProcessedTrigger(prKey, t.dedupeKey)) continue;
          triggersFound++;
          this.enqueueTrigger(t, true);
          prKeysToFlush.add(prKey);
        }
      }
      for (const prKey of prKeysToFlush) this.flushPrBatch(prKey);

      let stalledReviewsRerequested = 0;
      for (const pr of openPrs) {
        if (prKeysToFlush.has(makePrKey(pr.repo, pr.number))) continue;
        stalledReviewsRerequested += await this.rerequestStalledReviews(pr);
      }

      for (const session of this.state.listActiveSessions()) {
        if (openPrKeys.has(session.prKey)) continue;
        const livePr = await this.github.fetchPullRequest(session.repo, session.prNumber);
        if (!livePr) continue;
        if (livePr.merged || livePr.state === "CLOSED" || livePr.state === "MERGED") {
          const cleaned = await this.handlePrClosed({
            repo: session.repo,
            prNumber: session.prNumber,
            prUrl: session.prUrl,
            merged: livePr.merged || livePr.state === "MERGED",
            headRefName: livePr.headRefName,
            source: "poll",
          });
          if (cleaned) sessionsCleanedUp++;
        }
      }

      const tick = await this.runSchedulerTick();
      this.state.setMeta("last_poll_at", new Date().toISOString());
      this.state.pruneOldRecords(30);

      const summary: PollSummary = {
        openPrsChecked: openPrs.length,
        triggersFound,
        sessionsDispatched: tick.dispatched,
        sessionsCleanedUp,
      };
      log.info("Completed PR reconciliation poll", { ...summary, queued: tick.queued, stalledReviewsRerequested });
      return summary;
    } finally {
      this.polling = false;
    }
  }
}
