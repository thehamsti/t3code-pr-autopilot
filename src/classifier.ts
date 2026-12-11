import type { GitHubClient, PrBasicInfo } from "./github.ts";
import {
  type AppConfig,
  type PrClosedEvent,
  type PrReviewInfo,
  type PrSnapshot,
  type TriggerEvent,
  makePrKey,
  normalizeIgnorePrEntry,
} from "./types.ts";

const FAILURE_CONCLUSIONS = new Set([
  "failure",
  "timed_out",
  "action_required",
  "startup_failure",
]);

const NON_FAILURE_MQ_REASONS = new Set([
  "merged",
  "manual",
  "already_merged",
  "pull_request_closed",
  "pull_request_converted_to_draft",
]);

export function ciCheckDedupeKey(headSha: string, checkName: string): string {
  return `ci:${headSha}:${checkName}`;
}

const MERGE_CONFLICT_PR_ACTIONS = new Set([
  "opened",
  "reopened",
  "synchronize",
  "edited",
  "ready_for_review",
]);

export function hasMergeConflict(pr: {
  mergeable?: string | boolean | null;
  mergeStateStatus?: string | null;
}): boolean {
  if (typeof pr.mergeable === "boolean") {
    if (pr.mergeable === false) return true;
  } else if (
    typeof pr.mergeable === "string" &&
    pr.mergeable.trim().toUpperCase() === "CONFLICTING"
  ) {
    return true;
  }
  return String(pr.mergeStateStatus ?? "").trim().toUpperCase() === "DIRTY";
}

export function isFailureConclusion(conclusion: string | null | undefined): boolean {
  if (!conclusion) return false;
  return FAILURE_CONCLUSIONS.has(conclusion.trim().toLowerCase());
}

/**
 * Extract PR number from GitHub Merge Queue temporary branch refs:
 *   gh-readonly-queue/main/pr-796-abc123def456
 *   refs/heads/gh-readonly-queue/release/v2/pr-42-deadbeef
 */
