import { ExecError, execOrThrow, type ExecOptions, type ExecResult } from "./exec.ts";
import { log } from "./logger.ts";
import type {
  CheckFailureInfo,
  MergeQueueTimelineEvent,
  MergeStateStatus,
  MergeableState,
  PrReviewInfo,
  PrSnapshot,
  ReviewCommentInfo,
} from "./types.ts";

const FAILURE_CONCLUSIONS = new Set([
  "FAILURE",
  "TIMED_OUT",
  "ACTION_REQUIRED",
  "STARTUP_FAILURE",
]);

const FAILURE_STATES = new Set(["FAILURE", "ERROR"]);

const MERGEABLE_STATES: ReadonlySet<MergeableState> = new Set([
  "MERGEABLE",
  "CONFLICTING",
  "UNKNOWN",
]);

const MERGE_STATE_STATUSES: ReadonlySet<MergeStateStatus> = new Set([
  "BEHIND",
  "BLOCKED",
  "CLEAN",
  "DIRTY",
  "DRAFT",
  "HAS_HOOKS",
  "UNKNOWN",
  "UNSTABLE",
]);

function normalizeEnum<T extends string>(value: unknown, allowed: ReadonlySet<T>): T | null {
  if (typeof value !== "string") return null;
  const upper = value.trim().toUpperCase() as T;
  return allowed.has(upper) ? upper : null;
}

export interface PrBasicInfo {
  repo: string;
  number: number;
  title: string;
  url: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  isDraft: boolean;
  merged: boolean;
  mergeable?: MergeableState | null;
  mergeStateStatus?: MergeStateStatus | null;
  headRefName: string;
  headSha: string;
  baseRefName: string;
  author: string;
}

export interface GitHubClient {
  resolveCurrentUser(): Promise<string>;
  fetchOpenPullRequests(author: string, opts?: { maxOpenPrs?: number; includeRepos?: string[] }): Promise<PrSnapshot[]>;
  fetchPullRequest(repo: string, prNumber: number): Promise<PrBasicInfo | null>;
  findOpenPrsByCommit(repo: string, sha: string, author: string): Promise<PrBasicInfo[]>;
  requestReviewers(repo: string, prNumber: number, reviewers: string[]): Promise<void>;
}

const OPEN_PRS_GRAPHQL = `
query OpenAuthorPRs($q: String!, $cursor: String) {
  search(query: $q, type: ISSUE, first: 10, after: $cursor) {
    pageInfo {
      hasNextPage
      endCursor
    }
    nodes {
      ... on PullRequest {
        id
        number
        title
        url
        state
        isDraft
        merged
        mergeable
        mergeStateStatus
        headRefName
        headRefOid
        baseRefName
        author { login }
        repository { nameWithOwner }
        commits(last: 1) {
          nodes {
            commit {
              oid
              committedDate
              statusCheckRollup {
                state
                contexts(first: 50) {
                  nodes {
                    __typename
                    ... on CheckRun {
                      name
                      conclusion
                      detailsUrl
                      completedAt
                      checkSuite { workflowRun { workflow { name } } }
                    }
                    ... on StatusContext {
                      context
                      state
                      targetUrl
                      createdAt
                    }
                  }
                }
              }
            }
          }
        }
        reviewThreads(first: 30) {
          nodes {
            id
            isResolved
            isOutdated
            path
            line
            comments(last: 5) {
              nodes {
                id
                databaseId
                author { login }
                body
                url
                createdAt
              }
            }
          }
        }
        reviews(last: 15) {
          nodes {
            id
            databaseId
            author { login }
            state
            body
            url
            submittedAt
            commit { oid }
          }
        }
        reviewRequests(first: 20) {
          nodes {
            requestedReviewer {
              ... on User { login }
            }
          }
        }
        comments(last: 15) {
          nodes {
            id
            databaseId
            author { login }
            body
            url
            createdAt
          }
        }
        mergeQueueEntry {
          state
          position
          headCommit {
            oid
            statusCheckRollup {
              state
              contexts(first: 30) {
                nodes {
                  __typename
                  ... on CheckRun {
                    name
                    conclusion
                    detailsUrl
                  }
                  ... on StatusContext {
                    context
                    state
                    targetUrl
                  }
                }
              }
            }
          }
        }
        timelineItems(last: 10, itemTypes: [ADDED_TO_MERGE_QUEUE_EVENT, REMOVED_FROM_MERGE_QUEUE_EVENT]) {
          nodes {
            __typename
            ... on AddedToMergeQueueEvent {
              id
              createdAt
              enqueuer { login }
            }
            ... on RemovedFromMergeQueueEvent {
              id
              createdAt
              reason
              actor { login }
              beforeCommit { oid }
            }
          }
        }
      }
    }
  }
}
`;

