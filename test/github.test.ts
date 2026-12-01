import { describe, expect, test } from "bun:test";
import { applyResolvedMergeability, parseGraphqlPrNode } from "../src/github.ts";
import type { PrSnapshot } from "../src/types.ts";

describe("parseGraphqlPrNode", () => {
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
