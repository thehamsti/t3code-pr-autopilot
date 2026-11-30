import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverLocalRepos, parseGitHubRepoFromRemoteUrl } from "../src/repos.ts";

describe("parseGitHubRepoFromRemoteUrl", () => {
  test("parses SSH, HTTPS, and ssh:// GitHub URLs", () => {
    expect(parseGitHubRepoFromRemoteUrl("git@github.com:octocat/t3code-pr-autopilot.git")).toBe(
      "octocat/t3code-pr-autopilot",
    );
    expect(
      parseGitHubRepoFromRemoteUrl("https://github.com/acme/widgets.git"),
    ).toBe("acme/widgets");
    expect(parseGitHubRepoFromRemoteUrl("https://github.com/acme/gadgets")).toBe(
      "acme/gadgets",
    );
    expect(
      parseGitHubRepoFromRemoteUrl("ssh://git@github.com/octocat/hello-world.git"),
    ).toBe("octocat/hello-world");
    expect(parseGitHubRepoFromRemoteUrl("https://gitlab.com/foo/bar.git")).toBeNull();
  });
});

describe("discoverLocalRepos", () => {
  test("discovers primary git repos and skips worktree .git files", () => {
    const root = mkdtempSync(join(tmpdir(), "t3code-pr-autopilot-repos-"));
    try {
      const repoA = join(root, "org", "repo-a");
      mkdirSync(join(repoA, ".git"), { recursive: true });
      writeFileSync(
        join(repoA, ".git", "config"),
        `[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = git@github.com:Acme/Repo-A.git\n`,
      );

      // Worktree has .git as a file, not a directory -> should be skipped
      const wt = join(root, "org", "repo-a-wt");
      mkdirSync(wt, { recursive: true });
      writeFileSync(join(wt, ".git"), "gitdir: /somewhere/else");

      const map = discoverLocalRepos([root], 3);
      expect(map.get("acme/repo-a")).toBe(repoA);
      expect(map.size).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
