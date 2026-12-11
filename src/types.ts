export type ActionMode = "full-stop" | "full-send";

export type TriggerKind =
  | "review_comment"
  | "pr_review"
  | "issue_comment"
  | "ci_failure"
  | "merge_queue_failure"
  | "merge_conflict";

export type MergeableState = "MERGEABLE" | "CONFLICTING" | "UNKNOWN";

export type MergeStateStatus =
  | "BEHIND"
  | "BLOCKED"
  | "CLEAN"
  | "DIRTY"
  | "DRAFT"
  | "HAS_HOOKS"
  | "UNKNOWN"
  | "UNSTABLE";

export type ModelSelectionStrategy = "round-robin" | "random" | "ordered";

export type UpdateChannel = "release" | "branch";

export type SessionCleanupMode = "archive" | "settle" | "none";

export interface ModelProfile {
  name: string;
  provider: string;
  model: string;
  options: Record<string, string>;
}

export interface PromptConfig {
  /** Agent skill to name in full-stop prompts (e.g. "full-stop"); null sends plain instructions */
  fullStopSkill: string | null;
  /** Agent skill to name in full-send prompts (e.g. "full-send"); null sends plain instructions */
  fullSendSkill: string | null;
  /** Text appended to every message sent to an agent */
  extraInstructions: string;
}

export interface EnvironmentConfig {
  name: string;
  /** SSH destination for a remote host; omitted for this machine */
  ssh?: string;
  t3BaseDir: string;
  scanDirs: string[];
  scanMaxDepth: number;
  repoMap: Record<string, string>;
  /** Upper bound of busy sessions on this host; health checks lower it further */
  maxSessions: number;
  /** PATH prepended for commands run over SSH (remote environments only) */
  remotePath?: string;
}

export interface TriggerEvent {
  /** Stable deduplication key (e.g. comment id, check failure fingerprint, merge queue event id) */
  dedupeKey: string;
  kind: TriggerKind;
  mode: ActionMode;
  repo: string; // owner/repo
  prNumber: number;
  prUrl: string;
  prTitle?: string;
  headRefName?: string;
  headSha?: string;
  baseRefName?: string;
  source: "webhook" | "poll";
  summary: string;
  details: string;
  url?: string;
  author?: string;
  occurredAt: string;
  failedAt?: string;
}

export interface PrClosedEvent {
  repo: string;
  prNumber: number;
  prUrl: string;
  merged: boolean;
  headRefName?: string;
  source: "webhook" | "poll";
}

export interface TrackedSession {
  prKey: string; // owner/repo#123
  repo: string;
  prNumber: number;
  prUrl: string;
  headRefName: string;
  baseRefName: string;
  headSha: string;
  mode: ActionMode;
  threadId: string;
  threadLink: string | null;
  projectPath: string;
  worktreePath: string | null;
  worktreeBranch: string | null;
  modelProfile: string;
  environment: string;
  status: "active" | "cleaned_up" | "failed";
  createdAt: string;
  updatedAt: string;
  lastDispatchedAt: string;
  cleanedUpAt: string | null;
}

export interface CheckFailureInfo {
  name: string;
  conclusion: string;
  detailsUrl?: string;
  workflowName?: string;
  completedAt?: string;
}

export interface ReviewCommentInfo {
  id: string;
  author: string;
  body: string;
  path?: string;
  line?: number | null;
  url?: string;
  createdAt: string;
}

export interface PrReviewInfo {
  id: string;
  author: string;
  state: string;
  body: string;
  url?: string;
  submittedAt: string;
  commitOid?: string;
}

export interface MergeQueueTimelineEvent {
  id: string;
  type: "added" | "removed";
  reason?: string | null;
  createdAt: string;
  beforeCommitOid?: string | null;
  actor?: string | null;
}

export interface PrSnapshot {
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
  headCommitCommittedAt?: string | null;
  baseRefName: string;
  author: string;
  failingChecks: CheckFailureInfo[];
  unresolvedThreads: Array<{
    id: string;
    path: string;
    line: number | null;
    isOutdated: boolean;
    comments: ReviewCommentInfo[];
  }>;
  reviews: PrReviewInfo[];
  /** Users with a pending review request on the PR */
  requestedReviewers?: string[];
  issueComments: ReviewCommentInfo[];
  mergeQueueEntry: {
    state: string;
    position: number | null;
    headCommitOid?: string | null;
    failingChecks: CheckFailureInfo[];
  } | null;
  mergeQueueTimeline: MergeQueueTimelineEvent[];
}

