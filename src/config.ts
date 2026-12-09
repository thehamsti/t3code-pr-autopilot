import { existsSync, readFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join, resolve } from "node:path";
import {
  type AppConfig,
  type EnvironmentConfig,
  type ModelProfile,
  type ModelSelectionStrategy,
  type SessionCleanupMode,
  normalizeIgnorePrEntry,
} from "./types.ts";

export const DEFAULT_MODELS: ModelProfile[] = [
  {
    name: "gemini-4-neon-high",
    provider: "antigravity",
    model: "gemini-4-neon",
    options: { thought_level: "high" },
  },
  {
    name: "opus-5.5-medium",
    provider: "claudeAgent",
    model: "claude-opus-5-5",
    options: { effort: "medium" },
  },
  {
    name: "gpt-6.2-sol-high",
    provider: "codex",
    model: "gpt-6.2-sol",
    options: { reasoningEffort: "high" },
  },
];

export function expandHome(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return join(homedir(), p.slice(2));
  return p;
}

function normalizeEnvironment(env: EnvironmentConfig): EnvironmentConfig {
  const expand = (p: string) => (env.ssh ? p : expandHome(p));
  const repoMap: Record<string, string> = {};
  for (const [repo, dir] of Object.entries(env.repoMap ?? {})) {
    repoMap[repo.toLowerCase()] = env.ssh ? dir : resolve(expandHome(dir));
  }
  return {
    ...env,
    t3BaseDir: expand(env.t3BaseDir),
    scanDirs: env.scanDirs.map(expand),
    scanMaxDepth: env.scanMaxDepth ?? 3,
    maxSessions: env.maxSessions ?? 3,
    repoMap,
  };
}

export function getDefaultConfig(): AppConfig {
  const home = homedir();
  const stateHome = process.env.XDG_STATE_HOME || join(home, ".local", "state");
  return {
    githubUser: "",
    host: "127.0.0.1",
    port: 8797,
    webhookSecret: "",
    allowUnsignedWebhooks: false,
    pollIntervalSeconds: 600,
    maxOpenPrs: 0,
    debounceMs: 15_000,
    prCooldownSeconds: 120,
    includeDrafts: false,
    includeRepos: [],
    excludeRepos: [],
    ignorePrs: [],
    ignoreAuthors: [
      "github-actions",
      "dependabot",
      "renovate",
      "vercel",
      "netlify",
      "codecov",
      "changeset-bot",
      "linear",
    ],
    ignoreCommentPatterns: [],
    environments: [
      {
        name: hostname(),
        t3BaseDir: process.env.T3CODE_HOME || join(home, ".t3"),
        scanDirs: ["code", "projects", "src", "work", "proj", ".t3/projects"].map((d) => join(home, d)),
        scanMaxDepth: 3,
        repoMap: {},
        maxSessions: 3,
      },
    ],
    overloadCpuBusy: 0.85,
    minMemAvailableRatio: 0.15,
    schedulerIntervalSeconds: 20,
    prompts: { fullStopSkill: null, fullSendSkill: null, extraInstructions: "" },
    models: DEFAULT_MODELS,
    modelSelectionStrategy: "round-robin",
    reuseSessionPerPr: true,
    cleanupOnMerged: true,
    cleanupOnClosedUnmerged: false,
    sessionCleanupMode: "archive",
    cleanupWaitSeconds: 45,
    deleteLocalWorktreeBranch: true,
    stateDbPath: join(stateHome, "t3code-pr-autopilot", "state.db"),
    dryRun: false,
    adminToken: "",
    stalledReviewMinutes: 0,
  };
}

function parseBool(v: string | undefined): boolean | undefined {
  if (v === undefined) return undefined;
  const s = v.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(s)) return true;
  if (["0", "false", "no", "off"].includes(s)) return false;
  return undefined;
}

function parseIntOpt(v: string | undefined): number | undefined {
  if (v === undefined || v.trim() === "") return undefined;
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? n : undefined;
}

