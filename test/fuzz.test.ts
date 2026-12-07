import { describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import fc from "fast-check";
import {
  classifySnapshot,
  isMergeQueueBranch,
  isPrIgnored,
  isRepoAllowed,
  parseMergeQueuePrNumber,
  shouldIgnoreComment,
} from "../src/classifier.ts";
import { getDefaultConfig } from "../src/config.ts";
import { parseGitHubRepoFromRemoteUrl } from "../src/repos.ts";
import type { AppConfig, PrSnapshot } from "../src/types.ts";
import { verifyGitHubSignature } from "../src/webhook.ts";

function signBody(body: string | Uint8Array, secret: string): string {
  const hex = createHmac("sha256", secret).update(body).digest("hex");
  return `sha256=${hex}`;
}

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
    number: 1,
    title: "Test PR",
    url: "https://github.com/acme/widgets/pull/1",
    state: "OPEN",
    isDraft: false,
    merged: false,
    headRefName: "feat/test",
    headSha: "deadbeef1234",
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

describe("property-based fuzz tests", () => {
  test("verifyGitHubSignature accepts valid signatures and rejects mutations", () => {
    fc.assert(
      fc.property(
        fc.string(),
        fc.string({ minLength: 1 }),
        fc.string({ minLength: 1 }),
        (body, secret, suffix) => {
          const validSig = signBody(body, secret);
          expect(verifyGitHubSignature(body, validSig, secret)).toBe(true);
          expect(verifyGitHubSignature(Buffer.from(body, "utf8"), validSig, secret)).toBe(true);
          expect(verifyGitHubSignature(`${body}${suffix}`, validSig, secret)).toBe(false);
          expect(verifyGitHubSignature(body, validSig, `${secret}${suffix}`)).toBe(false);
        },
      ),
    );
  });

  test("verifyGitHubSignature never throws on arbitrary headers or empty secrets", () => {
    fc.assert(
      fc.property(
        fc.string(),
        fc.option(fc.string(), { nil: null }),
        fc.string(),
        (body, header, secret) => {
          const result = verifyGitHubSignature(body, header, secret);
          expect(typeof result).toBe("boolean");
          if (!secret || !header || !header.startsWith("sha256=")) {
            expect(result).toBe(false);
          }
        },
      ),
    );
  });

  test("parseGitHubRepoFromRemoteUrl round-trips valid GitHub URLs and safely handles arbitrary strings", () => {
    const slugArb = fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9._-]{0,30}$/);

    fc.assert(
      fc.property(slugArb, slugArb, fc.boolean(), (owner, rawRepo, withGitSuffix) => {
        const repo = rawRepo.endsWith(".git") ? `${rawRepo}x` : rawRepo;
        const suffix = withGitSuffix ? ".git" : "";
        const expected = `${owner}/${repo}`.toLowerCase();

        expect(parseGitHubRepoFromRemoteUrl(`git@github.com:${owner}/${repo}${suffix}`)).toBe(
          expected,
        );
        expect(
          parseGitHubRepoFromRemoteUrl(`ssh://git@github.com/${owner}/${repo}${suffix}`),
        ).toBe(expected);
        expect(parseGitHubRepoFromRemoteUrl(`https://github.com/${owner}/${repo}${suffix}`)).toBe(
          expected,
        );
      }),
    );

    fc.assert(
      fc.property(fc.string(), (arbitraryUrl) => {
        const parsed = parseGitHubRepoFromRemoteUrl(arbitraryUrl);
        if (parsed !== null) {
          expect(parsed).toBe(parsed.toLowerCase());
          expect(parsed.split("/")).toHaveLength(2);
          expect(parsed).not.toMatch(/\s/);
        }
      }),
    );
  });

  test("parseMergeQueuePrNumber extracts PR numbers and agrees with isMergeQueueBranch", () => {
    const baseBranchArb = fc.stringMatching(/^[a-zA-Z0-9._/-]{1,20}$/);
    const hexArb = fc.stringMatching(/^[0-9a-fA-F]{4,40}$/);

    fc.assert(
      fc.property(
        fc.boolean(),
        baseBranchArb,
        fc.integer({ min: 1, max: 1_000_000 }),
        hexArb,
        (withPrefix, baseBranch, prNumber, sha) => {
          const ref = `${withPrefix ? "refs/heads/" : ""}gh-readonly-queue/${baseBranch}/pr-${prNumber}-${sha}`;
          expect(isMergeQueueBranch(ref)).toBe(true);
          expect(parseMergeQueuePrNumber(ref)).toBe(prNumber);
        },
      ),
    );

    fc.assert(
      fc.property(fc.option(fc.string(), { nil: undefined }), (arbitraryRef) => {
        const prNum = parseMergeQueuePrNumber(arbitraryRef);
        if (prNum !== null) {
          expect(isMergeQueueBranch(arbitraryRef)).toBe(true);
          expect(Number.isInteger(prNum)).toBe(true);
          expect(prNum).toBeGreaterThanOrEqual(0);
        }
      }),
    );
  });

  test("shouldIgnoreComment never throws on arbitrary regex patterns and always ignores self", () => {
    fc.assert(
      fc.property(
        fc.string(),
        fc.string(),
        fc.array(fc.string(), { maxLength: 5 }),
        (author, body, patterns) => {
          const config = makeConfig({ ignoreCommentPatterns: patterns });
          const ignored = shouldIgnoreComment(author, body, config);
          expect(typeof ignored).toBe("boolean");
          expect(shouldIgnoreComment("octocat", body, config)).toBe(true);
          expect(shouldIgnoreComment("OCTOCAT[bot]", body, config)).toBe(true);
        },
      ),
    );
  });

  test("isRepoAllowed always enforces excludeRepos over includeRepos case-insensitively", () => {
    const repoArb = fc
      .tuple(
        fc.stringMatching(/^[a-zA-Z0-9_-]{1,15}$/),
        fc.stringMatching(/^[a-zA-Z0-9._-]{1,15}$/),
      )
      .map(([owner, name]) => `${owner}/${name}`);

    fc.assert(
      fc.property(repoArb, (repo) => {
        const lower = repo.toLowerCase();
        const excluded = makeConfig({ includeRepos: [lower], excludeRepos: [lower] });
        expect(isRepoAllowed(repo.toUpperCase(), excluded)).toBe(false);

        const included = makeConfig({ includeRepos: [lower], excludeRepos: [] });
        expect(isRepoAllowed(repo.toUpperCase(), included)).toBe(true);
      }),
    );
  });

  test("classifySnapshot skips drafts, non-OPEN PRs, and other authors without throwing", () => {
    fc.assert(
      fc.property(
        fc.string(),
        fc.string(),
        fc.constantFrom("CLOSED", "MERGED"),
        (title, checkName, closedState) => {
          const config = makeConfig({ includeDrafts: false });

          const closedPr = makeSnapshot({
            title,
            state: closedState,
            failingChecks: [{ name: checkName, conclusion: "failure" }],
          });
          expect(classifySnapshot(closedPr, config)).toEqual([]);

          const draftPr = makeSnapshot({
            title,
            isDraft: true,
            failingChecks: [{ name: checkName, conclusion: "failure" }],
          });
          expect(classifySnapshot(draftPr, config)).toEqual([]);

          const otherAuthorPr = makeSnapshot({
            title,
            author: "someone-else",
            failingChecks: [{ name: checkName, conclusion: "failure" }],
          });
          expect(classifySnapshot(otherAuthorPr, config)).toEqual([]);
        },
      ),
    );
  });

  test("isPrIgnored matches full, short, and URL entries case-insensitively without throwing", () => {
    const ownerArb = fc.stringMatching(/^[a-zA-Z0-9_-]{1,15}$/);
    const nameArb = fc.stringMatching(/^[a-zA-Z0-9._-]{1,15}$/);

    fc.assert(
      fc.property(
        ownerArb,
        nameArb,
        fc.integer({ min: 1, max: 1_000_000 }),
        fc.array(fc.string(), { maxLength: 5 }),
        (owner, name, prNumber, noise) => {
          const repo = `${owner}/${name}`;
          expect(
            isPrIgnored(repo, prNumber, makeConfig({ ignorePrs: [...noise, `${repo.toUpperCase()}#${prNumber}`] })),
          ).toBe(true);
          expect(
            isPrIgnored(repo, prNumber, makeConfig({ ignorePrs: [...noise, `${name.toUpperCase()}#${prNumber}`] })),
          ).toBe(true);
          expect(
            isPrIgnored(
              repo,
              prNumber,
              makeConfig({ ignorePrs: [...noise, `https://github.com/${repo}/pull/${prNumber}`] }),
            ),
          ).toBe(true);
          expect(
            isPrIgnored(repo, prNumber + 1, makeConfig({ ignorePrs: [`${repo}#${prNumber}`] })),
          ).toBe(false);
        },
      ),
    );
  });
});