const SINGLE_PR_GRAPHQL = `
query SinglePR($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      number
      title
      url
      state
      isDraft
      merged
      mergeable
      mergeStateStatus
      headRefName
      headRefOid
      baseRefName
      author { login }
      repository { nameWithOwner }
    }
  }
}
`;

const RESOLVE_MERGEABILITY_GRAPHQL = `
query ResolveMergeability($ids: [ID!]!) {
  nodes(ids: $ids) {
    ... on PullRequest {
      id
      headRefOid
      baseRefName
      mergeable
      mergeStateStatus
    }
  }
}
`;

export function applyResolvedMergeability(
  unknownById: Map<string, PrSnapshot>,
  nodes: ReadonlyArray<Record<string, any> | null | undefined>,
): void {
  for (const node of nodes) {
    if (!node?.id) continue;
    const snapshot = unknownById.get(String(node.id));
    if (!snapshot) continue;
    if (node.headRefOid !== snapshot.headSha || node.baseRefName !== snapshot.baseRefName) {
      continue;
    }
    const mergeable = normalizeEnum(node.mergeable, MERGEABLE_STATES);
    const mergeStateStatus = normalizeEnum(node.mergeStateStatus, MERGE_STATE_STATUSES);
    if (mergeable) snapshot.mergeable = mergeable;
    if (mergeStateStatus) snapshot.mergeStateStatus = mergeStateStatus;
  }
}

function extractFailingChecks(rollup: any): CheckFailureInfo[] {
  const nodes: any[] = rollup?.contexts?.nodes ?? [];
  const failures: CheckFailureInfo[] = [];

  for (const node of nodes) {
    if (!node) continue;
    if (node.__typename === "CheckRun") {
      const conclusion = String(node.conclusion ?? "").toUpperCase();
      if (FAILURE_CONCLUSIONS.has(conclusion)) {
        failures.push({
          name: String(node.name ?? "unknown-check"),
          conclusion: conclusion.toLowerCase(),
          detailsUrl: node.detailsUrl ?? undefined,
          workflowName: node.checkSuite?.workflowRun?.workflow?.name ?? undefined,
          completedAt: node.completedAt ?? undefined,
        });
      }
    } else if (node.__typename === "StatusContext") {
      const state = String(node.state ?? "").toUpperCase();
      if (FAILURE_STATES.has(state)) {
        failures.push({
          name: String(node.context ?? "unknown-status"),
          conclusion: state.toLowerCase(),
          detailsUrl: node.targetUrl ?? undefined,
          completedAt: node.createdAt ?? undefined,
        });
      }
    }
  }

  return failures;
}

