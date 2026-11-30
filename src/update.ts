import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execCommand, execOrThrow } from "./exec.ts";
import { log } from "./logger.ts";
import type { UpdateChannel } from "./types.ts";

export type UpdateResult =
  | { kind: "up-to-date"; head: string; target: string }
  | { kind: "updated"; from: string; to: string; target: string }
  | { kind: "skipped"; reason: string };

interface UpdateTarget {
  name: string;
  sha: string;
}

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

async function resolveTarget(
  repoDir: string,
  channel: UpdateChannel,
): Promise<UpdateTarget | { skipped: string }> {
  if (channel === "release") {
    await git(repoDir, "fetch", "--quiet", "--force", "--tags", "origin");
    const latest = (await git(repoDir, "tag", "--list", "v*", "--sort=-v:refname")).split("\n")[0];
    if (!latest) return { skipped: "no v* release tags on origin" };
    return { name: latest, sha: await git(repoDir, "rev-parse", `${latest}^{commit}`) };
  }

  const branch = await git(repoDir, "rev-parse", "--abbrev-ref", "HEAD");
  if (branch === "HEAD") return { skipped: "branch channel needs a checked-out branch, not a detached HEAD" };
  await git(repoDir, "fetch", "--quiet", "origin", branch);
  return { name: `origin/${branch}`, sha: await git(repoDir, "rev-parse", `origin/${branch}`) };
}

export async function selfUpdate(
  repoDir: string,
  channel: UpdateChannel,
  serviceName: string | null,
): Promise<UpdateResult> {
  if (await git(repoDir, "status", "--porcelain", "--untracked-files=no")) {
    return { kind: "skipped", reason: "checkout has uncommitted changes" };
  }

  const target = await resolveTarget(repoDir, channel);
  if ("skipped" in target) return { kind: "skipped", reason: target.skipped };

  const head = await git(repoDir, "rev-parse", "HEAD");
  if (head === target.sha) return { kind: "up-to-date", head, target: target.name };

  const isFastForward =
    (await execCommand(["git", "-C", repoDir, "merge-base", "--is-ancestor", head, target.sha])).exitCode === 0;
  if (!isFastForward) {
    return { kind: "skipped", reason: `${target.name} is not ahead of the checked-out commit` };
  }

  const failure = await verifyRevision(repoDir, target.sha);
  if (failure) {
    return { kind: "skipped", reason: `${target.name} (${target.sha.slice(0, 7)}) did not pass checks: ${failure}` };
  }

  if (channel === "release") {
    await git(repoDir, "checkout", "--quiet", "--detach", target.sha);
  } else {
    await git(repoDir, "merge", "--ff-only", "--quiet", target.sha);
  }
  await execOrThrow(["bun", "install", "--frozen-lockfile"], { cwd: repoDir, timeoutMs: 600_000 });
  if (serviceName) {
    await execOrThrow(["systemctl", "--user", "restart", serviceName], { timeoutMs: 60_000 });
  }
  log.info("Updated t3code-pr-autopilot", { from: head, to: target.sha, target: target.name, restarted: serviceName });
  return { kind: "updated", from: head, to: target.sha, target: target.name };
}
