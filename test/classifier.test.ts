import { describe, expect, test } from "bun:test";
import {
  classifySnapshot,
  classifyWebhookEvent,
  findStalledReviews,
  hasMergeConflict,
  isPrIgnored,
  parseMergeQueuePrNumber,
} from "../src/classifier.ts";
import { getDefaultConfig } from "../src/config.ts";
import type { GitHubClient, PrBasicInfo } from "../src/github.ts";
import type { AppConfig, PrSnapshot } from "../src/types.ts";

function makeConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    ...getDefaultConfig(),
    githubUser: "octocat",
    ...overrides,
  };
}

function makeSnapshot(overrides: Partial<PrSnapshot> = {}): PrSnapshot {
  return {
    repo: "acme/widgets",
    number: 796,
    title: "Fix merge queue flakes",
    url: "https://github.com/acme/widgets/pull/796",
    state: "OPEN",
    isDraft: false,
    merged: false,
    headRefName: "fix/mq",
    headSha: "abc1234567890",
    headCommitCommittedAt: "2026-11-30T10:00:00Z",
    baseRefName: "main",
    author: "octocat",
    failingChecks: [],
    unresolvedThreads: [],
    reviews: [],
    issueComments: [],
    mergeQueueEntry: null,
    mergeQueueTimeline: [],
    ...overrides,
  };
}

const fakeGithub = (
  pr: PrBasicInfo | null = {
    repo: "acme/widgets",
    number: 796,
    title: "Fix merge queue flakes",
    url: "https://github.com/acme/widgets/pull/796",
    state: "OPEN",
    isDraft: false,
    merged: false,
    headRefName: "fix/mq",
    headSha: "abc1234567890",
    baseRefName: "main",
    author: "octocat",
  },
): Pick<GitHubClient, "fetchPullRequest" | "findOpenPrsByCommit"> => ({
  async fetchPullRequest() {
    return pr;
  },
  async findOpenPrsByCommit() {
    return pr ? [pr] : [];
  },
});

describe("parseMergeQueuePrNumber", () => {
  test("extracts PR number from GitHub merge queue branch", () => {
    expect(parseMergeQueuePrNumber("gh-readonly-queue/main/pr-796-deadbeef123")).toBe(796);
    expect(
      parseMergeQueuePrNumber("refs/heads/gh-readonly-queue/release/v2/pr-42-0123abcd"),
    ).toBe(42);
    expect(parseMergeQueuePrNumber("feat/normal-branch")).toBeNull();
    expect(parseMergeQueuePrNumber(undefined)).toBeNull();
  });
});