function parseCsv(v: string | undefined): string[] | undefined {
  if (v === undefined) return undefined;
  return v
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

export interface LoadConfigOptions {
  configPath?: string;
  overrides?: Partial<AppConfig>;
}

export function loadConfig(opts: LoadConfigOptions = {}): AppConfig {
  const config = getDefaultConfig();

  const candidatePaths = [
    opts.configPath,
    process.env.T3CODE_PR_AUTOPILOT_CONFIG,
    resolve(process.cwd(), "config.local.json"),
    resolve(process.cwd(), "config.json"),
    join(homedir(), ".config", "t3code-pr-autopilot", "config.json"),
  ].filter((p): p is string => Boolean(p));

  let loadedFrom: string | undefined;
  for (const p of candidatePaths) {
    const expanded = expandHome(p);
    if (existsSync(expanded)) {
      const raw = readFileSync(expanded, "utf8");
      const parsed = JSON.parse(raw) as Partial<AppConfig>;
      Object.assign(config, parsed);
      loadedFrom = expanded;
      break;
    } else if (opts.configPath && p === opts.configPath) {
      throw new Error(`Config file not found: ${expanded}`);
    }
  }

  // Env overrides
  const env = process.env;
  if (env.GITHUB_USER) config.githubUser = env.GITHUB_USER.trim();
  if (env.WEBHOOK_HOST) config.host = env.WEBHOOK_HOST.trim();
  const envPort = parseIntOpt(env.WEBHOOK_PORT ?? env.PORT);
  if (envPort !== undefined) config.port = envPort;
  if (env.GITHUB_WEBHOOK_SECRET !== undefined) config.webhookSecret = env.GITHUB_WEBHOOK_SECRET;
  const allowUnsigned = parseBool(env.ALLOW_UNSIGNED_WEBHOOKS);
  if (allowUnsigned !== undefined) config.allowUnsignedWebhooks = allowUnsigned;
  const pollSec = parseIntOpt(env.POLL_INTERVAL_SECONDS);
  if (pollSec !== undefined) config.pollIntervalSeconds = pollSec;
  const maxOpenPrs = parseIntOpt(env.MAX_OPEN_PRS);
  if (maxOpenPrs !== undefined) config.maxOpenPrs = maxOpenPrs;
  const debounceMs = parseIntOpt(env.DEBOUNCE_MS);
  if (debounceMs !== undefined) config.debounceMs = debounceMs;
  const cooldownSec = parseIntOpt(env.PR_COOLDOWN_SECONDS);
  if (cooldownSec !== undefined) config.prCooldownSeconds = cooldownSec;
  const includeDrafts = parseBool(env.INCLUDE_DRAFTS);
  if (includeDrafts !== undefined) config.includeDrafts = includeDrafts;
  const includeRepos = parseCsv(env.INCLUDE_REPOS);
  if (includeRepos !== undefined) config.includeRepos = includeRepos;
  const excludeRepos = parseCsv(env.EXCLUDE_REPOS);
  if (excludeRepos !== undefined) config.excludeRepos = excludeRepos;
  const ignorePrs = parseCsv(env.IGNORE_PRS);
  if (ignorePrs !== undefined) config.ignorePrs = ignorePrs;
  const ignoreAuthors = parseCsv(env.IGNORE_AUTHORS);
  if (ignoreAuthors !== undefined) config.ignoreAuthors = ignoreAuthors;
  if (env.MODEL_SELECTION_STRATEGY) {
    config.modelSelectionStrategy = env.MODEL_SELECTION_STRATEGY as ModelSelectionStrategy;
  }
  const reuse = parseBool(env.REUSE_SESSION_PER_PR);
  if (reuse !== undefined) config.reuseSessionPerPr = reuse;
  const cleanupMerged = parseBool(env.CLEANUP_ON_MERGED);
  if (cleanupMerged !== undefined) config.cleanupOnMerged = cleanupMerged;
  const cleanupClosed = parseBool(env.CLEANUP_ON_CLOSED_UNMERGED);
  if (cleanupClosed !== undefined) config.cleanupOnClosedUnmerged = cleanupClosed;
  if (env.SESSION_CLEANUP_MODE) {
    config.sessionCleanupMode = env.SESSION_CLEANUP_MODE as SessionCleanupMode;
  }
  if (env.STATE_DB_PATH) config.stateDbPath = env.STATE_DB_PATH;
  const dryRun = parseBool(env.DRY_RUN);
  if (dryRun !== undefined) config.dryRun = dryRun;
  if (env.ADMIN_TOKEN) config.adminToken = env.ADMIN_TOKEN;
  const stalledMin = parseIntOpt(env.STALLED_REVIEW_MINUTES);
  if (stalledMin !== undefined) config.stalledReviewMinutes = stalledMin;

  // Explicit CLI overrides win over everything
  if (opts.overrides) {
    for (const [k, v] of Object.entries(opts.overrides)) {
      if (v !== undefined) {
        (config as unknown as Record<string, unknown>)[k] = v;
      }
    }
  }

  // Normalize paths & repo names
  config.stateDbPath = expandHome(config.stateDbPath);
  config.environments = config.environments.map(normalizeEnvironment);
  config.includeRepos = config.includeRepos.map((r) => r.toLowerCase());
  config.excludeRepos = config.excludeRepos.map((r) => r.toLowerCase());
  config.ignorePrs = config.ignorePrs.map(normalizeIgnorePrEntry).filter(Boolean);
  config.ignoreAuthors = config.ignoreAuthors.map((a) => a.toLowerCase());

  if (!Array.isArray(config.models) || config.models.length === 0) {
    throw new Error("Config must define at least one model profile in `models`.");
  }

  if (loadedFrom) {
    // attach non-enumerable metadata if useful, or just return clean config
  }

  return config;
}
