import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { log } from "./logger.ts";

/**
 * Parse a GitHub remote URL into normalized `owner/repo` (lowercase).
 * Supports:
 *   - git@github.com:owner/repo.git
 *   - ssh://git@github.com/owner/repo.git
 *   - https://github.com/owner/repo.git
 *   - https://github.com/owner/repo
 */
export function parseGitHubRepoFromRemoteUrl(url: string): string | null {
  const trimmed = url.trim();
  const patterns = [
    /^git@github\.com:([^/\s]+)\/([^/\s]+?)(?:\.git)?$/i,
    /^ssh:\/\/git@github\.com\/([^/\s]+)\/([^/\s]+?)(?:\.git)?$/i,
    /^https?:\/\/(?:[^@\s]+@)?github\.com\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i,
  ];
  for (const re of patterns) {
    const match = trimmed.match(re);
    if (match?.[1] && match?.[2]) {
      return `${match[1]}/${match[2]}`.toLowerCase();
    }
  }
  return null;
}

/**
 * Reads `[remote "origin"]` URL directly from `.git/config` without spawning git.
 */
export function readOriginUrlFromGitDir(repoDir: string): string | null {
  const dotGit = join(repoDir, ".git");
  if (!existsSync(dotGit)) return null;

  let gitConfigPath: string;
  try {
    const st = statSync(dotGit);
    if (st.isDirectory()) {
      gitConfigPath = join(dotGit, "config");
    } else {
      // Worktree `.git` file — skip worktrees as primary project roots
      return null;
    }
  } catch {
    return null;
  }

  if (!existsSync(gitConfigPath)) return null;

  try {
    const content = readFileSync(gitConfigPath, "utf8");
    const lines = content.split(/\r?\n/);
    let inOrigin = false;
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (line.startsWith("[")) {
        inOrigin = /^\[remote\s+"origin"\]$/i.test(line);
        continue;
      }
      if (inOrigin) {
        const m = line.match(/^url\s*=\s*(.+)$/);
        if (m?.[1]) {
          return m[1].trim();
        }
      }
    }
  } catch {
    return null;
  }
  return null;
}

const SKIP_DIR_NAMES = new Set([
  "node_modules",
  ".git",
  ".next",
  "dist",
  "build",
  "target",
  ".venv",
  "venv",
  "__pycache__",
  ".cache",
  ".turbo",
  "worktrees",
]);

export function discoverLocalRepos(
  scanDirs: string[],
  maxDepth = 3,
  explicitMap: Record<string, string> = {},
): Map<string, string> {
  const result = new Map<string, string>();

  function walk(dir: string, depth: number): void {
    if (depth > maxDepth) return;
    if (!existsSync(dir)) return;

    const originUrl = readOriginUrlFromGitDir(dir);
    if (originUrl) {
      const repo = parseGitHubRepoFromRemoteUrl(originUrl);
      if (repo) {
        const resolved = resolve(dir);
        const repoName = repo.split("/")[1]!;
        const current = result.get(repo);
        const isCanonical = basename(resolved).toLowerCase() === repoName;
        if (!current || (isCanonical && basename(current).toLowerCase() !== repoName)) {
          result.set(repo, resolved);
        }
      }
      return;
    }

    if (depth === maxDepth) return;

    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (SKIP_DIR_NAMES.has(entry.name)) continue;
      if (entry.name.startsWith(".") && depth > 0) continue;
      walk(join(dir, entry.name), depth + 1);
    }
  }

  for (const root of scanDirs) {
    walk(resolve(root), 0);
  }

  // Explicit config map always overrides discovered paths
  for (const [repo, dir] of Object.entries(explicitMap)) {
    result.set(repo.toLowerCase(), resolve(dir));
  }

  return result;
}

export class RepoResolver {
  private map: Map<string, string>;

  constructor(
    private readonly scanDirs: string[],
    private readonly maxDepth: number,
    private readonly explicitMap: Record<string, string>,
  ) {
    this.map = discoverLocalRepos(scanDirs, maxDepth, explicitMap);
  }

  refresh(): Map<string, string> {
    this.map = discoverLocalRepos(this.scanDirs, this.maxDepth, this.explicitMap);
    log.debug("Refreshed local repo map", { count: this.map.size });
    return this.map;
  }

  resolveRepoPath(repo: string): string | null {
    const key = repo.toLowerCase();
    const hit = this.map.get(key);
    if (hit && existsSync(hit)) return hit;
    // Try refreshing once on cache miss in case repo was cloned recently
    this.refresh();
    const second = this.map.get(key);
    return second && existsSync(second) ? second : null;
  }

  listAll(): Array<{ repo: string; path: string }> {
    return Array.from(this.map.entries())
      .map(([repo, path]) => ({ repo, path }))
      .sort((a, b) => a.repo.localeCompare(b.repo));
  }
}
