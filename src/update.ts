import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execCommand, execOrThrow } from "./exec.ts";
import { log } from "./logger.ts";

export type UpdateResult =
  | { kind: "up-to-date"; head: string }
  | { kind: "updated"; from: string; to: string }
  | { kind: "skipped"; reason: string };

async function git(repoDir: string, ...args: string[]): Promise<string> {
  return (await execOrThrow(["git", "-C", repoDir, ...args], { timeoutMs: 120_000 })).stdout.trim();
}

async function verifyRevision(repoDir: string, rev: string): Promise<string | null> {
  const dir = mkdtempSync(join(tmpdir(), "t3code-pr-autopilot-update-"));
  try {
    await git(repoDir, "worktree", "add", "--detach", dir, rev);
    for (const step of [
      ["bun", "install", "--frozen-lockfile"],
      ["bun", "run", "typecheck"],
      ["bun", "test"],
    ]) {
      const res = await execCommand(step, { cwd: dir, timeoutMs: 600_000 });
      if (res.exitCode !== 0) {
        return `${step.join(" ")} failed: ${(res.stderr || res.stdout).trim().slice(-400)}`;
      }
    }
    return null;
  } finally {
    await execCommand(["git", "-C", repoDir, "worktree", "remove", "--force", dir]);
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function selfUpdate(repoDir: string, serviceName: string | null): Promise<UpdateResult> {
  const branch = await git(repoDir, "rev-parse", "--abbrev-ref", "HEAD");
  if (branch === "HEAD") return { kind: "skipped", reason: "checkout is on a detached HEAD" };
  if (await git(repoDir, "status", "--porcelain", "--untracked-files=no")) {
    return { kind: "skipped", reason: "checkout has uncommitted changes" };
  }

  await git(repoDir, "fetch", "--quiet", "origin", branch);
  const head = await git(repoDir, "rev-parse", "HEAD");
  const remote = await git(repoDir, "rev-parse", `origin/${branch}`);
  if (head === remote) return { kind: "up-to-date", head };

  const isFastForward =
    (await execCommand(["git", "-C", repoDir, "merge-base", "--is-ancestor", head, remote])).exitCode === 0;
  if (!isFastForward) return { kind: "skipped", reason: `origin/${branch} is not a fast-forward of HEAD` };

  const failure = await verifyRevision(repoDir, remote);
  if (failure) return { kind: "skipped", reason: `new revision ${remote.slice(0, 7)} did not pass checks: ${failure}` };

  await git(repoDir, "merge", "--ff-only", "--quiet", remote);
  await execOrThrow(["bun", "install", "--frozen-lockfile"], { cwd: repoDir, timeoutMs: 600_000 });
  if (serviceName) {
    await execOrThrow(["systemctl", "--user", "restart", serviceName], { timeoutMs: 60_000 });
  }
  log.info("Updated t3code-pr-autopilot", { from: head, to: remote, restarted: serviceName });
  return { kind: "updated", from: head, to: remote };
}
