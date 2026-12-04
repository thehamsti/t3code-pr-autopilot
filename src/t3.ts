import { join, resolve } from "node:path";
import { shellQuote, type Runner } from "./environments.ts";
import { ExecError, type ExecOptions, type ExecResult } from "./exec.ts";
import { log } from "./logger.ts";
import { buildCleanupPrompt } from "./prompts.ts";
import type { AppConfig, ModelProfile, TrackedSession } from "./types.ts";

export interface T3ThreadInfo {
  threadId: string;
  projectId: string;
  title: string;
  link: string | null;
  status: string;
  latestRunId: string | null;
  pendingRequestCount: number;
  branch: string | null;
  worktreePath: string | null;
  archived: boolean;
  settled: boolean;
}

export interface StartThreadParams {
  projectPath: string;
  title: string;
  message: string;
  modelProfile: ModelProfile;
  worktreeBaseRef: string;
  worktreeBranch: string;
}

export interface StartThreadResult {
  threadId: string;
  threadLink: string | null;
  worktreePath: string | null;
  worktreeBranch: string | null;
}

export interface WorktreePlan {
  baseRef: string;
  branchName: string;
  usesCustomBranch: boolean;
}

export interface ProjectThreadSummary {
  threadId: string;
  status: string;
  title: string;
  createdBy: string;
  link: string | null;
  pullRequests: Array<{ repository: string; number: number; state?: string }>;
}

export interface T3Client {
  listThreads(projectPaths: string[]): Promise<ProjectThreadSummary[]>;
  planWorktree(repoPath: string, headRefName: string, prNumber: number): Promise<WorktreePlan>;
  startThread(params: StartThreadParams): Promise<StartThreadResult>;
  sendMessage(threadId: string, message: string): Promise<void>;
  showThread(threadId: string): Promise<T3ThreadInfo | null>;
  cleanupSession(session: TrackedSession, config: AppConfig): Promise<void>;
  killWorktreeProcesses(worktreePath: string): Promise<number>;
}

const TERMINAL_THREAD_STATUSES = new Set([
  "idle",
  "completed",
  "interrupted",
  "failed",
  "cancelled",
  "rolled_back",
]);

const PROTECTED_BRANCHES = new Set(["main", "master", "develop", "dev", "production", "prod"]);

function parseJsonLoose(raw: string): any {
  const trimmed = raw.trim();
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start === -1 || end === -1 || end < start) {
    throw new Error(`Expected JSON output, got: ${trimmed.slice(0, 200)}`);
  }
  return JSON.parse(trimmed.slice(start, end + 1));
}

export function parseWorktreeBranches(porcelainOutput: string): Set<string> {
  const branches = new Set<string>();
  for (const line of porcelainOutput.split(/\r?\n/)) {
    if (line.startsWith("branch refs/heads/")) {
      branches.add(line.slice("branch refs/heads/".length).trim());
    }
  }
  return branches;
}

export function isSafeWorktreeToRemove(
  worktreePath: string | null | undefined,
  projectPath: string,
  t3BaseDir: string,
  recordedWorktreePath?: string | null,
): boolean {
  if (!worktreePath) return false;
  const resolvedWt = resolve(worktreePath);
  const resolvedProject = resolve(projectPath);
  if (resolvedWt === resolvedProject) return false;

  const t3WorktreesRoot = resolve(join(t3BaseDir, "worktrees"));
  if (resolvedWt.startsWith(`${t3WorktreesRoot}/`)) {
    return true;
  }

  if (recordedWorktreePath && resolve(recordedWorktreePath) === resolvedWt) {
    return true;
  }

  return false;
}

export class CliT3Client implements T3Client {
  constructor(
    private readonly run: Runner,
    private readonly t3BaseDir: string,
    private readonly cleanupPollIntervalMs = 3000,
  ) {}

  private async runOrThrow(argv: string[], opts?: ExecOptions): Promise<ExecResult> {
    const res = await this.run(argv, opts);
    if (res.exitCode !== 0) throw new ExecError(argv, res.exitCode, res.stdout, res.stderr);
    return res;
  }