export function parseGraphqlPrNode(node: any): PrSnapshot | null {
  if (!node || !node.repository?.nameWithOwner || typeof node.number !== "number") {
    return null;
  }

  const headCommitNode = node.commits?.nodes?.[0]?.commit;
  const failingChecks = extractFailingChecks(headCommitNode?.statusCheckRollup);

  const unresolvedThreads: PrSnapshot["unresolvedThreads"] = [];
  for (const t of node.reviewThreads?.nodes ?? []) {
    if (!t || t.isResolved) continue;
    const comments: ReviewCommentInfo[] = (t.comments?.nodes ?? [])
      .filter(Boolean)
      .map((c: any) => ({
        id: String(c.databaseId ?? c.id),
        author: String(c.author?.login ?? "unknown"),
        body: String(c.body ?? ""),
        path: t.path ?? undefined,
        line: t.line ?? null,
        url: c.url ?? undefined,
        createdAt: String(c.createdAt ?? ""),
      }));
    if (comments.length > 0) {
      unresolvedThreads.push({
        id: String(t.id),
        path: String(t.path ?? ""),
        line: typeof t.line === "number" ? t.line : null,
        isOutdated: Boolean(t.isOutdated),
        comments,
      });
    }
  }

  const reviews: PrReviewInfo[] = (node.reviews?.nodes ?? [])
    .filter(Boolean)
    .map((r: any) => ({
      id: String(r.databaseId ?? r.id),
      author: String(r.author?.login ?? "unknown"),
      state: String(r.state ?? "").toUpperCase(),
      body: String(r.body ?? ""),
      url: r.url ?? undefined,
      submittedAt: String(r.submittedAt ?? ""),
      commitOid: r.commit?.oid ?? undefined,
    }));

  const requestedReviewers: string[] = (node.reviewRequests?.nodes ?? [])
    .map((r: any) => r?.requestedReviewer?.login)
    .filter((login: unknown): login is string => typeof login === "string" && login.length > 0);

  const issueComments: ReviewCommentInfo[] = (node.comments?.nodes ?? [])
    .filter(Boolean)
    .map((c: any) => ({
      id: String(c.databaseId ?? c.id),
      author: String(c.author?.login ?? "unknown"),
      body: String(c.body ?? ""),
      url: c.url ?? undefined,
      createdAt: String(c.createdAt ?? ""),
    }));

  const mqEntry = node.mergeQueueEntry
    ? {
        state: String(node.mergeQueueEntry.state ?? ""),
        position:
          typeof node.mergeQueueEntry.position === "number"
            ? node.mergeQueueEntry.position
            : null,
        headCommitOid: node.mergeQueueEntry.headCommit?.oid ?? null,
        failingChecks: extractFailingChecks(node.mergeQueueEntry.headCommit?.statusCheckRollup),
      }
    : null;

  const mergeQueueTimeline: MergeQueueTimelineEvent[] = [];
  for (const item of node.timelineItems?.nodes ?? []) {
    if (!item) continue;
    if (item.__typename === "AddedToMergeQueueEvent") {
      mergeQueueTimeline.push({
        id: String(item.id),
        type: "added",
        createdAt: String(item.createdAt ?? ""),
        actor: item.enqueuer?.login ?? null,
      });
    } else if (item.__typename === "RemovedFromMergeQueueEvent") {
      mergeQueueTimeline.push({
        id: String(item.id),
        type: "removed",
        reason: item.reason ?? null,
        createdAt: String(item.createdAt ?? ""),
        beforeCommitOid: item.beforeCommit?.oid ?? null,
        actor: item.actor?.login ?? null,
      });
    }
  }

  return {
    repo: String(node.repository.nameWithOwner),
    number: node.number,
    title: String(node.title ?? ""),
    url: String(node.url ?? ""),
    state: (node.state as PrSnapshot["state"]) ?? "OPEN",
    isDraft: Boolean(node.isDraft),
    merged: Boolean(node.merged),
    mergeable: normalizeEnum(node.mergeable, MERGEABLE_STATES),
    mergeStateStatus: normalizeEnum(node.mergeStateStatus, MERGE_STATE_STATUSES),
    headRefName: String(node.headRefName ?? ""),
    headSha: String(node.headRefOid ?? headCommitNode?.oid ?? ""),
    headCommitCommittedAt: headCommitNode?.committedDate ?? null,
    baseRefName: String(node.baseRefName ?? ""),
    author: String(node.author?.login ?? ""),
    failingChecks,
    unresolvedThreads,
    reviews,
    requestedReviewers,
    issueComments,
    mergeQueueEntry: mqEntry,
    mergeQueueTimeline,
  };
}

const TRANSIENT_GITHUB_ERROR_RE =
  /HTTP (?:500|502|503|504)\b|502 Bad Gateway|503 Service Unavailable|504 Gateway|unexpected EOF|connection reset by peer|TLS handshake timeout|i\/o timeout|ECONNRESET|ETIMEDOUT/i;

export function isTransientGitHubError(err: unknown): boolean {
  if (err instanceof ExecError) {
    if (err.exitCode === 124) return true;
    return TRANSIENT_GITHUB_ERROR_RE.test(`${err.stderr}\n${err.message}`);
  }
  if (err instanceof Error) {
    return TRANSIENT_GITHUB_ERROR_RE.test(err.message);
  }
  return false;
}

const COMMIT_PRS_CACHE_TTL_MS = 60_000;
const COMMIT_PRS_CACHE_MAX = 500;

export class GhCliGitHubClient implements GitHubClient {
  private readonly run: (cmd: string[], opts?: ExecOptions) => Promise<ExecResult>;
  private readonly retryDelaysMs: number[];
  private readonly commitPrsCache = new Map<string, { at: number; value: PrBasicInfo[] }>();
  private readonly commitPrsInFlight = new Map<string, Promise<PrBasicInfo[]>>();