describe("classifySnapshot", () => {
  test("triggers full-stop on failing CI and unresolved review comments", () => {
    const pr = makeSnapshot({
      failingChecks: [
        { name: "typecheck", conclusion: "failure", detailsUrl: "https://ci/1" },
      ],
      unresolvedThreads: [
        {
          id: "thread-1",
          path: "src/app.ts",
          line: 42,
          isOutdated: false,
          comments: [
            {
              id: "c1",
              author: "reviewer1",
              body: "Please handle null here",
              createdAt: "2026-11-30T11:00:00Z",
            },
          ],
        },
      ],
    });

    const triggers = classifySnapshot(pr, makeConfig());
    expect(triggers.length).toBe(2);
    expect(triggers.every((t) => t.mode === "full-stop")).toBe(true);
    expect(triggers.map((t) => t.kind).sort()).toEqual(["ci_failure", "review_comment"]);
  });

  test("review thread dedupe key matches the webhook review-comment key for the same comment", () => {
    const pr = makeSnapshot({
      unresolvedThreads: [
        {
          id: "PRRT_thread",
          path: "src/foo.ts",
          line: 10,
          isOutdated: false,
          comments: [
            {
              id: "9001",
              author: "copilot-pull-request-reviewer",
              body: "This leaks a timer",
              createdAt: "2026-11-30T11:00:00Z",
            },
          ],
        },
      ],
    });

    const [trigger] = classifySnapshot(pr, makeConfig());
    expect(trigger!.dedupeKey).toBe("review-comment:9001");
  });

  test("ignoreAuthors matches app logins with or without the [bot] suffix", () => {
    const pr = makeSnapshot({
      issueComments: [
        {
          id: "1",
          author: "github-actions[bot]",
          body: "Preview deployed",
          createdAt: "2026-11-30T11:00:00Z",
        },
        {
          id: "2",
          author: "linear-code",
          body: "Linked to ENG-1",
          createdAt: "2026-11-30T11:00:00Z",
        },
      ],
    });

    const triggers = classifySnapshot(
      pr,
      makeConfig({ ignoreAuthors: ["github-actions", "linear-code"] }),
    );
    expect(triggers).toEqual([]);
  });

  test("ignores unresolved thread when user replied last or thread is outdated", () => {
    const pr = makeSnapshot({
      unresolvedThreads: [
        {
          id: "t1",
          path: "a.ts",
          line: 1,
          isOutdated: false,
          comments: [
            { id: "c1", author: "reviewer1", body: "nit", createdAt: "2026-11-30T11:00:00Z" },
            { id: "c2", author: "octocat", body: "Fixed!", createdAt: "2026-11-30T11:05:00Z" },
          ],
        },
        {
          id: "t2",
          path: "b.ts",
          line: 2,
          isOutdated: true,
          comments: [
            { id: "c3", author: "reviewer1", body: "old", createdAt: "2026-11-30T10:30:00Z" },
          ],
        },
      ],
    });

    expect(classifySnapshot(pr, makeConfig())).toEqual([]);
  });

  test("triggers full-send on merge queue entry failure", () => {
    const pr = makeSnapshot({
      mergeQueueEntry: {
        state: "UNMERGEABLE",
        position: 1,
        headCommitOid: "mqsha999",
        failingChecks: [{ name: "e2e", conclusion: "failure" }],
      },
    });

    const triggers = classifySnapshot(pr, makeConfig());
    expect(triggers.length).toBe(1);
    expect(triggers[0]!.kind).toBe("merge_queue_failure");
    expect(triggers[0]!.mode).toBe("full-send");
  });

  test("triggers full-send when removed from merge queue with failure reason after head commit", () => {
    const pr = makeSnapshot({
      mergeQueueTimeline: [
        {
          id: "ev-1",
          type: "added",
          createdAt: "2026-11-30T10:10:00Z",
        },
        {
          id: "ev-2",
          type: "removed",
          reason: "BUILD_FAILURE",
          createdAt: "2026-11-30T10:20:00Z",
          beforeCommitOid: "abc1234567890",
        },
      ],
    });

    const triggers = classifySnapshot(pr, makeConfig());
    expect(triggers.length).toBe(1);
    expect(triggers[0]!.kind).toBe("merge_queue_failure");
    expect(triggers[0]!.mode).toBe("full-send");
  });

  test("does not trigger when manually removed from merge queue", () => {
    const pr = makeSnapshot({
      mergeQueueTimeline: [
        {
          id: "ev-2",
          type: "removed",
          reason: "MANUAL",
          createdAt: "2026-11-30T10:20:00Z",
          beforeCommitOid: "abc1234567890",
        },
      ],
    });

    expect(classifySnapshot(pr, makeConfig())).toEqual([]);
  });

  test("skips draft PRs unless includeDrafts is true", () => {
    const pr = makeSnapshot({
      isDraft: true,
      failingChecks: [{ name: "unit", conclusion: "failure" }],
    });

    expect(classifySnapshot(pr, makeConfig({ includeDrafts: false }))).toEqual([]);
    expect(classifySnapshot(pr, makeConfig({ includeDrafts: true })).length).toBe(1);
  });

  test("triggers full-stop on merge conflicts (CONFLICTING or DIRTY)", () => {
    const conflicting = makeSnapshot({
      mergeable: "CONFLICTING",
      mergeStateStatus: "DIRTY",
    });
    const triggers = classifySnapshot(conflicting, makeConfig());
    expect(triggers).toHaveLength(1);
    expect(triggers[0]!.kind).toBe("merge_conflict");
    expect(triggers[0]!.mode).toBe("full-stop");
    expect(triggers[0]!.dedupeKey).toBe("merge-conflict:abc1234567890:main");

    const dirtyOnly = makeSnapshot({
      mergeable: "UNKNOWN",
      mergeStateStatus: "DIRTY",
    });
    expect(classifySnapshot(dirtyOnly, makeConfig()).map((t) => t.kind)).toEqual([
      "merge_conflict",
    ]);
  });

  test("does not trigger merge_conflict for UNKNOWN, BEHIND, BLOCKED, UNSTABLE, or CLEAN states", () => {
    for (const state of [
      { mergeable: "UNKNOWN", mergeStateStatus: "UNKNOWN" },
      { mergeable: "MERGEABLE", mergeStateStatus: "BEHIND" },
      { mergeable: "MERGEABLE", mergeStateStatus: "BLOCKED" },
      { mergeable: "MERGEABLE", mergeStateStatus: "UNSTABLE" },
      { mergeable: "MERGEABLE", mergeStateStatus: "CLEAN" },
    ] as const) {
      expect(classifySnapshot(makeSnapshot(state), makeConfig())).toEqual([]);
    }
    expect(hasMergeConflict({ mergeable: false, mergeStateStatus: "dirty" })).toBe(true);
    expect(hasMergeConflict({ mergeable: null, mergeStateStatus: "unknown" })).toBe(false);
    expect(hasMergeConflict({ mergeable: true, mergeStateStatus: "behind" })).toBe(false);
  });
});