  private async pathExists(path: string): Promise<boolean> {
    return (await this.run(["test", "-e", path], { timeoutMs: 15_000 })).exitCode === 0;
  }

  async killWorktreeProcesses(worktreePath: string): Promise<number> {
    if (!isSafeWorktreeToRemove(worktreePath, "/", this.t3BaseDir)) return 0;
    const script = `
root="$1"
if [ -d /proc ]; then
  for p in /proc/[0-9]*; do
    cwd="$(readlink "$p/cwd" 2>/dev/null)" || continue
    case "$cwd" in "$root"|"$root"/*) echo "\${p#/proc/}";; esac
  done
else
  lsof -a -d cwd -Fn -Fp 2>/dev/null | awk -v root="$root" '/^p/{pid=substr($0,2)} /^n/{d=substr($0,2); if (d==root || index(d, root "/")==1) print pid}'
fi | sort -u | while read -r pid; do kill -TERM "$pid" 2>/dev/null && echo "$pid"; done
`;
    const res = await this.run(["sh", "-c", script, "sh", worktreePath], { timeoutMs: 30_000 });
    return res.stdout.split("\n").filter((l) => l.trim()).length;
  }

  async listThreads(projectPaths: string[]): Promise<ProjectThreadSummary[]> {
    if (projectPaths.length === 0) return [];
    const base = this.baseArgs().map(shellQuote).join(" ");
    const script = `for p in "$@"; do t3 thread list ${base} --project "$p" --json 2>/dev/null | tr -d '\\n'; echo; done`;
    const res = await this.run(["sh", "-c", script, "sh", ...projectPaths], { timeoutMs: 120_000 });
    const byId = new Map<string, ProjectThreadSummary>();
    for (const line of res.stdout.split("\n")) {
      if (!line.startsWith("[")) continue;
      let parsed: Array<Record<string, any>>;
      try {
        const value = JSON.parse(line);
        if (!Array.isArray(value)) continue;
        parsed = value as Array<Record<string, any>>;
      } catch (err) {
        log.warn("Skipping malformed JSON line from t3 thread list", {
          error: err instanceof Error ? err.message : String(err),
          preview: line.slice(0, 120),
        });
        continue;
      }
      for (const t of parsed) {
        byId.set(String(t.threadId), {
          threadId: String(t.threadId),
          status: String(t.status ?? ""),
          title: String(t.title ?? ""),
          createdBy: String(t.createdBy ?? ""),
          link: t.link ?? null,
          pullRequests: (t.pullRequests ?? []).map((pr: Record<string, any>) => ({
            repository: String(pr.repository ?? ""),
            number: Number(pr.number),
            state: pr.state,
          })),
        });
      }
    }
    return [...byId.values()];
  }


  private baseArgs(): string[] {
    return this.t3BaseDir ? ["--base-dir", this.t3BaseDir] : [];
  }

  async planWorktree(
    repoPath: string,
    headRefName: string,
    prNumber: number,
  ): Promise<WorktreePlan> {
    const fetchHead = await this.run(["git", "-C", repoPath, "fetch", "origin", headRefName], {
      timeoutMs: 60_000,
    });
    let baseRef = `origin/${headRefName}`;
    if (fetchHead.exitCode !== 0) {
      const pullRef = `refs/remotes/origin/pr-head/${prNumber}`;
      log.warn("PR head branch not fetchable from origin; using the pull request head ref", {
        repoPath,
        headRefName,
        stderr: fetchHead.stderr.trim().slice(0, 200),
      });
      await this.runOrThrow(
        ["git", "-C", repoPath, "fetch", "origin", `+refs/pull/${prNumber}/head:${pullRef}`],
        { timeoutMs: 60_000 },
      );
      baseRef = `origin/pr-head/${prNumber}`;
    }

    const [wtList, localRefCheck] = await Promise.all([
      this.run(["git", "-C", repoPath, "worktree", "list", "--porcelain"]),
      this.run(["git", "-C", repoPath, "show-ref", "--verify", `refs/heads/${headRefName}`]),
    ]);
    const checkedOutBranches = parseWorktreeBranches(wtList.stdout);

    const branchAlreadyExists = localRefCheck.exitCode === 0;
    const branchCheckedOut = checkedOutBranches.has(headRefName);

    if (!branchAlreadyExists && !branchCheckedOut) {
      return {
        baseRef,
        branchName: headRefName,
        usesCustomBranch: false,
      };
    }

    // Use a collision-free branch name based on origin/<headRefName>
    const shortTs = Date.now().toString(36).slice(-5);
    return {
      baseRef,
      branchName: `pr-auto/pr-${prNumber}-${shortTs}`,
      usesCustomBranch: true,
    };
  }