  constructor(opts: {
    exec?: (cmd: string[], opts?: ExecOptions) => Promise<ExecResult>;
    retryDelaysMs?: number[];
  } = {}) {
    this.run = opts.exec ?? execOrThrow;
    this.retryDelaysMs = opts.retryDelaysMs ?? [1_000, 3_000];
  }

  private async runGh(args: string[], opts?: ExecOptions): Promise<ExecResult> {
    let attempt = 0;
    while (true) {
      try {
        return await this.run(["gh", ...args], opts);
      } catch (err) {
        const delayMs = this.retryDelaysMs[attempt];
        if (delayMs === undefined || !isTransientGitHubError(err)) throw err;
        attempt++;
        log.warn("Transient GitHub API error; retrying", {
          attempt,
          delayMs,
          error: err instanceof Error ? err.message.slice(0, 200) : String(err),
        });
        if (delayMs > 0) await Bun.sleep(delayMs);
      }
    }
  }

  async resolveCurrentUser(): Promise<string> {
    const { stdout } = await this.runGh(["api", "user", "--jq", ".login"], {
      timeoutMs: 15_000,
    });
    const login = stdout.trim();
    if (!login) {
      throw new Error("Unable to resolve GitHub username via `gh api user`");
    }
    return login;
  }

  async fetchOpenPullRequests(
    author: string,
    opts: { maxOpenPrs?: number; includeRepos?: string[] } = {},
  ): Promise<PrSnapshot[]> {
    const results: PrSnapshot[] = [];
    const unknownMergeabilityById = new Map<string, PrSnapshot>();
    let cursor: string | null = null;
    const maxOpenPrs = opts.maxOpenPrs ?? 50;
    const repoQualifiers =
      opts.includeRepos && opts.includeRepos.length > 0 && opts.includeRepos.length <= 10
        ? ` ${opts.includeRepos.map((r) => `repo:${r}`).join(" ")}`
        : "";
    const query = `is:pr is:open author:${author}${repoQualifiers} sort:updated-desc`;
    const maxPages = maxOpenPrs > 0 ? Math.ceil(maxOpenPrs / 10) : 25;

    outer: for (let page = 0; page < maxPages; page++) {
      const args = [
        "api",
        "graphql",
        "-f",
        `query=${OPEN_PRS_GRAPHQL}`,
        "-f",
        `q=${query}`,
      ];
      if (cursor) {
        args.push("-f", `cursor=${cursor}`);
      }

      const { stdout } = await this.runGh(args, { timeoutMs: 45_000 });
      const parsed = JSON.parse(stdout);
      if (parsed.errors?.length) {
        log.warn("GraphQL partial errors while fetching open PRs", {
          errors: parsed.errors.map((e: any) => e.message),
        });
      }

      const search = parsed.data?.search;
      for (const node of search?.nodes ?? []) {
        const snapshot = parseGraphqlPrNode(node);
        if (snapshot) {
          results.push(snapshot);
          if (
            typeof node.id === "string" &&
            node.id &&
            snapshot.state === "OPEN" &&
            snapshot.mergeable === "UNKNOWN" &&
            snapshot.mergeStateStatus !== "DIRTY"
          ) {
            unknownMergeabilityById.set(node.id, snapshot);
          }
        }
        if (maxOpenPrs > 0 && results.length >= maxOpenPrs) {
          break outer;
        }
      }

      if (!search?.pageInfo?.hasNextPage || !search?.pageInfo?.endCursor) {
        break;
      }
      cursor = search.pageInfo.endCursor;
    }

    await this.resolveUnknownMergeability(unknownMergeabilityById);
    return results;
  }

