import { describe, expect, test } from "bun:test";
import { ExecError } from "../src/exec.ts";
import {
  GhCliGitHubClient,
  applyResolvedMergeability,
  isTransientGitHubError,
  parseGraphqlPrNode,
} from "../src/github.ts";
import type { PrSnapshot } from "../src/types.ts";

describe("parseGraphqlPrNode", () => {
  test("reads the workflow and failure times for check runs and commit statuses", async () => {
    const completedAt = "2026-12-11T18:00:00Z";
    const createdAt = "2026-12-11T18:05:00Z";
    const contexts = {
      nodes: [
        {
          __typename: "CheckRun",
          name: "Test",
          conclusion: "FAILURE",
          completedAt,
          checkSuite: { workflowRun: { workflow: { name: "CI" } } },
        },
        { __typename: "StatusContext", context: "deploy", state: "ERROR", createdAt },
      ],
    };
    const node = {
      repository: { nameWithOwner: "acme/widgets" },
      number: 42,
      commits: { nodes: [{ commit: { statusCheckRollup: { contexts } } }] },
    };
    const client = new GhCliGitHubClient({
      exec: async (cmd) => {
        const query = cmd.find((arg) => arg.startsWith("query="))!;
        expect(query).toMatch(/on CheckRun[^}]+completedAt[^}]+workflowRun/);
        expect(query).toMatch(/on StatusContext[^}]+createdAt/);
        return { exitCode: 0, stdout: JSON.stringify({ data: { search: { nodes: [node] } } }), stderr: "" };
      },
    });
    const [pr] = await client.fetchOpenPullRequests("octocat");
    expect(pr!.failingChecks).toMatchObject([
      { name: "Test", workflowName: "CI", completedAt },
      { name: "deploy", completedAt: createdAt },
    ]);
  });

  test("parses mergeable and mergeStateStatus from GraphQL pull request nodes", () => {
    const snapshot = parseGraphqlPrNode({
      id: "PR_123",
      number: 42,
      title: "Fix conflict detection",
      url: "https://github.com/acme/widgets/pull/42",
      state: "OPEN",
      isDraft: false,
      merged: false,
      mergeable: "CONFLICTING",
      mergeStateStatus: "DIRTY",
      headRefName: "feat/conflicts",
      headRefOid: "abc1234",
      baseRefName: "main",
      author: { login: "octocat" },
      repository: { nameWithOwner: "acme/widgets" },
      commits: { nodes: [] },
      reviewThreads: { nodes: [] },
      reviews: { nodes: [] },
      comments: { nodes: [] },
      mergeQueueEntry: null,
      timelineItems: { nodes: [] },
    });

    expect(snapshot).not.toBeNull();
    expect(snapshot!.mergeable).toBe("CONFLICTING");
    expect(snapshot!.mergeStateStatus).toBe("DIRTY");
  });

  test("returns null mergeability fields when absent or unrecognized", () => {
    const snapshot = parseGraphqlPrNode({
      number: 43,
      title: "Minimal node",
      url: "https://github.com/acme/widgets/pull/43",
      state: "OPEN",
      isDraft: false,
      merged: false,
      mergeable: "SOMETHING_ELSE",
      headRefName: "feat/min",
      headRefOid: "def5678",
      baseRefName: "main",
      author: { login: "octocat" },
      repository: { nameWithOwner: "acme/widgets" },
    });

    expect(snapshot).not.toBeNull();
    expect(snapshot!.mergeable).toBeNull();
    expect(snapshot!.mergeStateStatus).toBeNull();
  });
});