  async startThread(params: StartThreadParams): Promise<StartThreadResult> {
    const buildArgs = (): string[] => {
      const args = [
        "t3",
        "thread",
        "start",
        ...this.baseArgs(),
        "--title",
        params.title,
        "--provider",
        params.modelProfile.provider,
        "--model",
        params.modelProfile.model,
        "--worktree",
        params.worktreeBaseRef,
        "--branch",
        params.worktreeBranch,
        "--json",
      ];
      for (const [k, v] of Object.entries(params.modelProfile.options)) {
        args.push("--option", `${k}=${v}`);
      }
      args.push(params.projectPath, "-");
      return args;
    };

    let result = await this.run(buildArgs(), {
      stdin: params.message,
      timeoutMs: 90_000,
    });

    // If the project isn't registered in T3 Code yet, register it and retry once
    if (
      result.exitCode !== 0 &&
      /No T3 Code project matches|project.*not found|unknown project/i.test(result.stderr + result.stdout)
    ) {
      log.info("Registering local repo as T3 Code project", {
        projectPath: params.projectPath,
      });
      await this.runOrThrow(["t3", "project", "add", ...this.baseArgs(), params.projectPath], {
        timeoutMs: 20_000,
      });
      result = await this.run(buildArgs(), {
        stdin: params.message,
        timeoutMs: 90_000,
      });
    }

    if (result.exitCode !== 0) {
      throw new Error(
        `t3 thread start failed (${result.exitCode}): ${(result.stderr || result.stdout).trim()}`,
      );
    }

    const parsed = parseJsonLoose(result.stdout);
    const threadId = String(parsed.threadId ?? parsed.thread?.threadId ?? parsed.id ?? "");
    if (!threadId) {
      throw new Error(`t3 thread start returned no threadId: ${result.stdout.slice(0, 300)}`);
    }

    let info = await this.showThread(threadId);
    const worktreeDeadline = Date.now() + 30_000;
    while (!info?.worktreePath && Date.now() < worktreeDeadline) {
      await Bun.sleep(2000);
      info = await this.showThread(threadId);
    }
    return {
      threadId,
      threadLink: info?.link ?? parsed.link ?? null,
      worktreePath: info?.worktreePath ?? parsed.worktreePath ?? null,
      worktreeBranch: info?.branch ?? params.worktreeBranch,
    };
  }

  async sendMessage(threadId: string, message: string): Promise<void> {
    await this.runOrThrow(
      ["t3", "thread", "send", ...this.baseArgs(), "--json", threadId, "-"],
      {
        stdin: message,
        timeoutMs: 45_000,
      },
    );
  }

  async showThread(threadId: string): Promise<T3ThreadInfo | null> {
    const res = await this.run(
      ["t3", "thread", "show", ...this.baseArgs(), "--messages", "0", "--json", threadId],
      { timeoutMs: 20_000 },
    );
    if (res.exitCode !== 0) {
      return null;
    }
    try {
      const parsed = parseJsonLoose(res.stdout);
      const t = parsed.thread ?? parsed;
      return {
        threadId: String(t.threadId ?? threadId),
        projectId: String(t.projectId ?? ""),
        title: String(t.title ?? ""),
        link: t.link ?? null,
        status: String(t.status ?? ""),
        latestRunId: t.latestRunId ?? null,
        pendingRequestCount: Number(t.pendingRequestCount ?? 0),
        branch: t.branch ?? null,
        worktreePath: t.worktreePath ?? null,
        archived: Boolean(t.archived),
        settled: Boolean(t.settled),
      };
    } catch {
      return null;
    }
  }