describe("classifyWebhookEvent", () => {
  test("handles pull_request.closed merged -> emits PrClosedEvent", async () => {
    const res = await classifyWebhookEvent(
      "pull_request",
      {
        action: "closed",
        repository: { full_name: "acme/widgets" },
        pull_request: {
          number: 796,
          html_url: "https://github.com/acme/widgets/pull/796",
          merged: true,
          user: { login: "octocat" },
          head: { ref: "fix/mq" },
        },
      },
      makeConfig(),
      fakeGithub(),
    );

    expect(res.triggers).toEqual([]);
    expect(res.closedPrs.length).toBe(1);
    expect(res.closedPrs[0]!.merged).toBe(true);
    expect(res.closedPrs[0]!.prNumber).toBe(796);
  });

  test("a merged PR from any author reports that its base branch moved", async () => {
    const merged = (login: string, mergedFlag: boolean) =>
      classifyWebhookEvent(
        "pull_request",
        {
          action: "closed",
          repository: { full_name: "acme/widgets" },
          pull_request: {
            number: 852,
            html_url: "https://github.com/acme/widgets/pull/852",
            merged: mergedFlag,
            user: { login },
            base: { ref: "main" },
            head: { ref: "teammate/fix" },
          },
        },
        makeConfig(),
        fakeGithub(),
      );

    const teammate = await merged("teammate", true);
    expect(teammate.baseUpdate).toEqual({ repo: "acme/widgets", baseRefName: "main" });
    expect(teammate.closedPrs).toEqual([]);
    expect(teammate.triggers).toEqual([]);

    const own = await merged("octocat", true);
    expect(own.baseUpdate).toEqual({ repo: "acme/widgets", baseRefName: "main" });
    expect(own.closedPrs).toHaveLength(1);

    expect((await merged("teammate", false)).baseUpdate).toBeUndefined();
  });

  test("handles check_run failure on merge queue branch -> full-send", async () => {
    const res = await classifyWebhookEvent(
      "check_run",
      {
        action: "completed",
        repository: { full_name: "acme/widgets" },
        check_run: {
          name: "integration-tests",
          conclusion: "failure",
          head_sha: "mqsha123",
          html_url: "https://github.com/acme/widgets/runs/1",
          check_suite: {
            head_branch: "gh-readonly-queue/main/pr-796-abc123",
            head_sha: "mqsha123",
            pull_requests: [],
          },
          pull_requests: [],
        },
      },
      makeConfig(),
      fakeGithub(),
    );

    expect(res.triggers.length).toBe(1);
    expect(res.triggers[0]!.kind).toBe("merge_queue_failure");
    expect(res.triggers[0]!.mode).toBe("full-send");
  });

  test("handles workflow_run failure on normal PR -> full-stop", async () => {
    const res = await classifyWebhookEvent(
      "workflow_run",
      {
        action: "completed",
        repository: { full_name: "acme/widgets" },
        workflow_run: {
          name: "CI",
          event: "pull_request",
          conclusion: "failure",
          head_branch: "fix/mq",
          head_sha: "abc1234567890",
          html_url: "https://github.com/acme/widgets/actions/runs/55",
          pull_requests: [{ number: 796 }],
        },
      },
      makeConfig(),
      fakeGithub(),
    );

    expect(res.triggers.length).toBe(1);
    expect(res.triggers[0]!.kind).toBe("ci_failure");
    expect(res.triggers[0]!.mode).toBe("full-stop");
  });

  const failedCheckRun = (name: string, headSha = "abc1234567890") =>
    classifyWebhookEvent(
      "check_run",
      {
        action: "completed",
        repository: { full_name: "acme/widgets" },
        check_run: {
          name,
          conclusion: "failure",
          head_sha: headSha,
          html_url: "https://github.com/acme/widgets/runs/1",
          check_suite: { head_branch: "fix/mq", head_sha: headSha, pull_requests: [{ number: 796 }] },
          pull_requests: [{ number: 796 }],
        },
      },
      makeConfig(),
      fakeGithub(),
    );

  test("webhook and poll report the same failing check on a commit under one key", async () => {
    const status = await classifyWebhookEvent(
      "status",
      { repository: { full_name: "acme/widgets" }, state: "failure", sha: "abc1234567890", context: "ci/external", branches: [] },
      makeConfig(),
      { ...fakeGithub(), async findOpenPrsByCommit() { return [(await fakeGithub().fetchPullRequest("acme/widgets", 796))!]; } },
    );
    const polled = classifySnapshot(
      makeSnapshot({
        failingChecks: [
          { name: "Check", conclusion: "failure" },
          { name: "ci/external", conclusion: "failure" },
        ],
      }),
      makeConfig(),
    )
      .filter((t) => t.kind === "ci_failure")
      .map((t) => t.dedupeKey)
      .sort();

    const webhookKeys = [...(await failedCheckRun("Check")).triggers, ...status.triggers].map((t) => t.dedupeKey).sort();
    expect(webhookKeys).toEqual(["ci:abc1234567890:Check", "ci:abc1234567890:ci/external"]);
    expect(polled).toEqual(webhookKeys);
  });

  test("webhook and poll CI failures carry when the check failed, so a rerun's failure is told apart", async () => {
    const webhook = await classifyWebhookEvent(
      "check_run",
      {
        action: "completed",
        repository: { full_name: "acme/widgets" },
        check_run: {
          name: "Check",
          conclusion: "failure",
          head_sha: "abc1234567890",
          completed_at: "2026-12-11T17:55:30Z",
          check_suite: { head_branch: "fix/mq", head_sha: "abc1234567890", pull_requests: [{ number: 796 }] },
          pull_requests: [{ number: 796 }],
        },
      },
      makeConfig(),
      fakeGithub(),
    );
    const polled = classifySnapshot(
      makeSnapshot({ failingChecks: [{ name: "Check", conclusion: "failure", completedAt: "2026-12-11T17:55:30Z" }] }),
      makeConfig(),
    ).filter((t) => t.kind === "ci_failure");
    expect(webhook.triggers.map((t) => t.failedAt)).toEqual(["2026-12-11T17:55:30Z"]);
    expect(polled.map((t) => t.failedAt)).toEqual(["2026-12-11T17:55:30Z"]);
  });

  test("a different check failing later on the same commit gets its own key", async () => {
    const [first] = (await failedCheckRun("Check")).triggers;
    const [late] = (await failedCheckRun("Integration")).triggers;
    expect(first!.dedupeKey).not.toBe(late!.dedupeKey);
  });

  test("poll keeps same-named failing checks from different workflows apart", () => {
    const keys = classifySnapshot(
      makeSnapshot({
        failingChecks: [
          { name: "Test", conclusion: "failure", workflowName: "CI" },
          { name: "Test", conclusion: "failure", workflowName: "Nightly" },
          { name: "Lint", conclusion: "failure", workflowName: "CI" },
        ],
      }),
      makeConfig(),
    )
      .filter((t) => t.kind === "ci_failure")
      .map((t) => t.dedupeKey);
    expect(keys).toEqual(["ci:abc1234567890:CI/Test", "ci:abc1234567890:Nightly/Test", "ci:abc1234567890:Lint"]);
  });

  test("a CI failure for a commit that is no longer the PR head is ignored", async () => {
    expect((await failedCheckRun("Check", "0ldc0mm1t")).triggers).toEqual([]);
  });

  test("a merge_group workflow failure on the merge group commit still reaches the PR", async () => {
    const res = await classifyWebhookEvent(
      "workflow_run",
      {
        action: "completed",
        repository: { full_name: "acme/widgets" },
        workflow_run: {
          name: "CI",
          event: "merge_group",
          conclusion: "failure",
          head_branch: "unparseable-queue-ref",
          head_sha: "mergegroupsha",
          html_url: "https://github.com/acme/widgets/actions/runs/56",
          pull_requests: [{ number: 796 }],
        },
      },
      makeConfig(),
      fakeGithub(),
    );
    expect(res.triggers.map((t) => t.kind)).toEqual(["merge_queue_failure"]);
  });

  test("handles pull_request_review_comment from another user -> full-stop", async () => {
    const res = await classifyWebhookEvent(
      "pull_request_review_comment",
      {
        action: "created",
        repository: { full_name: "acme/widgets" },
        pull_request: {
          number: 796,
          state: "open",
          draft: false,
          title: "Fix",
          html_url: "https://github.com/acme/widgets/pull/796",
          user: { login: "octocat" },
          head: { ref: "fix/mq", sha: "abc123" },
          base: { ref: "main" },
        },
        comment: {
          id: 9001,
          path: "src/foo.ts",
          line: 10,
          body: "This leaks a timer",
          user: { login: "copilot-pull-request-reviewer[bot]" },
          html_url: "https://github.com/acme/widgets/pull/796#discussion_r9001",
        },
      },
      makeConfig(),
      fakeGithub(),
    );

    expect(res.triggers.length).toBe(1);
    expect(res.triggers[0]!.kind).toBe("review_comment");
    expect(res.triggers[0]!.mode).toBe("full-stop");
    expect(res.triggers[0]!.dedupeKey).toBe("review-comment:9001");
  });

  test("ignores comments authored by the PR owner themselves", async () => {
    const res = await classifyWebhookEvent(
      "pull_request_review_comment",
      {
        action: "created",
        repository: { full_name: "acme/widgets" },
        pull_request: {
          number: 796,
          state: "open",
          draft: false,
          html_url: "https://github.com/acme/widgets/pull/796",
          user: { login: "octocat" },
          head: { ref: "fix/mq", sha: "abc123" },
          base: { ref: "main" },
        },
        comment: {
          id: 9002,
          body: "Done!",
          user: { login: "octocat" },
        },
      },
      makeConfig(),
      fakeGithub(),
    );

    expect(res.triggers).toEqual([]);
  });

  test("handles pull_request.dequeued failure -> full-send", async () => {
    const res = await classifyWebhookEvent(
      "pull_request",
      {
        action: "dequeued",
        reason: "BUILD_FAILURE",
        repository: { full_name: "acme/widgets" },
        pull_request: {
          number: 796,
          draft: false,
          title: "Fix",
          html_url: "https://github.com/acme/widgets/pull/796",
          user: { login: "octocat" },
          head: { ref: "fix/mq", sha: "abc123" },
          base: { ref: "main" },
          updated_at: "2026-11-30T12:00:00Z",
        },
      },
      makeConfig(),
      fakeGithub(),
    );

    expect(res.triggers.length).toBe(1);
    expect(res.triggers[0]!.kind).toBe("merge_queue_failure");
    expect(res.triggers[0]!.mode).toBe("full-send");
  });

  test("handles pull_request merge conflict on synchronize/ready_for_review -> full-stop with matching poll dedupeKey", async () => {
    const res = await classifyWebhookEvent(
      "pull_request",
      {
        action: "synchronize",
        repository: { full_name: "acme/widgets" },
        pull_request: {
          number: 796,
          state: "open",
          draft: false,
          title: "Fix",
          html_url: "https://github.com/acme/widgets/pull/796",
          user: { login: "octocat" },
          head: { ref: "fix/mq", sha: "abc1234567890" },
          base: { ref: "main" },
          mergeable: false,
          mergeable_state: "dirty",
          updated_at: "2026-11-30T12:00:00Z",
        },
      },
      makeConfig(),
      fakeGithub(),
    );

    expect(res.triggers).toHaveLength(1);
    expect(res.triggers[0]!.kind).toBe("merge_conflict");
    expect(res.triggers[0]!.mode).toBe("full-stop");
    expect(res.triggers[0]!.dedupeKey).toBe("merge-conflict:abc1234567890:main");

    const pending = await classifyWebhookEvent(
      "pull_request",
      {
        action: "synchronize",
        repository: { full_name: "acme/widgets" },
        pull_request: {
          number: 796,
          state: "open",
          draft: false,
          html_url: "https://github.com/acme/widgets/pull/796",
          user: { login: "octocat" },
          head: { ref: "fix/mq", sha: "abc1234567890" },
          base: { ref: "main" },
          mergeable: null,
          mergeable_state: "unknown",
        },
      },
      makeConfig(),
      fakeGithub(),
    );
    expect(pending.triggers).toEqual([]);

    const draft = await classifyWebhookEvent(
      "pull_request",
      {
        action: "opened",
        repository: { full_name: "acme/widgets" },
        pull_request: {
          number: 796,
          state: "open",
          draft: true,
          html_url: "https://github.com/acme/widgets/pull/796",
          user: { login: "octocat" },
          head: { ref: "fix/mq", sha: "abc1234567890" },
          base: { ref: "main" },
          mergeable: false,
          mergeable_state: "dirty",
        },
      },
      makeConfig({ includeDrafts: false }),
      fakeGithub(),
    );
    expect(draft.triggers).toEqual([]);
  });

  test("falls back to fetchPullRequest when pull_request.synchronize omits mergeability fields", async () => {
    const res = await classifyWebhookEvent(
      "pull_request",
      {
        action: "synchronize",
        repository: { full_name: "acme/widgets" },
        pull_request: {
          number: 796,
          state: "open",
          draft: false,
          title: "Fix",
          html_url: "https://github.com/acme/widgets/pull/796",
          user: { login: "octocat" },
          head: { ref: "fix/mq", sha: "oldsha000" },
          base: { ref: "main" },
          updated_at: "2026-11-30T12:00:00Z",
        },
      },
      makeConfig(),
      fakeGithub({
        repo: "acme/widgets",
        number: 796,
        title: "Fix",
        url: "https://github.com/acme/widgets/pull/796",
        state: "OPEN",
        isDraft: false,
        merged: false,
        mergeable: "CONFLICTING",
        mergeStateStatus: "DIRTY",
        headRefName: "fix/mq",
        headSha: "newsha999",
        baseRefName: "main",
        author: "octocat",
      }),
    );

    expect(res.triggers).toHaveLength(1);
    expect(res.triggers[0]!.kind).toBe("merge_conflict");
    expect(res.triggers[0]!.mode).toBe("full-stop");
    expect(res.triggers[0]!.dedupeKey).toBe("merge-conflict:newsha999:main");
  });

  test("retries once when live lookup returns UNKNOWN before resolving to CONFLICTING", async () => {
    let calls = 0;
    const github: Pick<GitHubClient, "fetchPullRequest" | "findOpenPrsByCommit"> = {
      async fetchPullRequest() {
        calls++;
        return {
          repo: "acme/widgets",
          number: 796,
          title: "Fix",
          url: "https://github.com/acme/widgets/pull/796",
          state: "OPEN",
          isDraft: false,
          merged: false,
          mergeable: calls === 1 ? "UNKNOWN" : "CONFLICTING",
          mergeStateStatus: calls === 1 ? "UNKNOWN" : "DIRTY",
          headRefName: "fix/mq",
          headSha: "sha-retry",
          baseRefName: "main",
          author: "octocat",
        };
      },
      async findOpenPrsByCommit() {
        return [];
      },
    };

    const res = await classifyWebhookEvent(
      "pull_request",
      {
        action: "synchronize",
        repository: { full_name: "acme/widgets" },
        pull_request: {
          number: 796,
          state: "open",
          draft: false,
          title: "Fix",
          html_url: "https://github.com/acme/widgets/pull/796",
          user: { login: "octocat" },
          head: { ref: "fix/mq", sha: "sha-retry" },
          base: { ref: "main" },
        },
      },
      makeConfig(),
      github,
      { mergeabilityRetryDelayMs: 0 },
    );

    expect(calls).toBe(2);
    expect(res.triggers).toHaveLength(1);
    expect(res.triggers[0]!.kind).toBe("merge_conflict");
    expect(res.triggers[0]!.dedupeKey).toBe("merge-conflict:sha-retry:main");
  });

  test("ignorePrs skips review, CI, and merge-queue triggers while still allowing closed cleanup", async () => {
    let fetchCalls = 0;
    const github: Pick<GitHubClient, "fetchPullRequest" | "findOpenPrsByCommit"> = {
      async fetchPullRequest() {
        fetchCalls++;
        return null;
      },
      async findOpenPrsByCommit() {
        return [
          {
            repo: "k16-solutions/k16-marketing",
            number: 193,
            title: "Ignored PR",
            url: "https://github.com/k16-solutions/k16-marketing/pull/193",
            state: "OPEN",
            isDraft: false,
            merged: false,
            headRefName: "feat/x",
            headSha: "sha-193",
            baseRefName: "main",
            author: "octocat",
          },
        ];
      },
    };
    const config = makeConfig({ ignorePrs: ["k16-solutions/k16-marketing#193"] });

    const commentRes = await classifyWebhookEvent(
      "pull_request_review_comment",
      {
        action: "created",
        repository: { full_name: "k16-solutions/k16-marketing" },
        pull_request: {
          number: 193,
          state: "open",
          draft: false,
          html_url: "https://github.com/k16-solutions/k16-marketing/pull/193",
          user: { login: "octocat" },
        },
        comment: {
          id: 99,
          user: { login: "reviewer" },
          body: "Please change this",
          path: "src/a.ts",
          line: 1,
        },
      },
      config,
      github,
    );
    expect(commentRes.triggers).toEqual([]);

    const checkRes = await classifyWebhookEvent(
      "check_run",
      {
        action: "completed",
        repository: { full_name: "k16-solutions/k16-marketing" },
        check_run: {
          name: "lint",
          conclusion: "failure",
          head_sha: "sha-193",
          pull_requests: [{ number: 193 }],
        },
      },
      config,
      github,
    );
    expect(checkRes.triggers).toEqual([]);
    expect(fetchCalls).toBe(0);

    const statusRes = await classifyWebhookEvent(
      "status",
      {
        state: "failure",
        sha: "sha-193",
        context: "ci/test",
        repository: { full_name: "k16-solutions/k16-marketing" },
      },
      config,
      github,
    );
    expect(statusRes.triggers).toEqual([]);

    const closedRes = await classifyWebhookEvent(
      "pull_request",
      {
        action: "closed",
        repository: { full_name: "k16-solutions/k16-marketing" },
        pull_request: {
          number: 193,
          merged: true,
          html_url: "https://github.com/k16-solutions/k16-marketing/pull/193",
          user: { login: "octocat" },
          head: { ref: "feat/x" },
        },
      },
      config,
      github,
    );
    expect(closedRes.triggers).toEqual([]);
    expect(closedRes.closedPrs).toHaveLength(1);
    expect(closedRes.closedPrs[0]!.prNumber).toBe(193);
  });
});