describe("applyResolvedMergeability", () => {
  test("updates mergeability only when headRefOid and baseRefName still match the snapshot", () => {
    const makePr = (number: number, headSha: string, baseRefName = "main"): PrSnapshot => ({
      repo: "acme/widgets",
      number,
      title: `PR ${number}`,
      url: `https://github.com/acme/widgets/pull/${number}`,
      state: "OPEN",
      isDraft: false,
      merged: false,
      mergeable: "UNKNOWN",
      mergeStateStatus: "UNKNOWN",
      headRefName: `branch-${number}`,
      headSha,
      baseRefName,
      author: "octocat",
      failingChecks: [],
      unresolvedThreads: [],
      reviews: [],
      issueComments: [],
      mergeQueueEntry: null,
      mergeQueueTimeline: [],
    });

    const matching = makePr(1, "sha-1", "main");
    const headMoved = makePr(2, "sha-2-old", "main");
    const baseMoved = makePr(3, "sha-3", "main");

    applyResolvedMergeability(
      new Map([
        ["PR_1", matching],
        ["PR_2", headMoved],
        ["PR_3", baseMoved],
      ]),
      [
        { id: "PR_1", headRefOid: "sha-1", baseRefName: "main", mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" },
        { id: "PR_2", headRefOid: "sha-2-new", baseRefName: "main", mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" },
        { id: "PR_3", headRefOid: "sha-3", baseRefName: "release", mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" },
      ],
    );

    expect(matching.mergeable).toBe("CONFLICTING");
    expect(matching.mergeStateStatus).toBe("DIRTY");
    expect(headMoved.mergeable).toBe("UNKNOWN");
    expect(headMoved.mergeStateStatus).toBe("UNKNOWN");
    expect(baseMoved.mergeable).toBe("UNKNOWN");
    expect(baseMoved.mergeStateStatus).toBe("UNKNOWN");
  });
});

describe("GhCliGitHubClient retries and caching", () => {
  test("retries transient HTTP 502 and timeout errors but does not retry missing executable errors", async () => {
    expect(isTransientGitHubError(new ExecError(["gh"], 1, "", "gh: HTTP 502"))).toBe(true);
    expect(isTransientGitHubError(new ExecError(["gh"], 124, "", "Command timed out"))).toBe(true);
    expect(isTransientGitHubError(new Error('Executable not found in $PATH: "gh"'))).toBe(false);

    let attempts = 0;
    const client = new GhCliGitHubClient({
      retryDelaysMs: [0, 0],
      exec: async () => {
        attempts++;
        if (attempts < 3) {
          throw new ExecError(["gh", "api", "user"], 1, "", "gh: HTTP 502");
        }
        return { exitCode: 0, stdout: "octocat\n", stderr: "" };
      },
    });
    expect(await client.resolveCurrentUser()).toBe("octocat");
    expect(attempts).toBe(3);

    let fatalAttempts = 0;
    const brokenClient = new GhCliGitHubClient({
      retryDelaysMs: [0, 0],
      exec: async () => {
        fatalAttempts++;
        throw new Error('Executable not found in $PATH: "gh"');
      },
    });
    await expect(brokenClient.resolveCurrentUser()).rejects.toThrow("Executable not found");
    expect(fatalAttempts).toBe(1);
  });

  test("caches and deduplicates findOpenPrsByCommit lookups for the same commit", async () => {
    let calls = 0;
    const client = new GhCliGitHubClient({
      retryDelaysMs: [],
      exec: async () => {
        calls++;
        await Bun.sleep(10);
        return {
          exitCode: 0,
          stdout: JSON.stringify([
            {
              number: 42,
              state: "open",
              title: "My PR",
              html_url: "https://github.com/acme/widgets/pull/42",
              draft: false,
              user: { login: "octocat" },
              head: { ref: "feat/a", sha: "deadbeef" },
              base: { ref: "main" },
            },
          ]),
          stderr: "",
        };
      },
    });

    const [a, b] = await Promise.all([
      client.findOpenPrsByCommit("acme/widgets", "deadbeef", "octocat"),
      client.findOpenPrsByCommit("acme/widgets", "deadbeef", "octocat"),
    ]);
    const c = await client.findOpenPrsByCommit("acme/widgets", "deadbeef", "octocat");

    expect(calls).toBe(1);
    expect(a).toHaveLength(1);
    expect(b[0]!.number).toBe(42);
    expect(c[0]!.number).toBe(42);
  });
});
