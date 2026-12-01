import type { ActionMode, PromptConfig, TriggerEvent } from "./types.ts";

const DISPATCHER_RULE =
  "Monitoring is done by the t3code-pr-autopilot dispatcher, which caps concurrent agent sessions per host. Do NOT call `watch_pull_request`, sleep, or poll CI. If you are already watching this PR, call `unwatch_pull_request`. After pushing, end your turn; you will get a follow-up message here when CI fails, merge conflicts arise, review feedback arrives, the merge queue rejects the PR, or it merges.";

const FULL_STOP_GOAL =
  "Fix all review comments, requested changes, failing CI, and merge conflicts, verify/prove the fixes, and leave the PR ready to merge WITHOUT merging it.";
const FULL_SEND_GOAL =
  "Fix everything blocking the PR and get it merged: re-enter the merge queue or merge according to the repo's rules once it is green.";

export interface PromptContext {
  repo: string;
  prNumber: number;
  prUrl: string;
  prTitle?: string;
  headRefName: string;
  baseRefName: string;
  headSha?: string;
  worktreeBranch?: string;
  mode: ActionMode;
  triggers: TriggerEvent[];
  prompts: PromptConfig;
}

function goalLine(mode: ActionMode, prUrl: string, prompts: PromptConfig): string {
  const skill = mode === "full-send" ? prompts.fullSendSkill : prompts.fullStopSkill;
  const goal = mode === "full-send" ? FULL_SEND_GOAL : FULL_STOP_GOAL;
  return skill ? `Follow the \`${skill}\` skill for ${prUrl}. ${goal}` : goal;
}

function finish(lines: Array<string | null>, prompts: PromptConfig): string {
  const body = lines.filter((line): line is string => line !== null).join("\n");
  return prompts.extraInstructions ? `${body}\n\n${prompts.extraInstructions}` : body;
}

function formatTriggerList(triggers: TriggerEvent[]): string {
  return triggers
    .map((t, idx) => {
      const lines = [
        `${idx + 1}. [${t.kind}] (${t.source}) ${t.summary}`,
        t.url ? `   Link: ${t.url}` : null,
        t.details
          ? t.details
              .split("\n")
              .map((l) => `   ${l}`)
              .join("\n")
          : null,
      ].filter(Boolean);
      return lines.join("\n");
    })
    .join("\n\n");
}

function formatBranchPushNote(headRefName: string, worktreeBranch?: string): string {
  if (!worktreeBranch || worktreeBranch === headRefName) {
    return `You are working on PR branch \`${headRefName}\`. Push your commits to \`origin ${headRefName}\` (use \`--force-with-lease\` if rebasing).`;
  }
  return (
    `This worktree is checked out on temporary local branch \`${worktreeBranch}\` based on \`origin/${headRefName}\` ` +
    `(because \`${headRefName}\` already existed locally). Push your commits back to the PR branch using ` +
    `\`git push origin HEAD:${headRefName}\` (or \`git push --force-with-lease origin HEAD:${headRefName}\` if rebasing).`
  );
}

export const DISPATCHER_TITLE_PREFIX: Record<ActionMode, string> = {
  "full-send": "[MQ full-send]",
  "full-stop": "[PR full-stop]",
};

export function buildThreadTitle(ctx: {
  repo: string;
  prNumber: number;
  mode: ActionMode;
  prTitle?: string;
}): string {
  const shortRepo = ctx.repo.split("/")[1] ?? ctx.repo;
  const tag = DISPATCHER_TITLE_PREFIX[ctx.mode];
  const titlePart = ctx.prTitle ? ` ${ctx.prTitle}` : "";
  const full = `${tag} ${shortRepo}#${ctx.prNumber}${titlePart}`;
  return full.length > 110 ? `${full.slice(0, 107)}...` : full;
}