describe("isPrIgnored", () => {
  test("matches owner/repo#num, repo#num, and GitHub PR URLs case-insensitively", () => {
    expect(
      isPrIgnored(
        "k16-solutions/k16-marketing",
        193,
        makeConfig({ ignorePrs: ["K16-Solutions/k16-marketing#193"] }),
      ),
    ).toBe(true);
    expect(
      isPrIgnored(
        "k16-solutions/k16-marketing",
        193,
        makeConfig({ ignorePrs: ["k16-marketing#193"] }),
      ),
    ).toBe(true);
    expect(
      isPrIgnored(
        "k16-solutions/k16-marketing",
        193,
        makeConfig({
          ignorePrs: ["https://github.com/k16-solutions/k16-marketing/pull/193/files"],
        }),
      ),
    ).toBe(true);
    expect(
      isPrIgnored(
        "other-org/k16-marketing",
        193,
        makeConfig({ ignorePrs: ["k16-solutions/k16-marketing#193"] }),
      ),
    ).toBe(false);
    expect(
      isPrIgnored(
        "k16-solutions/k16-marketing",
        194,
        makeConfig({ ignorePrs: ["k16-marketing#193"] }),
      ),
    ).toBe(false);
  });

  test("classifySnapshot skips ignored PRs while allowing sibling PRs", () => {
    const config = makeConfig({ ignorePrs: ["k16-solutions/k16-marketing#193"] });
    const ignoredPr = makeSnapshot({
      repo: "k16-solutions/k16-marketing",
      number: 193,
      failingChecks: [{ name: "test", conclusion: "failure" }],
    });
    const allowedPr = makeSnapshot({
      repo: "k16-solutions/k16-marketing",
      number: 194,
      failingChecks: [{ name: "test", conclusion: "failure" }],
    });

    expect(classifySnapshot(ignoredPr, config)).toEqual([]);
    expect(classifySnapshot(allowedPr, config)).toHaveLength(1);
  });
});