export function parseMergeQueuePrNumber(ref: string | null | undefined): number | null {
  if (!ref) return null;
  const cleaned = ref.replace(/^refs\/heads\//, "");
  if (!cleaned.startsWith("gh-readonly-queue/")) return null;
  const match = cleaned.match(/\/pr-(\d+)-[0-9a-f]+$/i);
  if (!match?.[1]) return null;
  const num = Number.parseInt(match[1], 10);
  return Number.isFinite(num) ? num : null;
}

export function isMergeQueueBranch(ref: string | null | undefined): boolean {
  if (!ref) return false;
  return ref.replace(/^refs\/heads\//, "").startsWith("gh-readonly-queue/");
}

export function isMergeQueueFailureReason(reason: string | null | undefined): boolean {
  if (!reason) return true;
  const normalized = reason.trim().toLowerCase();
  if (!normalized) return true;
  return !NON_FAILURE_MQ_REASONS.has(normalized);
}

export function isRepoAllowed(repo: string, config: AppConfig): boolean {
  const key = repo.toLowerCase();
  if (config.includeRepos.length > 0 && !config.includeRepos.includes(key)) {
    return false;
  }
  if (config.excludeRepos.includes(key)) {
    return false;
  }
  return true;
}

export function isPrIgnored(
  repo: string,
  prNumber: number,
  config: Pick<AppConfig, "ignorePrs">,
): boolean {
  if (config.ignorePrs.length === 0) return false;
  const fullKey = makePrKey(repo, prNumber);
  const slashIdx = repo.indexOf("/");
  const shortRepo = slashIdx >= 0 ? repo.slice(slashIdx + 1).toLowerCase() : repo.toLowerCase();
  const shortKey = `${shortRepo}#${prNumber}`;
  for (const entry of config.ignorePrs) {
    const normalized = normalizeIgnorePrEntry(entry);
    if (normalized === fullKey || normalized === shortKey) {
      return true;
    }
  }
  return false;
}

export function shouldIgnoreComment(
  author: string | undefined,
  body: string | undefined,
  config: AppConfig,
): boolean {
  const login = (author ?? "").trim().toLowerCase().replace(/\[bot\]$/, "");
  if (login && login === config.githubUser.toLowerCase()) {
    return true;
  }
  if (login && config.ignoreAuthors.includes(login)) {
    return true;
  }
  const text = (body ?? "").trim();
  if (text && config.ignoreCommentPatterns.length > 0) {
    for (const pattern of config.ignoreCommentPatterns) {
      try {
        if (new RegExp(pattern, "i").test(text)) {
          return true;
        }
      } catch {
        // ignore invalid regex
      }
    }
  }
  return false;
}

function truncate(text: string, max = 500): string {
  const clean = text.trim();
  if (clean.length <= max) return clean;
  return `${clean.slice(0, max)}...`;
}

/**
 * Classify a polled open PR snapshot into actionable TriggerEvents.
 */
export function classifySnapshot(pr: PrSnapshot, config: AppConfig): TriggerEvent[] {
  if (pr.state !== "OPEN") return [];
  if (pr.isDraft && !config.includeDrafts) return [];
  if (!isRepoAllowed(pr.repo, config)) return [];
  if (isPrIgnored(pr.repo, pr.number, config)) return [];
  if (
    config.githubUser &&
    pr.author.toLowerCase() !== config.githubUser.toLowerCase()
  ) {
    return [];
  }

  const triggers: TriggerEvent[] = [];
  const headCommitTime = pr.headCommitCommittedAt
    ? Date.parse(pr.headCommitCommittedAt)
    : Number.NaN;

  // 1. Merge Queue Failure (active entry failing or unmergeable)
  if (pr.mergeQueueEntry) {
    const mq = pr.mergeQueueEntry;
    const isUnmergeable = mq.state.toUpperCase() === "UNMERGEABLE";
    if (isUnmergeable || mq.failingChecks.length > 0) {
      const checkNames = mq.failingChecks
        .map((c) => c.name)
        .sort()
        .join(",");
      const mqSha = mq.headCommitOid || pr.headSha;
      const details =
        mq.failingChecks.length > 0
          ? mq.failingChecks
              .map(
                (c) =>
                  `- ${c.name} (${c.conclusion})${c.detailsUrl ? ` ${c.detailsUrl}` : ""}`,
              )
              .join("\n")
          : `Merge queue entry state is ${mq.state}`;

      triggers.push({
        dedupeKey: `mq-entry:${mqSha}:${mq.state}:${checkNames}`,
        kind: "merge_queue_failure",
        mode: "full-send",
        repo: pr.repo,
        prNumber: pr.number,
        prUrl: pr.url,
        prTitle: pr.title,
        headRefName: pr.headRefName,
        headSha: pr.headSha,
        baseRefName: pr.baseRefName,
        source: "poll",
        summary:
          mq.failingChecks.length > 0
            ? `Merge queue CI failing (${mq.failingChecks.map((c) => c.name).join(", ")})`
            : `Merge queue entry is ${mq.state}`,
        details,
        url: mq.failingChecks[0]?.detailsUrl ?? pr.url,
        occurredAt: new Date().toISOString(),
      });
    }
  }

  // 2. Merge Queue Failure (recently ejected from merge queue after latest push)
  if (!pr.mergeQueueEntry && pr.mergeQueueTimeline.length > 0) {
    const latestMqEvent = pr.mergeQueueTimeline[pr.mergeQueueTimeline.length - 1]!;
    if (
      latestMqEvent.type === "removed" &&
      isMergeQueueFailureReason(latestMqEvent.reason)
    ) {
      const evTime = Date.parse(latestMqEvent.createdAt);
      const matchesHeadSha =
        latestMqEvent.beforeCommitOid && latestMqEvent.beforeCommitOid === pr.headSha;
      const happenedAfterHeadCommit =
        Number.isFinite(evTime) &&
        (!Number.isFinite(headCommitTime) || evTime >= headCommitTime);

      if (matchesHeadSha || happenedAfterHeadCommit) {
        triggers.push({
          dedupeKey: `mq-removed:${latestMqEvent.id}`,
          kind: "merge_queue_failure",
          mode: "full-send",
          repo: pr.repo,
          prNumber: pr.number,
          prUrl: pr.url,
          prTitle: pr.title,
          headRefName: pr.headRefName,
          headSha: pr.headSha,
          baseRefName: pr.baseRefName,
          source: "poll",
          summary: `Removed from merge queue (${latestMqEvent.reason ?? "failure"})`,
          details: `PR was removed from the merge queue at ${latestMqEvent.createdAt}. Reason: ${latestMqEvent.reason ?? "unknown"}`,
          url: pr.url,
          occurredAt: latestMqEvent.createdAt,
        });
      }
    }
  }

  // 3. Normal PR failing CI checks on head commit
  const failingNameCounts = new Map<string, number>();
  for (const check of pr.failingChecks) {
    failingNameCounts.set(check.name, (failingNameCounts.get(check.name) ?? 0) + 1);
  }
  for (const [index, check] of pr.failingChecks.entries()) {
    const checkIdentity =
      failingNameCounts.get(check.name)! > 1 ? `${check.workflowName ?? `#${index}`}/${check.name}` : check.name;
    triggers.push({
      dedupeKey: ciCheckDedupeKey(pr.headSha, checkIdentity),
      kind: "ci_failure",
      mode: "full-stop",
      repo: pr.repo,
      prNumber: pr.number,
      prUrl: pr.url,
      prTitle: pr.title,
      headRefName: pr.headRefName,
      headSha: pr.headSha,
      baseRefName: pr.baseRefName,
      source: "poll",
      summary: `Failing CI on ${pr.headSha.slice(0, 7)}: ${check.name}`,
      details: `- ${check.workflowName ? `[${check.workflowName}] ` : ""}${check.name}: ${check.conclusion}${check.detailsUrl ? ` (${check.detailsUrl})` : ""}`,
      url: check.detailsUrl ?? pr.url,
      occurredAt: new Date().toISOString(),
      failedAt: check.completedAt,
    });
  }

  if (hasMergeConflict(pr)) {
    const shortSha = pr.headSha ? pr.headSha.slice(0, 7) : `#${pr.number}`;
    triggers.push({
      dedupeKey: `merge-conflict:${pr.headSha}:${pr.baseRefName}`,
      kind: "merge_conflict",
      mode: "full-stop",
      repo: pr.repo,
      prNumber: pr.number,
      prUrl: pr.url,
      prTitle: pr.title,
      headRefName: pr.headRefName,
      headSha: pr.headSha,
      baseRefName: pr.baseRefName,
      source: "poll",
      summary: `Merge conflicts with ${pr.baseRefName} on ${shortSha}`,
      details: `PR #${pr.number} (${pr.headRefName} -> ${pr.baseRefName}) has merge conflicts (mergeable=${pr.mergeable ?? "UNKNOWN"}, mergeStateStatus=${pr.mergeStateStatus ?? "UNKNOWN"}). Rebase onto or merge origin/${pr.baseRefName} to resolve.`,
      url: pr.url,
      occurredAt: new Date().toISOString(),
    });
  }

  // 4. Unresolved non-outdated review threads where last comment is from someone else
  for (const thread of pr.unresolvedThreads) {
    if (thread.isOutdated) continue;
    const lastComment = thread.comments[thread.comments.length - 1];
    if (!lastComment) continue;
    if (shouldIgnoreComment(lastComment.author, lastComment.body, config)) continue;

    triggers.push({
      dedupeKey: `review-comment:${lastComment.id}`,
      kind: "review_comment",
      mode: "full-stop",
      repo: pr.repo,
      prNumber: pr.number,
      prUrl: pr.url,
      prTitle: pr.title,
      headRefName: pr.headRefName,
      headSha: pr.headSha,
      baseRefName: pr.baseRefName,
      source: "poll",
      summary: `Unresolved review comment by @${lastComment.author} on ${thread.path}${thread.line ? `:${thread.line}` : ""}`,
      details: `File: ${thread.path}${thread.line ? `:${thread.line}` : ""}\nAuthor: @${lastComment.author}\n${truncate(lastComment.body)}`,
      url: lastComment.url ?? pr.url,
      author: lastComment.author,
      occurredAt: lastComment.createdAt,
    });
  }

  // 5. Latest review per reviewer: CHANGES_REQUESTED or COMMENTED on latest commit with body
  const latestReviewByAuthor = new Map<string, (typeof pr.reviews)[number]>();
  for (const review of pr.reviews) {
    const key = review.author.toLowerCase();
    latestReviewByAuthor.set(key, review);
  }
  for (const review of latestReviewByAuthor.values()) {
    if (shouldIgnoreComment(review.author, review.body, config)) continue;
    const isChangesRequested = review.state === "CHANGES_REQUESTED";
    const isCurrentCommitCommentReview =
      review.state === "COMMENTED" &&
      review.body.trim().length > 0 &&
      (review.commitOid === pr.headSha ||
        (Number.isFinite(headCommitTime) && Date.parse(review.submittedAt) >= headCommitTime));

    if (!isChangesRequested && !isCurrentCommitCommentReview) continue;

    triggers.push({
      dedupeKey: `review:${review.id}`,
      kind: "pr_review",
      mode: "full-stop",
      repo: pr.repo,
      prNumber: pr.number,
      prUrl: pr.url,
      prTitle: pr.title,
      headRefName: pr.headRefName,
      headSha: pr.headSha,
      baseRefName: pr.baseRefName,
      source: "poll",
      summary: `PR review (${review.state}) by @${review.author}`,
      details: `Reviewer: @${review.author} (${review.state})\n${truncate(review.body || "(no summary body; check inline comments)")}`,
      url: review.url ?? pr.url,
      author: review.author,
      occurredAt: review.submittedAt,
    });
  }

  // 6. Unanswered PR conversation comments posted after the latest commit
  let lastSelfCommentTime = Number.NaN;
  for (const c of pr.issueComments) {
    if (c.author.toLowerCase() === config.githubUser.toLowerCase()) {
      const t = Date.parse(c.createdAt);
      if (Number.isFinite(t) && (!Number.isFinite(lastSelfCommentTime) || t > lastSelfCommentTime)) {
        lastSelfCommentTime = t;
      }
    }
  }

  for (const c of pr.issueComments) {
    if (!c.body.trim()) continue;
    if (shouldIgnoreComment(c.author, c.body, config)) continue;
    const t = Date.parse(c.createdAt);
    if (!Number.isFinite(t)) continue;
    // Skip comments that precede the latest commit or our own latest reply
    if (Number.isFinite(headCommitTime) && t < headCommitTime) continue;
    if (Number.isFinite(lastSelfCommentTime) && t <= lastSelfCommentTime) continue;

    triggers.push({
      dedupeKey: `issue-comment:${c.id}`,
      kind: "issue_comment",
      mode: "full-stop",
      repo: pr.repo,
      prNumber: pr.number,
      prUrl: pr.url,
      prTitle: pr.title,
      headRefName: pr.headRefName,
      headSha: pr.headSha,
      baseRefName: pr.baseRefName,
      source: "poll",
      summary: `PR comment by @${c.author}`,
      details: `Author: @${c.author}\n${truncate(c.body)}`,
      url: c.url ?? pr.url,
      author: c.author,
      occurredAt: c.createdAt,
    });
  }

  return triggers;
}

export interface StalledReview {
  reviewer: string;
  reviewUrl?: string;
  /** Commit the reviewer requested changes on */
  reviewedSha?: string;
  headSha: string;
  /** When the head commit the reviewer has not seen was committed */
  headCommittedAt: string;
}

/**
 * Reviewers who requested changes and have not come back: the PR has new commits since
 * their review, CI on the head is not failing, no review threads are open, the PR is not
 * conflicted or queued, the reviewer has no pending review request, and the head has sat
 * for `config.stalledReviewMinutes`. Those PRs are waiting on the reviewer, not on this
 * tool, so nothing else would bring the reviewer back.
 */
export function findStalledReviews(
  pr: PrSnapshot,
  config: AppConfig,
  now: number = Date.now(),
): StalledReview[] {
  if (config.stalledReviewMinutes <= 0) return [];
  if (pr.state !== "OPEN") return [];
  if (pr.isDraft && !config.includeDrafts) return [];
  if (!isRepoAllowed(pr.repo, config) || isPrIgnored(pr.repo, pr.number, config)) return [];
  if (config.githubUser && pr.author.toLowerCase() !== config.githubUser.toLowerCase()) return [];
  if (pr.failingChecks.length > 0 || pr.mergeQueueEntry || hasMergeConflict(pr)) return [];
  if (pr.unresolvedThreads.some((t) => !t.isOutdated)) return [];

  const headTime = pr.headCommitCommittedAt ? Date.parse(pr.headCommitCommittedAt) : Number.NaN;
  if (!Number.isFinite(headTime)) return [];
  if (now - headTime < config.stalledReviewMinutes * 60_000) return [];

  const lastByReviewer = new Map<string, PrReviewInfo>();
  const lastVerdictByReviewer = new Map<string, PrReviewInfo>();
  for (const review of pr.reviews) {
    const key = review.author.toLowerCase();
    if (key === config.githubUser.toLowerCase()) continue;
    lastByReviewer.set(key, review);
    if (review.state === "CHANGES_REQUESTED" || review.state === "APPROVED" || review.state === "DISMISSED") {
      lastVerdictByReviewer.set(key, review);
    }
  }

  const alreadyRequested = new Set((pr.requestedReviewers ?? []).map((r) => r.toLowerCase()));
  const stalled: StalledReview[] = [];
  for (const [key, verdict] of lastVerdictByReviewer) {
    if (verdict.state !== "CHANGES_REQUESTED") continue;
    if (config.ignoreAuthors.includes(key)) continue;
    if (alreadyRequested.has(key)) continue;
    if (verdict.commitOid && verdict.commitOid === pr.headSha) continue;
    const last = lastByReviewer.get(key);
    const lastTime = last ? Date.parse(last.submittedAt) : Number.NaN;
    if (Number.isFinite(lastTime) && lastTime >= headTime) continue;
    stalled.push({
      reviewer: verdict.author,
      reviewUrl: verdict.url,
      reviewedSha: verdict.commitOid,
      headSha: pr.headSha,
      headCommittedAt: pr.headCommitCommittedAt!,
    });
  }
  return stalled;
}

export interface BaseBranchUpdate {
  repo: string;
  baseRefName: string;
}

export interface WebhookClassificationResult {
  triggers: TriggerEvent[];
  closedPrs: PrClosedEvent[];
  baseUpdate?: BaseBranchUpdate;
}

function isUsersPr(author: string | undefined, config: AppConfig): boolean {
  if (!config.githubUser) return true;
  return (author ?? "").toLowerCase() === config.githubUser.toLowerCase();
}

export async function classifyWebhookEvent(
  eventName: string,
  payload: Record<string, any>,
  config: AppConfig,
  github: Pick<GitHubClient, "fetchPullRequest" | "findOpenPrsByCommit">,
  opts: { mergeabilityRetryDelayMs?: number } = {},
): Promise<WebhookClassificationResult> {
  const triggers: TriggerEvent[] = [];
  const closedPrs: PrClosedEvent[] = [];

  const repo: string | undefined = payload.repository?.full_name;
  if (!repo || !isRepoAllowed(repo, config)) {
    return { triggers, closedPrs };
  }

  const now = new Date().toISOString();

  // 1. pull_request (closed/merged, dequeued from merge queue)
  if (eventName === "pull_request") {
    const pr = payload.pull_request;
    if (!pr) return { triggers, closedPrs };
    if (payload.action === "closed") {
      if (isUsersPr(pr.user?.login, config)) {
        closedPrs.push({
          repo,
          prNumber: pr.number,
          prUrl: pr.html_url,
          merged: Boolean(pr.merged),
          headRefName: pr.head?.ref,
          source: "webhook",
        });
      }
      const baseUpdate = pr.merged && pr.base?.ref ? { repo, baseRefName: pr.base.ref } : undefined;
      return { triggers, closedPrs, baseUpdate };
    }

    if (!isUsersPr(pr.user?.login, config)) return { triggers, closedPrs };
    if (isPrIgnored(repo, pr.number, config)) {
      return { triggers, closedPrs };
    }

    if (payload.action === "dequeued") {
      if (pr.draft && !config.includeDrafts) return { triggers, closedPrs };
      const reason = String(payload.reason ?? "");
      if (isMergeQueueFailureReason(reason)) {
        triggers.push({
          dedupeKey: `mq-dequeued:${pr.head?.sha ?? pr.number}:${reason}:${payload.pull_request?.updated_at ?? now}`,
          kind: "merge_queue_failure",
          mode: "full-send",
          repo,
          prNumber: pr.number,
          prUrl: pr.html_url,
          prTitle: pr.title,
          headRefName: pr.head?.ref,
          headSha: pr.head?.sha,
          baseRefName: pr.base?.ref,
          source: "webhook",
          summary: `PR dequeued from merge queue (${reason || "failure"})`,
          details: `GitHub dequeued PR #${pr.number} from the merge queue. Reason: ${reason || "unknown"}`,
          url: pr.html_url,
          occurredAt: now,
        });
      }
      return { triggers, closedPrs };
    }

    if (
      MERGE_CONFLICT_PR_ACTIONS.has(String(payload.action ?? "")) &&
      pr.state === "open" &&
      !(pr.draft && !config.includeDrafts)
    ) {
      const payloadMergeableState =
        typeof pr.mergeable_state === "string" ? pr.mergeable_state.trim().toLowerCase() : "";
      const hasDefinitivePayloadMergeability =
        typeof pr.mergeable === "boolean" ||
        (payloadMergeableState.length > 0 && payloadMergeableState !== "unknown");

      let mergeable: string | boolean | null | undefined = pr.mergeable;
      let mergeStateStatus: string | null | undefined = pr.mergeable_state;
      let headRefName = pr.head?.ref as string | undefined;
      let headSha = pr.head?.sha as string | undefined;
      let baseRefName = pr.base?.ref as string | undefined;
      let prUrl = pr.html_url as string;
      let prTitle = pr.title as string | undefined;

      if (!hasDefinitivePayloadMergeability) {
        let livePr = await github.fetchPullRequest(repo, pr.number);
        if (!livePr || livePr.state !== "OPEN" || (livePr.isDraft && !config.includeDrafts)) {
          return { triggers, closedPrs };
        }
        if (livePr.mergeable === "UNKNOWN" && livePr.mergeStateStatus !== "DIRTY") {
          const retryDelayMs = opts.mergeabilityRetryDelayMs ?? 2_000;
          if (retryDelayMs > 0) await Bun.sleep(retryDelayMs);
          livePr = await github.fetchPullRequest(repo, pr.number);
          if (!livePr || livePr.state !== "OPEN" || (livePr.isDraft && !config.includeDrafts)) {
            return { triggers, closedPrs };
          }
        }
        mergeable = livePr.mergeable;
        mergeStateStatus = livePr.mergeStateStatus;
        headRefName = livePr.headRefName;
        headSha = livePr.headSha;
        baseRefName = livePr.baseRefName;
        prUrl = livePr.url;
        prTitle = livePr.title;
      }

      if (hasMergeConflict({ mergeable, mergeStateStatus })) {
        const shortSha = headSha ? headSha.slice(0, 7) : `#${pr.number}`;
        triggers.push({
          dedupeKey: `merge-conflict:${headSha ?? pr.number}:${baseRefName ?? ""}`,
          kind: "merge_conflict",
          mode: "full-stop",
          repo,
          prNumber: pr.number,
          prUrl,
          prTitle,
          headRefName,
          headSha,
          baseRefName,
          source: "webhook",
          summary: `Merge conflicts with ${baseRefName ?? "base"} on ${shortSha}`,
          details: `PR #${pr.number} (${headRefName ?? "head"} -> ${baseRefName ?? "base"}) has merge conflicts (mergeable=${String(mergeable ?? "UNKNOWN")}, mergeStateStatus=${String(mergeStateStatus ?? "UNKNOWN")}). Rebase onto or merge origin/${baseRefName ?? "base"} to resolve.`,
          url: prUrl,
          occurredAt: pr.updated_at ?? now,
        });
      }
    }

    return { triggers, closedPrs };
  }

  // 2. pull_request_review
  if (eventName === "pull_request_review" && payload.action === "submitted") {
    const pr = payload.pull_request;
    const review = payload.review;
    if (!pr || !review || pr.state !== "open") return { triggers, closedPrs };
    if (isPrIgnored(repo, pr.number, config)) return { triggers, closedPrs };
    if (!isUsersPr(pr.user?.login, config)) return { triggers, closedPrs };
    if (pr.draft && !config.includeDrafts) return { triggers, closedPrs };
    if (shouldIgnoreComment(review.user?.login, review.body, config)) {
      return { triggers, closedPrs };
    }

    const state = String(review.state ?? "").toUpperCase();
    const hasBody = Boolean(String(review.body ?? "").trim());
    if (state === "CHANGES_REQUESTED" || (state === "COMMENTED" && hasBody)) {
      triggers.push({
        dedupeKey: `review:${review.id}`,
        kind: "pr_review",
        mode: "full-stop",
        repo,
        prNumber: pr.number,
        prUrl: pr.html_url,
        prTitle: pr.title,
        headRefName: pr.head?.ref,
        headSha: pr.head?.sha,
        baseRefName: pr.base?.ref,
        source: "webhook",
        summary: `PR review (${state}) by @${review.user?.login ?? "unknown"}`,
        details: `Reviewer: @${review.user?.login ?? "unknown"} (${state})\n${truncate(review.body ?? "(check inline comments)")}`,
        url: review.html_url ?? pr.html_url,
        author: review.user?.login,
        occurredAt: review.submitted_at ?? now,
      });
    }
    return { triggers, closedPrs };
  }

  // 3. pull_request_review_comment (inline diff comment)
  if (eventName === "pull_request_review_comment" && payload.action === "created") {
    const pr = payload.pull_request;
    const comment = payload.comment;
    if (!pr || !comment || pr.state !== "open") return { triggers, closedPrs };
    if (isPrIgnored(repo, pr.number, config)) return { triggers, closedPrs };
    if (!isUsersPr(pr.user?.login, config)) return { triggers, closedPrs };
    if (pr.draft && !config.includeDrafts) return { triggers, closedPrs };
    if (shouldIgnoreComment(comment.user?.login, comment.body, config)) {
      return { triggers, closedPrs };
    }

    const location = `${comment.path ?? ""}${comment.line ? `:${comment.line}` : ""}`;
    triggers.push({
      dedupeKey: `review-comment:${comment.id}`,
      kind: "review_comment",
      mode: "full-stop",
      repo,
      prNumber: pr.number,
      prUrl: pr.html_url,
      prTitle: pr.title,
      headRefName: pr.head?.ref,
      headSha: pr.head?.sha,
      baseRefName: pr.base?.ref,
      source: "webhook",
      summary: `Review comment by @${comment.user?.login ?? "unknown"} on ${location || "PR"}`,
      details: `File: ${location || "(unknown)"}\nAuthor: @${comment.user?.login ?? "unknown"}\n${truncate(comment.body ?? "")}`,
      url: comment.html_url ?? pr.html_url,
      author: comment.user?.login,
      occurredAt: comment.created_at ?? now,
    });
    return { triggers, closedPrs };
  }

  // 4. issue_comment (PR conversation comment)
  if (eventName === "issue_comment" && payload.action === "created") {
    const issue = payload.issue;
    const comment = payload.comment;
    if (!issue?.pull_request || issue.state !== "open" || !comment) {
      return { triggers, closedPrs };
    }
    if (isPrIgnored(repo, issue.number, config)) return { triggers, closedPrs };
    if (!isUsersPr(issue.user?.login, config)) return { triggers, closedPrs };
    if (issue.draft && !config.includeDrafts) return { triggers, closedPrs };
    if (shouldIgnoreComment(comment.user?.login, comment.body, config)) {
      return { triggers, closedPrs };
    }

    const prInfo = await github.fetchPullRequest(repo, issue.number);
    if (prInfo && (prInfo.state !== "OPEN" || (prInfo.isDraft && !config.includeDrafts))) {
      return { triggers, closedPrs };
    }

    triggers.push({
      dedupeKey: `issue-comment:${comment.id}`,
      kind: "issue_comment",
      mode: "full-stop",
      repo,
      prNumber: issue.number,
      prUrl: prInfo?.url ?? issue.html_url,
      prTitle: prInfo?.title ?? issue.title,
      headRefName: prInfo?.headRefName,
      headSha: prInfo?.headSha,
      baseRefName: prInfo?.baseRefName,
      source: "webhook",
      summary: `PR comment by @${comment.user?.login ?? "unknown"}`,
      details: `Author: @${comment.user?.login ?? "unknown"}\n${truncate(comment.body ?? "")}`,
      url: comment.html_url ?? issue.html_url,
      author: comment.user?.login,
      occurredAt: comment.created_at ?? now,
    });
    return { triggers, closedPrs };
  }

  // 5. merge_group (destroyed for non-merged reason)
  if (eventName === "merge_group" && payload.action === "destroyed") {
    const reason = String(payload.reason ?? "");
    const headRef = payload.merge_group?.head_ref;
    if (!isMergeQueueFailureReason(reason)) return { triggers, closedPrs };

    const prNum = parseMergeQueuePrNumber(headRef);
    if (!prNum) return { triggers, closedPrs };
    if (isPrIgnored(repo, prNum, config)) return { triggers, closedPrs };

    const prInfo = await github.fetchPullRequest(repo, prNum);
    if (!prInfo || prInfo.state !== "OPEN" || !isUsersPr(prInfo.author, config)) {
      return { triggers, closedPrs };
    }
    if (prInfo.isDraft && !config.includeDrafts) return { triggers, closedPrs };

    triggers.push({
      dedupeKey: `merge-group-destroyed:${payload.merge_group?.head_sha ?? prInfo.headSha}:${reason}`,
      kind: "merge_queue_failure",
      mode: "full-send",
      repo,
      prNumber: prInfo.number,
      prUrl: prInfo.url,
      prTitle: prInfo.title,
      headRefName: prInfo.headRefName,
      headSha: prInfo.headSha,
      baseRefName: prInfo.baseRefName,
      source: "webhook",
      summary: `Merge queue group destroyed (${reason || "failure"})`,
      details: `Merge group ${headRef} was destroyed. Reason: ${reason || "unknown"}`,
      url: prInfo.url,
      occurredAt: now,
    });
    return { triggers, closedPrs };
  }

  // 6. check_run / check_suite / workflow_run / status (normal CI OR merge queue CI!)
  if (eventName === "check_run" && payload.action === "completed") {
    const cr = payload.check_run;
    if (!cr || !isFailureConclusion(cr.conclusion)) return { triggers, closedPrs };

    const headBranch: string | undefined = cr.check_suite?.head_branch;
    const headSha: string | undefined = cr.head_sha ?? cr.check_suite?.head_sha;
    const isMq = isMergeQueueBranch(headBranch);
    const matchedPrs = await resolveTargetPrsFromCiPayload({
      repo,
      isMergeQueue: isMq,
      headBranch,
      headSha,
      payloadPrs: cr.pull_requests ?? cr.check_suite?.pull_requests ?? [],
      config,
      github,
    });

    for (const pr of matchedPrs) {
      triggers.push({
        dedupeKey: isMq
          ? `mq-check:${headSha ?? pr.headSha}:${cr.name}`
          : ciCheckDedupeKey(pr.headSha, cr.name),
        kind: isMq ? "merge_queue_failure" : "ci_failure",
        mode: isMq ? "full-send" : "full-stop",
        repo,
        prNumber: pr.number,
        prUrl: pr.url,
        prTitle: pr.title,
        headRefName: pr.headRefName,
        headSha: pr.headSha,
        baseRefName: pr.baseRefName,
        source: "webhook",
        summary: isMq
          ? `Merge queue check failed: ${cr.name} (${cr.conclusion})`
          : `CI check failed: ${cr.name} (${cr.conclusion})`,
        details: `Check: ${cr.name}\nConclusion: ${cr.conclusion}${isMq ? `\nMerge queue branch: ${headBranch}` : ""}${cr.html_url ? `\nURL: ${cr.html_url}` : ""}`,
        url: cr.html_url ?? pr.url,
        occurredAt: cr.completed_at ?? now,
        failedAt: isMq ? undefined : cr.completed_at,
      });
    }
    return { triggers, closedPrs };
  }

  if (eventName === "workflow_run" && payload.action === "completed") {
    const wf = payload.workflow_run;
    if (!wf || !isFailureConclusion(wf.conclusion)) return { triggers, closedPrs };

    const headBranch: string | undefined = wf.head_branch;
    const headSha: string | undefined = wf.head_sha;
    const isMq = wf.event === "merge_group" || isMergeQueueBranch(headBranch);
    const matchedPrs = await resolveTargetPrsFromCiPayload({
      repo,
      isMergeQueue: isMq,
      headBranch,
      headSha,
      payloadPrs: wf.pull_requests ?? [],
      config,
      github,
    });

    for (const pr of matchedPrs) {
      triggers.push({
        dedupeKey: isMq
          ? `mq-workflow:${headSha ?? pr.headSha}:${wf.name}`
          : `ci-workflow:${pr.headSha}:${wf.name}`,
        kind: isMq ? "merge_queue_failure" : "ci_failure",
        mode: isMq ? "full-send" : "full-stop",
        repo,
        prNumber: pr.number,
        prUrl: pr.url,
        prTitle: pr.title,
        headRefName: pr.headRefName,
        headSha: pr.headSha,
        baseRefName: pr.baseRefName,
        source: "webhook",
        summary: isMq
          ? `Merge queue workflow failed: ${wf.name} (${wf.conclusion})`
          : `Workflow failed: ${wf.name} (${wf.conclusion})`,
        details: `Workflow: ${wf.name}\nEvent: ${wf.event}\nConclusion: ${wf.conclusion}${wf.html_url ? `\nURL: ${wf.html_url}` : ""}`,
        url: wf.html_url ?? pr.url,
        occurredAt: wf.updated_at ?? now,
        failedAt: isMq ? undefined : wf.updated_at,
      });
    }
    return { triggers, closedPrs };
  }

  if (eventName === "check_suite" && payload.action === "completed") {
    const cs = payload.check_suite;
    if (!cs || !isFailureConclusion(cs.conclusion)) return { triggers, closedPrs };

    const headBranch: string | undefined = cs.head_branch;
    const headSha: string | undefined = cs.head_sha;
    const isMq = isMergeQueueBranch(headBranch);
    const matchedPrs = await resolveTargetPrsFromCiPayload({
      repo,
      isMergeQueue: isMq,
      headBranch,
      headSha,
      payloadPrs: cs.pull_requests ?? [],
      config,
      github,
    });

    for (const pr of matchedPrs) {
      const appName = cs.app?.name ?? "check_suite";
      triggers.push({
        dedupeKey: isMq
          ? `mq-suite:${headSha ?? pr.headSha}:${appName}`
          : `ci-suite:${pr.headSha}:${appName}`,
        kind: isMq ? "merge_queue_failure" : "ci_failure",
        mode: isMq ? "full-send" : "full-stop",
        repo,
        prNumber: pr.number,
        prUrl: pr.url,
        prTitle: pr.title,
        headRefName: pr.headRefName,
        headSha: pr.headSha,
        baseRefName: pr.baseRefName,
        source: "webhook",
        summary: isMq
          ? `Merge queue check suite failed: ${appName} (${cs.conclusion})`
          : `Check suite failed: ${appName} (${cs.conclusion})`,
        details: `Check suite: ${appName}\nConclusion: ${cs.conclusion}${isMq ? `\nMerge queue branch: ${headBranch}` : ""}`,
        url: pr.url,
        occurredAt: cs.updated_at ?? now,
        failedAt: isMq ? undefined : cs.updated_at,
      });
    }
    return { triggers, closedPrs };
  }

  if (eventName === "status") {
    const state = String(payload.state ?? "").toLowerCase();
    if (state !== "failure" && state !== "error") return { triggers, closedPrs };
    const sha: string | undefined = payload.sha;
    if (!sha) return { triggers, closedPrs };

    const branchNames: string[] = (payload.branches ?? []).map((b: any) => String(b.name ?? ""));
    const mqBranch = branchNames.find((b) => isMergeQueueBranch(b));
    const isMq = Boolean(mqBranch);

    const matchedPrs = await resolveTargetPrsFromCiPayload({
      repo,
      isMergeQueue: isMq,
      headBranch: mqBranch,
      headSha: sha,
      payloadPrs: [],
      config,
      github,
    });

    for (const pr of matchedPrs) {
      const context = String(payload.context ?? "status");
      triggers.push({
        dedupeKey: isMq
          ? `mq-status:${sha}:${context}`
          : ciCheckDedupeKey(pr.headSha, context),
        kind: isMq ? "merge_queue_failure" : "ci_failure",
        mode: isMq ? "full-send" : "full-stop",
        repo,
        prNumber: pr.number,
        prUrl: pr.url,
        prTitle: pr.title,
        headRefName: pr.headRefName,
        headSha: pr.headSha,
        baseRefName: pr.baseRefName,
        source: "webhook",
        summary: isMq
          ? `Merge queue status failed: ${context} (${state})`
          : `Commit status failed: ${context} (${state})`,
        details: `Context: ${context}\nState: ${state}\nDescription: ${payload.description ?? ""}${payload.target_url ? `\nURL: ${payload.target_url}` : ""}`,
        url: payload.target_url ?? pr.url,
        occurredAt: payload.updated_at ?? now,
        failedAt: isMq ? undefined : payload.created_at ?? payload.updated_at,
      });
    }
    return { triggers, closedPrs };
  }

  return { triggers, closedPrs };
}

async function resolveTargetPrsFromCiPayload(opts: {
  repo: string;
  isMergeQueue: boolean;
  headBranch?: string;
  headSha?: string;
  payloadPrs: any[];
  config: AppConfig;
  github: Pick<GitHubClient, "fetchPullRequest" | "findOpenPrsByCommit">;
}): Promise<PrBasicInfo[]> {
  const { repo, isMergeQueue, headBranch, headSha, payloadPrs, config, github } = opts;
  const candidateNumbers = new Set<number>();

  // First check merge queue ref pattern
  const mqPrNum = parseMergeQueuePrNumber(headBranch);
  if (mqPrNum) candidateNumbers.add(mqPrNum);

  for (const p of payloadPrs) {
    if (typeof p?.number === "number") {
      candidateNumbers.add(p.number);
    }
  }

  const resolved: PrBasicInfo[] = [];
  if (candidateNumbers.size > 0) {
    for (const num of candidateNumbers) {
      if (isPrIgnored(repo, num, config)) continue;
      const pr = await github.fetchPullRequest(repo, num);
      if (
        pr &&
        pr.state === "OPEN" &&
        isUsersPr(pr.author, config) &&
        (!pr.isDraft || config.includeDrafts) &&
        (isMergeQueue || !headSha || pr.headSha === headSha)
      ) {
        resolved.push(pr);
      }
    }
    return resolved;
  }

  if (headSha && config.githubUser) {
    const found = await github.findOpenPrsByCommit(repo, headSha, config.githubUser);
    return found.filter(
      (pr) =>
        !isPrIgnored(repo, pr.number, config) &&
        (!pr.isDraft || config.includeDrafts) &&
        (isMergeQueue || pr.headSha === headSha),
    );
  }

  return [];
}