  private async resolveUnknownMergeability(
    unknownById: Map<string, PrSnapshot>,
  ): Promise<void> {
    if (unknownById.size === 0) return;

    await Bun.sleep(2_000);

    const ids = [...unknownById.keys()];
    for (let i = 0; i < ids.length; i += 50) {
      const batch = ids.slice(i, i + 50);
      try {
        const { stdout } = await this.runGh(["api", "graphql", "--input", "-"], {
          stdin: JSON.stringify({
            query: RESOLVE_MERGEABILITY_GRAPHQL,
            variables: { ids: batch },
          }),
          timeoutMs: 20_000,
        });
        const parsed = JSON.parse(stdout);
        applyResolvedMergeability(unknownById, parsed.data?.nodes ?? []);
      } catch (err) {
        log.warn("Failed to resolve pending PR mergeability", {
          count: batch.length,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  async fetchPullRequest(repo: string, prNumber: number): Promise<PrBasicInfo | null> {
    const [owner, name] = repo.split("/");
    if (!owner || !name) return null;

    try {
      const { stdout } = await this.runGh(
        [
          "api",
          "graphql",
          "-f",
          `query=${SINGLE_PR_GRAPHQL}`,
          "-f",
          `owner=${owner}`,
          "-f",
          `name=${name}`,
          "-F",
          `number=${prNumber}`,
        ],
        { timeoutMs: 15_000 },
      );
      const parsed = JSON.parse(stdout);
      const pr = parsed.data?.repository?.pullRequest;
      if (!pr) return null;
      return {
        repo: String(pr.repository?.nameWithOwner ?? repo),
        number: pr.number,
        title: String(pr.title ?? ""),
        url: String(pr.url ?? ""),
        state: pr.state,
        isDraft: Boolean(pr.isDraft),
        merged: Boolean(pr.merged),
        mergeable: normalizeEnum(pr.mergeable, MERGEABLE_STATES),
        mergeStateStatus: normalizeEnum(pr.mergeStateStatus, MERGE_STATE_STATUSES),
        headRefName: String(pr.headRefName ?? ""),
        headSha: String(pr.headRefOid ?? ""),
        baseRefName: String(pr.baseRefName ?? ""),
        author: String(pr.author?.login ?? ""),
      };
    } catch (err) {
      log.warn("Failed to fetch PR metadata", {
        repo,
        prNumber,
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  }

  async requestReviewers(repo: string, prNumber: number, reviewers: string[]): Promise<void> {
    if (reviewers.length === 0) return;
    const args = ["api", "-X", "POST", `repos/${repo}/pulls/${prNumber}/requested_reviewers`];
    for (const reviewer of reviewers) args.push("-f", `reviewers[]=${reviewer}`);
    await this.runGh(args, { timeoutMs: 15_000 });
  }

  async findOpenPrsByCommit(repo: string, sha: string, author: string): Promise<PrBasicInfo[]> {
    const cacheKey = `${repo.toLowerCase()}@${sha}:${author.toLowerCase()}`;
    const cached = this.commitPrsCache.get(cacheKey);
    if (cached && Date.now() - cached.at < COMMIT_PRS_CACHE_TTL_MS) {
      return cached.value;
    }
    const existing = this.commitPrsInFlight.get(cacheKey);
    if (existing) return existing;

    const task = (async (): Promise<PrBasicInfo[]> => {
      try {
        const { stdout } = await this.runGh(
          ["api", `repos/${repo}/commits/${sha}/pulls`],
          { timeoutMs: 15_000 },
        );
        const list = JSON.parse(stdout) as any[];
        const targetAuthor = author.toLowerCase();
        const found = list
          .filter(
            (pr) =>
              pr &&
              pr.state === "open" &&
              String(pr.user?.login ?? "").toLowerCase() === targetAuthor,
          )
          .map((pr) => ({
            repo,
            number: pr.number,
            title: String(pr.title ?? ""),
            url: String(pr.html_url ?? ""),
            state: "OPEN" as const,
            isDraft: Boolean(pr.draft),
            merged: false,
            headRefName: String(pr.head?.ref ?? ""),
            headSha: String(pr.head?.sha ?? sha),
            baseRefName: String(pr.base?.ref ?? ""),
            author: String(pr.user?.login ?? ""),
          }));
        if (this.commitPrsCache.size >= COMMIT_PRS_CACHE_MAX) {
          const oldestKey = this.commitPrsCache.keys().next().value;
          if (oldestKey !== undefined) this.commitPrsCache.delete(oldestKey);
        }
        this.commitPrsCache.set(cacheKey, { at: Date.now(), value: found });
        return found;
      } catch (err) {
        log.debug("Failed to look up PRs for commit", {
          repo,
          sha,
          error: err instanceof Error ? err.message : String(err),
        });
        return [];
      } finally {
        this.commitPrsInFlight.delete(cacheKey);
      }
    })();

    this.commitPrsInFlight.set(cacheKey, task);
    return task;
  }
}