  async cleanupSession(session: TrackedSession, config: AppConfig): Promise<void> {
    const info = await this.showThread(session.threadId);
    let worktreePath = info?.worktreePath ?? session.worktreePath;
    let worktreeBranch = info?.branch ?? session.worktreeBranch;

    // 1. Archive or settle the T3 thread BEFORE removing its worktree directory
    if (info && config.sessionCleanupMode !== "none") {
      const alreadyDone =
        config.sessionCleanupMode === "archive" ? info.archived : info.settled;

      if (!alreadyDone) {
        try {
          const cleanupMsg = buildCleanupPrompt({
            prUrl: session.prUrl,
            prNumber: session.prNumber,
            action: config.sessionCleanupMode,
          });
          log.info("Requesting T3 thread cleanup", {
            prKey: session.prKey,
            threadId: session.threadId,
            action: config.sessionCleanupMode,
          });
          const runBeforeCleanup = info.latestRunId;
          await this.sendMessage(session.threadId, cleanupMsg);

          const recordInfo = (updated: T3ThreadInfo | null): void => {
            if (updated?.worktreePath) worktreePath = updated.worktreePath;
            if (updated?.branch) worktreeBranch = updated.branch;
          };
          const deadline = Date.now() + config.cleanupWaitSeconds * 1000;
          let polled = false;
          while (Date.now() < deadline) {
            await Bun.sleep(Math.min(this.cleanupPollIntervalMs, Math.max(1, deadline - Date.now())));
            polled = true;
            const updated = await this.showThread(session.threadId);
            recordInfo(updated);
            if (!updated) break;
            if (
              (config.sessionCleanupMode === "archive" && updated.archived) ||
              (config.sessionCleanupMode === "settle" && updated.settled)
            ) {
              log.info("T3 thread archived/settled", {
                prKey: session.prKey,
                threadId: session.threadId,
              });
              break;
            }
            const cleanupRunFinished =
              updated.latestRunId !== runBeforeCleanup &&
              TERMINAL_THREAD_STATUSES.has(updated.status);
            if (cleanupRunFinished) break;
          }
          if (!polled) recordInfo(await this.showThread(session.threadId));
        } catch (err) {
          log.warn("Failed to send archive/settle message to T3 thread (proceeding with worktree cleanup)", {
            prKey: session.prKey,
            threadId: session.threadId,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    // 2. Remove git worktree safely
    if (
      isSafeWorktreeToRemove(
        worktreePath,
        session.projectPath,
        this.t3BaseDir,
        session.worktreePath,
      ) &&
      worktreePath
    ) {
      if (await this.pathExists(worktreePath)) {
        log.info("Removing git worktree", {
          prKey: session.prKey,
          projectPath: session.projectPath,
          worktreePath,
        });
        const rmRes = await this.run(
          ["git", "-C", session.projectPath, "worktree", "remove", "--force", worktreePath],
          { timeoutMs: 300_000 },
        );
        if (rmRes.exitCode !== 0) {
          log.warn("git worktree remove failed", {
            worktreePath,
            stderr: rmRes.stderr.trim(),
          });
        }
      }

      await this.run(["git", "-C", session.projectPath, "worktree", "prune"], {
        timeoutMs: 15_000,
      });
    }

    // 3. Delete local branch created for the worktree (best effort, never protected branches)
    if (
      config.deleteLocalWorktreeBranch &&
      worktreeBranch &&
      !PROTECTED_BRANCHES.has(worktreeBranch.toLowerCase())
    ) {
      const wtList = await this.run([
        "git",
        "-C",
        session.projectPath,
        "worktree",
        "list",
        "--porcelain",
      ]);
      const stillCheckedOut = parseWorktreeBranches(wtList.stdout).has(worktreeBranch);
      if (!stillCheckedOut) {
        const delRes = await this.run(
          ["git", "-C", session.projectPath, "branch", "-D", worktreeBranch],
          { timeoutMs: 15_000 },
        );
        if (delRes.exitCode === 0) {
          log.info("Deleted local PR branch", {
            prKey: session.prKey,
            branch: worktreeBranch,
          });
        }
      }
    }
  }
}