export interface AppConfig {
  /** GitHub username whose PRs we monitor. If omitted, resolved via `gh api user`. */
  githubUser: string;
  /** HTTP listen host for the webhook server */
  host: string;
  /** HTTP listen port for the webhook server */
  port: number;
  /** Webhook secret for X-Hub-Signature-256 verification */
  webhookSecret: string;
  /** Allow unsigned webhooks (for local dev / gh webhook forward without secret) */
  allowUnsignedWebhooks: boolean;
  /** Periodic polling interval in seconds */
  pollIntervalSeconds: number;
  /** Maximum most-recently-updated open PRs to inspect per poll (0 = unlimited) */
  maxOpenPrs: number;
  /** Debounce window in ms to coalesce simultaneous webhook events per PR */
  debounceMs: number;
  /** Minimum cooldown between dispatches to the same PR (seconds) unless escalated to full-send */
  prCooldownSeconds: number;
  /** Whether to act on draft PRs */
  includeDrafts: boolean;
  /** Optional allowlist of repos (owner/repo). Empty means all repos. */
  includeRepos: string[];
  /** Optional denylist of repos (owner/repo). */
  excludeRepos: string[];
  /** Optional denylist of specific PRs (owner/repo#123, repo#123, or PR URL). */
  ignorePrs: string[];
  /** Optional denylist of comment/review authors (case-insensitive) */
  ignoreAuthors: string[];
  /** Optional regex patterns of comments to ignore */
  ignoreCommentPatterns: string[];
  /** Hosts that run T3 Code sessions; work is balanced across them */
  environments: EnvironmentConfig[];
  /** A host whose measured CPU busy fraction (0-1) exceeds this gets no new sessions */
  overloadCpuBusy: number;
  /** A host whose available memory ratio falls below this gets no new sessions */
  minMemAvailableRatio: number;
  /** How often the dispatch queue is re-evaluated */
  schedulerIntervalSeconds: number;
  /** Skill names and extra text used in agent prompts */
  prompts: PromptConfig;
  /** Model profiles to rotate across */
  models: ModelProfile[];
  /** How to pick a model profile */
  modelSelectionStrategy: ModelSelectionStrategy;
  /** Reuse an active T3 thread for subsequent triggers on the same PR */
  reuseSessionPerPr: boolean;
  /** Clean up worktrees & sessions when PR is merged */
  cleanupOnMerged: boolean;
  /** Clean up worktrees & sessions when PR is closed without merging */
  cleanupOnClosedUnmerged: boolean;
  /** How to clean up T3 sessions: "archive" | "settle" | "none" */
  sessionCleanupMode: SessionCleanupMode;
  /** Max seconds to wait for thread archive/settle before removing worktree */
  cleanupWaitSeconds: number;
  /** Delete temporary local branch created for the worktree during cleanup */
  deleteLocalWorktreeBranch: boolean;
  /** Path to SQLite state DB */
  stateDbPath: string;
  /** Dry run mode: log actions without calling t3 thread start/send or removing worktrees */
  dryRun: boolean;
  /** Optional token for POST /poll endpoint */
  adminToken: string;
  /**
   * Re-request review from a reviewer who requested changes when the PR has moved on with no
   * failing checks or open threads and the reviewer has not reviewed again for this many
   * minutes. 0 disables it.
   */
  stalledReviewMinutes: number;
}

export function makePrKey(repo: string, prNumber: number): string {
  return `${repo.toLowerCase()}#${prNumber}`;
}

export function normalizeIgnorePrEntry(raw: string): string {
  const trimmed = raw.trim();
  const urlMatch = trimmed.match(
    /^https?:\/\/github\.com\/([^/\s#?]+\/[^/\s#?]+)\/pull\/(\d+)(?:[/?#].*)?$/i,
  );
  if (urlMatch?.[1] && urlMatch[2]) {
    return `${urlMatch[1].toLowerCase()}#${Number.parseInt(urlMatch[2], 10)}`;
  }
  const refMatch = trimmed.match(/^([^/\s#]+(?:\/[^/\s#]+)?)#(\d+)$/);
  if (refMatch?.[1] && refMatch[2]) {
    return `${refMatch[1].toLowerCase()}#${Number.parseInt(refMatch[2], 10)}`;
  }
  return trimmed.toLowerCase();
}