export function buildInitialPrompt(ctx: PromptContext): string {
  const hasMergeConflict = ctx.triggers.some((t) => t.kind === "merge_conflict");
  const header =
    ctx.mode === "full-send"
      ? `full send — PR #${ctx.prNumber} in ${ctx.repo} failed in the merge queue.`
      : `full stop — fix all review feedback, failing CI, and merge conflicts on PR #${ctx.prNumber} in ${ctx.repo}.`;
  const steps =
    ctx.mode === "full-send"
      ? [
          `First fetch \`origin\` and rebase onto the latest \`origin/${ctx.baseRefName}\` and \`origin/${ctx.headRefName}\` as needed.`,
          "Diagnose and fix the merge queue failure, plus any other failing CI checks or unaddressed review comments on this PR.",
          "Prove your fixes locally before pushing, push your changes, and re-enter the merge queue / merge according to repo rules.",
        ]
      : [
          hasMergeConflict
            ? `First fetch \`origin\`, make sure your worktree has the latest \`origin/${ctx.headRefName}\`, and rebase onto (or merge) \`origin/${ctx.baseRefName}\` to resolve all merge conflicts.`
            : `Make sure your worktree has the latest \`origin/${ctx.headRefName}\` before editing.`,
          "Inspect ALL unresolved review comments, PR reviews, failing CI checks, and any merge conflicts on this PR (not only the snippet above), address every real issue, reply/resolve appropriately, and push.",
          "Do NOT merge the PR or add it to a merge queue.",
        ];
  const instructions = [
    goalLine(ctx.mode, ctx.prUrl, ctx.prompts),
    formatBranchPushNote(ctx.headRefName, ctx.worktreeBranch),
    ...steps,
    "Link this PR to the thread (`link_pull_request`) so T3 tracks it.",
    DISPATCHER_RULE,
  ];

  return finish(
    [
      header,
      "",
      `PR: ${ctx.prUrl}`,
      ctx.prTitle ? `Title: ${ctx.prTitle}` : null,
      `Branch: ${ctx.headRefName} -> ${ctx.baseRefName}`,
      ctx.headSha ? `Head SHA: ${ctx.headSha}` : null,
      "",
      ctx.mode === "full-send" ? "## Triggered Events (Merge Queue Failure)" : "## Triggered Events",
      formatTriggerList(ctx.triggers),
      "",
      "## Instructions",
      ...instructions.map((line, idx) => `${idx + 1}. ${line}`),
    ],
    ctx.prompts,
  );
}

export function buildFollowUpPrompt(
  ctx: PromptContext & { escalatedToFullSend: boolean },
): string {
  const hasMergeConflict = ctx.triggers.some((t) => t.kind === "merge_conflict");
  const header = ctx.escalatedToFullSend
    ? `ESCALATION to full send — PR #${ctx.prNumber} (${ctx.prUrl}) hit a merge queue failure. Switch from full stop to full send.`
    : ctx.mode === "full-send"
      ? `New merge queue / PR update on ${ctx.prUrl} (continue full send until merged):`
      : `New feedback / CI failure / merge conflict detected on ${ctx.prUrl} (continue full stop — do not merge):`;
  const actionLine = hasMergeConflict
    ? `Fetch \`origin\`, update from \`origin/${ctx.headRefName}\` if needed, rebase onto (or merge) \`origin/${ctx.baseRefName}\` to resolve the merge conflicts, address any new feedback/CI failures, verify/prove your fixes, and push to \`origin ${ctx.headRefName}\` (use \`--force-with-lease\` if rebasing).`
    : `Fetch the latest \`origin/${ctx.headRefName}\` if needed, address all new feedback/CI failures, verify/prove your fixes, and push to \`origin ${ctx.headRefName}\`.`;

  return finish(
    [
      header,
      "",
      "## New Events",
      formatTriggerList(ctx.triggers),
      "",
      actionLine,
      goalLine(ctx.mode, ctx.prUrl, ctx.prompts),
      DISPATCHER_RULE,
    ],
    ctx.prompts,
  );
}

export function buildResumePrompt(opts: {
  prUrl: string;
  prNumber: number;
  mode: ActionMode;
  prompts: PromptConfig;
}): string {
  return finish(
    [
      `Resume work on PR #${opts.prNumber} (${opts.prUrl}). Your previous turn stopped (load balancing, an interrupt, or a failed run).`,
      "Re-check the PR's current CI, merge conflicts, reviews, and merge queue state, then carry on from where you left off.",
      goalLine(opts.mode, opts.prUrl, opts.prompts),
      "Run heavy test suites one at a time; the host is shared with other agent sessions.",
      DISPATCHER_RULE,
    ],
    opts.prompts,
  );
}

export function buildCleanupPrompt(opts: {
  prUrl: string;
  prNumber: number;
  action: "archive" | "settle";
}): string {
  return [
    `PR #${opts.prNumber} (${opts.prUrl}) has been merged. Automated cleanup:`,
    "1. Do NOT make any code, file, or git changes.",
    "2. If you are watching this PR, call `unwatch_pull_request`.",
    `3. Call \`t3_thread_organize\` with \`{ "action": "${opts.action}" }\` on this thread and finish immediately.`,
  ].join("\n");
}