describe("findStalledReviews", () => {
  const now = Date.parse("2026-11-30T12:00:00Z");
  const changesRequested = {
    id: "r1",
    author: "reviewer",
    state: "CHANGES_REQUESTED",
    body: "please fix",
    url: "https://github.com/acme/widgets/pull/796#pullrequestreview-1",
    submittedAt: "2026-11-30T09:00:00Z",
    commitOid: "old1234567890",
  };
  const stalledPr = (overrides: Partial<PrSnapshot> = {}) =>
    makeSnapshot({ reviews: [changesRequested], ...overrides });
  const stalledConfig = (overrides: Partial<AppConfig> = {}) => makeConfig({ stalledReviewMinutes: 60, ...overrides });

  test("is off by default", () => {
    expect(findStalledReviews(stalledPr(), makeConfig(), now)).toEqual([]);
  });

  test("skips reviewers who already have a pending review request", () => {
    expect(findStalledReviews(stalledPr({ requestedReviewers: ["Reviewer"] }), stalledConfig(), now)).toEqual([]);
  });

  test("flags a reviewer who requested changes and has not reviewed the new head", () => {
    expect(findStalledReviews(stalledPr(), stalledConfig(), now)).toEqual([
      {
        reviewer: "reviewer",
        reviewUrl: changesRequested.url,
        reviewedSha: "old1234567890",
        headSha: "abc1234567890",
        headCommittedAt: "2026-11-30T10:00:00Z",
      },
    ]);
  });

  test("waits until the head has sat for stalledReviewMinutes", () => {
    expect(findStalledReviews(stalledPr(), stalledConfig({ stalledReviewMinutes: 180 }), now)).toEqual([]);
    expect(findStalledReviews(stalledPr(), stalledConfig({ stalledReviewMinutes: 0 }), now)).toEqual([]);
  });

  test("skips PRs that still have work for the autopilot", () => {
    const config = stalledConfig();
    expect(findStalledReviews(stalledPr({ failingChecks: [{ name: "ci", conclusion: "failure" }] }), config, now)).toEqual([]);
    expect(findStalledReviews(stalledPr({ mergeStateStatus: "DIRTY" }), config, now)).toEqual([]);
    expect(
      findStalledReviews(
        stalledPr({ unresolvedThreads: [{ id: "t", path: "a.ts", line: 1, isOutdated: false, comments: [] }] }),
        config,
        now,
      ),
    ).toEqual([]);
    expect(
      findStalledReviews(
        stalledPr({ mergeQueueEntry: { state: "QUEUED", position: 1, failingChecks: [] } }),
        config,
        now,
      ),
    ).toEqual([]);
  });

  test("an outdated unresolved thread does not block the notice", () => {
    const pr = stalledPr({ unresolvedThreads: [{ id: "t", path: "a.ts", line: 1, isOutdated: true, comments: [] }] });
    expect(findStalledReviews(pr, stalledConfig(), now)).toHaveLength(1);
  });

  test("clears once the reviewer reviews again or approves", () => {
    const config = stalledConfig();
    const commentedAfterHead = { ...changesRequested, id: "r2", state: "COMMENTED", submittedAt: "2026-11-30T10:30:00Z" };
    expect(findStalledReviews(stalledPr({ reviews: [changesRequested, commentedAfterHead] }), config, now)).toEqual([]);
    const approved = { ...changesRequested, id: "r3", state: "APPROVED", submittedAt: "2026-11-30T09:30:00Z" };
    expect(findStalledReviews(stalledPr({ reviews: [changesRequested, approved] }), config, now)).toEqual([]);
  });

  test("a comment-only review before the new head keeps the changes request in force", () => {
    const commentedBeforeHead = { ...changesRequested, id: "r2", state: "COMMENTED", submittedAt: "2026-11-30T09:30:00Z" };
    expect(findStalledReviews(stalledPr({ reviews: [changesRequested, commentedBeforeHead] }), stalledConfig(), now)).toHaveLength(1);
  });

  test("ignores changes requested on the current head, ignored authors, and other users' PRs", () => {
    const onHead = { ...changesRequested, commitOid: "abc1234567890" };
    expect(findStalledReviews(stalledPr({ reviews: [onHead] }), stalledConfig(), now)).toEqual([]);
    expect(findStalledReviews(stalledPr(), stalledConfig({ ignoreAuthors: ["reviewer"] }), now)).toEqual([]);
    expect(findStalledReviews(stalledPr({ author: "someone-else" }), stalledConfig(), now)).toEqual([]);
  });
});
