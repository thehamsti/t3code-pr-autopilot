#!/usr/bin/env bun
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { loadConfig } from "./config.ts";
import { execOrThrow } from "./exec.ts";
import { GhCliGitHubClient } from "./github.ts";
import { log } from "./logger.ts";
import { Orchestrator } from "./orchestrator.ts";
import { buildEnvironments } from "./environments.ts";
import { StateStore } from "./state.ts";
import type { AppConfig, ModelSelectionStrategy, UpdateChannel } from "./types.ts";
import { makePrKey } from "./types.ts";
import packageJson from "../package.json";
import { selfUpdate } from "./update.ts";
import { startWebhookServer } from "./webhook.ts";

const WEBHOOK_EVENTS = [
  "pull_request",
  "pull_request_review",
  "pull_request_review_comment",
  "issue_comment",
  "check_run",
  "check_suite",
  "workflow_run",
  "status",
  "merge_group",
];

function printHelp(): void {
  console.log(`t3code-pr-autopilot — Automated GitHub PR watcher & T3 Code session dispatcher

USAGE
  bun run src/cli.ts <command> [options]

COMMANDS
  start            Start webhook HTTP server + periodic PR reconciliation poller (default)
  poll             Run a single PR reconciliation + merge cleanup pass and exit
  status           Show tracked T3 sessions from local state DB
  repos            List discovered local git repositories mapped to owner/repo
  cleanup          Clean up merged PR sessions/worktrees (or --pr owner/repo#num to force one)
  requeue          Queue a resume message for tracked sessions (--pr owner/repo#1,owner/repo#2)
  install-service  Write systemd user units for this checkout, plus an optional auto-update timer (Linux)
                   --channel release (default: latest vX.Y.Z tag) | branch (tip of the checked-out branch)
  self-update      Move to the newest --channel revision after verifying it (install, typecheck, test),
                   then optionally --restart <unit>
  version          Print the version (also -v / --version)
  setup-webhook    Register a GitHub webhook via \`gh api\` with all required PR/CI/MQ events
  print-config     Print effective merged configuration (secrets redacted)

COMMON OPTIONS
  --config <path>               Path to JSON config file
  --dry-run                     Log actions without creating/messaging T3 threads or removing worktrees
  --user <login>                GitHub username to watch (defaults to \`gh api user\`)
  --port <n>                    Webhook server port (default: 8797)
  --host <addr>                 Webhook server host (default: 127.0.0.1)
  --poll-interval <sec>         Periodic poll interval in seconds (default: 600)
  --max-prs <n>                 Max most-recently-updated open PRs per poll (default: 0 = all)
  --allow-unsigned-webhooks     Accept webhooks without X-Hub-Signature-256 (local dev only)
  --include-drafts              Also act on draft PRs
  --strategy <mode>             Model selection: round-robin | random | ordered
  --no-poll                     Disable periodic poller in \`start\` mode (webhook-only)
  -h, --help                    Show this help message

SETUP-WEBHOOK OPTIONS
  --repo <owner/repo,...>       Target repositories, comma-separated (mutually exclusive with --org)
  --org <org>                   Target organization (mutually exclusive with --repo)
  --url <https://...>           Public HTTPS webhook URL (e.g. https://<host>/webhook)
  --secret <secret>             Webhook secret (defaults to GITHUB_WEBHOOK_SECRET / config)

CLEANUP OPTIONS
  --pr <owner/repo#number>      Force-clean a specific tracked PR session & worktree
`);
}

async function resolveConfigWithUser(
  values: Record<string, string | boolean | undefined>,
  github: GhCliGitHubClient,
): Promise<AppConfig> {
  const overrides: Partial<AppConfig> = {};
  if (typeof values.user === "string") overrides.githubUser = values.user;
  if (typeof values.host === "string") overrides.host = values.host;
  if (typeof values.port === "string") overrides.port = Number.parseInt(values.port, 10);
  if (typeof values["poll-interval"] === "string") {
    overrides.pollIntervalSeconds = Number.parseInt(values["poll-interval"], 10);
  }
  if (typeof values["max-prs"] === "string") {
    overrides.maxOpenPrs = Number.parseInt(values["max-prs"], 10);
  }
  if (values["dry-run"] === true) overrides.dryRun = true;
  if (values["allow-unsigned-webhooks"] === true) overrides.allowUnsignedWebhooks = true;
  if (values["include-drafts"] === true) overrides.includeDrafts = true;
  if (typeof values.strategy === "string") {
    overrides.modelSelectionStrategy = values.strategy as ModelSelectionStrategy;
  }

  const config = loadConfig({
    configPath: typeof values.config === "string" ? values.config : undefined,
    overrides,
  });

  if (!config.githubUser) {
    config.githubUser = await github.resolveCurrentUser();
    log.info("Resolved GitHub user via gh CLI", { githubUser: config.githubUser });
  }

  return config;
}

async function runSetupWebhook(
  config: AppConfig,
  values: Record<string, string | boolean | undefined>,
): Promise<void> {
  const repos =
    typeof values.repo === "string"
      ? values.repo.split(",").map((r) => r.trim()).filter(Boolean)
      : [];
  const org = typeof values.org === "string" ? values.org : undefined;
  const url = typeof values.url === "string" ? values.url : undefined;
  const secret =
    typeof values.secret === "string" ? values.secret : config.webhookSecret;

  if (!url) {
    throw new Error("`setup-webhook` requires --url <https://.../webhook>");
  }
  if ((repos.length === 0 && !org) || (repos.length > 0 && org)) {
    throw new Error("`setup-webhook` requires exactly one of --repo <owner/repo[,owner/repo...]> or --org <org>");
  }

  const endpoints = org ? [`orgs/${org}/hooks`] : repos.map((r) => `repos/${r}/hooks`);
  const body = {
    name: "web",
    active: true,
    events: WEBHOOK_EVENTS,
    config: {
      url,
      content_type: "json",
      insecure_ssl: "0",
      ...(secret ? { secret } : {}),
    },
  };

  for (const endpoint of endpoints) {
    const existing = await execOrThrow(["gh", "api", "--paginate", endpoint], { timeoutMs: 20_000 });
    const hooks = JSON.parse(existing.stdout) as Array<{ id: number; config?: { url?: string } }>;
    const match = hooks.find((h) => h.config?.url === url);
    const method = match ? "PATCH" : "POST";
    const target = match ? `${endpoint}/${match.id}` : endpoint;

    if (config.dryRun) {
      console.log(`[DRY RUN] Would ${method} ${target}`);
      continue;
    }

    const { stdout } = await execOrThrow(
      ["gh", "api", "--method", method, target, "--input", "-"],
      { stdin: JSON.stringify(body), timeoutMs: 20_000 },
    );
    const hook = JSON.parse(stdout);
    console.log(`${match ? "Updated" : "Created"} webhook id=${hook.id} on ${endpoint}`);
  }
  console.log(`URL: ${url}`);
  console.log(`Events: ${WEBHOOK_EVENTS.join(", ")}`);
}

export function resolveServicePaths(opts: {
  homeDir?: string;
  env?: Record<string, string | undefined>;
  which?: (bin: string) => string | null;
  exists?: (path: string) => boolean;
  execPath?: string;
} = {}): { bunPath: string; pathDirs: string[] } {
  const home = opts.homeDir ?? homedir();
  const env = opts.env ?? process.env;
  const which = opts.which ?? ((bin: string) => Bun.which(bin));
  const exists = opts.exists ?? existsSync;
  const execPath = opts.execPath ?? process.execPath;

  const miseDataDir = env.MISE_DATA_DIR || join(env.XDG_DATA_HOME || join(home, ".local", "share"), "mise");
  const miseShimsDir = join(miseDataDir, "shims");
  const miseInstallsPrefix = `${join(miseDataDir, "installs")}/`;
  const localBinDir = join(home, ".local", "bin");
  const hasMiseShims = exists(miseShimsDir);

  const isEphemeralMisePath = (p: string): boolean =>
    p.startsWith(miseInstallsPrefix) || /(?:^|\/)mise\/installs\//.test(p);

  const resolvedBun = which("bun");
  const bunShim = join(miseShimsDir, "bun");
  const bunPath =
    hasMiseShims && exists(bunShim) && (!resolvedBun || isEphemeralMisePath(resolvedBun))
      ? bunShim
      : (resolvedBun ?? execPath);

  const dirs: string[] = [];
  if (hasMiseShims) dirs.push(miseShimsDir);
  if (exists(localBinDir)) dirs.push(localBinDir);

  for (const bin of ["bun", "gh", "t3", "git", "ssh", "sqlite3"]) {
    const resolved = which(bin);
    if (!resolved) continue;
    if (hasMiseShims && isEphemeralMisePath(resolved) && exists(join(miseShimsDir, bin))) {
      continue;
    }
    dirs.push(dirname(resolved));
  }

  if (!isEphemeralMisePath(execPath) || !hasMiseShims || !exists(bunShim)) {
    dirs.push(dirname(execPath));
  }

  dirs.push("/usr/local/bin", "/usr/bin", "/bin");
  return { bunPath, pathDirs: [...new Set(dirs)] };
}

export function renderSystemdUnit(opts: {
  workingDirectory: string;
  bunPath: string;
  pathDirs: string[];
  configPath?: string;
}): string {
  const configArg = opts.configPath ? ` --config ${resolve(opts.configPath)}` : "";
  return `[Unit]
Description=t3code-pr-autopilot: dispatch T3 Code agents for PR feedback, CI and merge queue failures
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=${opts.workingDirectory}
Environment=PATH=${opts.pathDirs.join(":")}
Environment=LOG_LEVEL=info
ExecStart=${opts.bunPath} run ${join(opts.workingDirectory, "src", "cli.ts")} start${configArg}
Restart=on-failure
RestartSec=10
TimeoutStopSec=15
Nice=5
MemoryHigh=512M
SyslogIdentifier=${SERVICE_NAME}

[Install]
WantedBy=default.target
`;
}

export function renderUpdateUnits(opts: {
  workingDirectory: string;
  bunPath: string;
  pathDirs: string[];
  intervalMinutes: number;
  channel: UpdateChannel;
}): { service: string; timer: string } {
  return {
    service: `[Unit]
Description=t3code-pr-autopilot: pull, verify and deploy new commits

[Service]
Type=oneshot
WorkingDirectory=${opts.workingDirectory}
Environment=PATH=${opts.pathDirs.join(":")}
ExecStart=${opts.bunPath} run ${join(opts.workingDirectory, "src", "cli.ts")} self-update --channel ${opts.channel} --restart ${SERVICE_NAME}
Nice=10
SyslogIdentifier=${SERVICE_NAME}-update
`,
    timer: `[Unit]
Description=Check for t3code-pr-autopilot updates every ${opts.intervalMinutes} minutes

[Timer]
OnBootSec=5min
OnUnitActiveSec=${opts.intervalMinutes}min
Persistent=true

[Install]
WantedBy=timers.target
`,
  };
}

const SERVICE_NAME = "t3code-pr-autopilot";
const UPDATE_INTERVAL_MINUTES = 15;

export function parseUpdateChannel(value: string | boolean | undefined): UpdateChannel {
  if (value === undefined || value === "release") return "release";
  if (value === "branch") return "branch";
  throw new Error(`Unknown update channel ${String(value)}; use "release" or "branch"`);
}

function installSystemdService(configPath: string | undefined, channel: UpdateChannel): void {
  const missing = ["gh", "t3", "git"].filter((bin) => !Bun.which(bin));
  if (missing.length > 0) {
    throw new Error(`install-service needs ${missing.join(", ")} on PATH`);
  }
  const { bunPath, pathDirs } = resolveServicePaths();
  const unitDir = join(homedir(), ".config", "systemd", "user");
  const unitPath = join(unitDir, "t3code-pr-autopilot.service");
  mkdirSync(unitDir, { recursive: true });
  rmSync(unitPath, { force: true });
  const workingDirectory = resolve(import.meta.dir, "..");
  writeFileSync(unitPath, renderSystemdUnit({ workingDirectory, bunPath, pathDirs, configPath }));
  const update = renderUpdateUnits({
    workingDirectory,
    bunPath,
    pathDirs,
    intervalMinutes: UPDATE_INTERVAL_MINUTES,
    channel,
  });
  const updateServicePath = join(unitDir, `${SERVICE_NAME}-update.service`);
  const updateTimerPath = join(unitDir, `${SERVICE_NAME}-update.timer`);
  writeFileSync(updateServicePath, update.service);
  writeFileSync(updateTimerPath, update.timer);
  console.log(`Wrote ${unitPath}`);
  console.log(`Wrote ${updateServicePath}`);
  console.log(`Wrote ${updateTimerPath}`);
  console.log("Enable them with:");
  console.log("  systemctl --user daemon-reload");
  console.log("  systemctl --user enable --now t3code-pr-autopilot");
  console.log("  systemctl --user enable --now t3code-pr-autopilot-update.timer   # optional auto-update");
  console.log("  loginctl enable-linger \"$USER\"   # keep it running while logged out");
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    args: Bun.argv.slice(2),
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      config: { type: "string" },
      "dry-run": { type: "boolean" },
      user: { type: "string" },
      host: { type: "string" },
      port: { type: "string" },
      "poll-interval": { type: "string" },
      "max-prs": { type: "string" },
      "allow-unsigned-webhooks": { type: "boolean" },
      "include-drafts": { type: "boolean" },
      strategy: { type: "string" },
      "no-poll": { type: "boolean" },
      restart: { type: "string" },
      channel: { type: "string" },
      version: { type: "boolean", short: "v" },
      repo: { type: "string" },
      org: { type: "string" },
      url: { type: "string" },
      secret: { type: "string" },
      pr: { type: "string" },
    },
  });

  const command = positionals[0] ?? "start";
  if (values.version || command === "version") {
    console.log(packageJson.version);
    return;
  }

  if (values.help || command === "help") {
    printHelp();
    return;
  }

  const github = new GhCliGitHubClient();

  if (command === "install-service") {
    installSystemdService(
      typeof values.config === "string" ? values.config : undefined,
      parseUpdateChannel(values.channel),
    );
    return;
  }

  if (command === "self-update") {
    const restart = typeof values.restart === "string" ? values.restart : null;
    const result = await selfUpdate(
      resolve(import.meta.dir, ".."),
      parseUpdateChannel(values.channel),
      restart,
    );
    console.log(JSON.stringify(result));
    return;
  }

  if (command === "repos") {
    const config = loadConfig({
      configPath: typeof values.config === "string" ? values.config : undefined,
    });
    for (const env of buildEnvironments(config.environments)) {
      const [health, repoMap] = await Promise.all([env.probeHealth(), env.listRepos()]);
      console.log(
        `== ${env.name} (reachable=${health.reachable}, cpu busy=${health.cpuBusy.toFixed(2)}, mem free=${health.memAvailableRatio.toFixed(2)}, maxSessions=${env.maxSessions})`,
      );
      for (const [repo, path] of [...repoMap].sort(([a], [b]) => a.localeCompare(b))) {
        console.log(`  ${repo.padEnd(42)} -> ${path}`);
      }
      console.log(`  Total: ${repoMap.size}\n`);
    }
    return;
  }

  if (command === "print-config") {
    const config = await resolveConfigWithUser(values, github);
    const redacted = {
      ...config,
      webhookSecret: config.webhookSecret ? "<redacted>" : "",
      adminToken: config.adminToken ? "<redacted>" : "",
    };
    console.log(JSON.stringify(redacted, null, 2));
    return;
  }

  if (command === "status") {
    const config = loadConfig({
      configPath: typeof values.config === "string" ? values.config : undefined,
    });
    const state = new StateStore(config.stateDbPath);
    try {
      const sessions = state.listAllSessions(50);
      const lastPollAt = state.getMeta("last_poll_at");
      console.log(`State DB: ${config.stateDbPath}`);
      console.log(`Last poll: ${lastPollAt ?? "never"}`);
      console.log(`Tracked sessions: ${sessions.length}\n`);
      for (const s of sessions) {
        console.log(
          `[${s.status}] ${s.prKey} @${s.environment} (${s.mode}, ${s.modelProfile}) thread=${s.threadId} worktree=${s.worktreePath ?? "none"} updated=${s.updatedAt}`,
        );
      }
      const jobs = state.listJobs();
      console.log(`\nQueued jobs: ${jobs.length}`);
      for (const j of jobs) {
        console.log(
          `  ${j.prKey} (${j.kind}, ${j.mode}, ${j.triggers.length} triggers) notBefore=${j.notBefore}${j.deferReason ? ` reason="${j.deferReason}"` : ""}`,
        );
      }
    } finally {
      state.close();
    }
    return;
  }

  const config = await resolveConfigWithUser(values, github);

  if (command === "setup-webhook") {
    await runSetupWebhook(config, values);
    return;
  }

  const state = new StateStore(config.dryRun ? ":memory:" : config.stateDbPath);
  const orchestrator = new Orchestrator(
    config,
    state,
    github,
    buildEnvironments(config.environments),
  );

  if (command === "requeue") {
    try {
      const prKeys = typeof values.pr === "string" ? values.pr.split(",").map((k) => k.trim()) : [];
      if (prKeys.length === 0) throw new Error("`requeue` requires --pr owner/repo#1[,owner/repo#2...]");
      for (const raw of prKeys) {
        const match = raw.match(/^([^#]+)#(\d+)$/);
        if (!match?.[1] || !match[2]) throw new Error(`Expected owner/repo#123, got ${raw}`);
        const session = state.getActiveSession(makePrKey(match[1], Number.parseInt(match[2], 10)));
        if (!session) {
          console.log(`No active session for ${raw}`);
          continue;
        }
        orchestrator.enqueueResume(session, "manual requeue", 0, true);
        console.log(`Queued resume for ${session.prKey} @${session.environment}`);
      }
    } finally {
      orchestrator.stop();
      state.close();
    }
    return;
  }

  if (command === "poll") {
    try {
      const summary = await orchestrator.runPollCycle();
      console.log(JSON.stringify(summary, null, 2));
    } finally {
      orchestrator.stop();
      state.close();
    }
    return;
  }

  if (command === "cleanup") {
    try {
      if (typeof values.pr === "string") {
        const match = values.pr.match(/^([^#]+)#(\d+)$/);
        if (!match?.[1] || !match?.[2]) {
          throw new Error("Expected --pr format: owner/repo#123");
        }
        const prKey = makePrKey(match[1], Number.parseInt(match[2], 10));
        const session = state.getActiveSession(prKey);
        if (!session) {
          console.log(`No active tracked session for ${prKey}`);
          return;
        }
        await orchestrator.handlePrClosed({
          repo: session.repo,
          prNumber: session.prNumber,
          prUrl: session.prUrl,
          merged: true,
          headRefName: session.headRefName,
          source: "poll",
        });
        console.log(`Cleanup completed for ${prKey}`);
      } else {
        const active = state.listActiveSessions();
        let cleaned = 0;
        for (const session of active) {
          const live = await github.fetchPullRequest(session.repo, session.prNumber);
          if (live && (live.merged || live.state === "MERGED" || live.state === "CLOSED")) {
            const didClean = await orchestrator.handlePrClosed({
              repo: session.repo,
              prNumber: session.prNumber,
              prUrl: session.prUrl,
              merged: live.merged || live.state === "MERGED",
              headRefName: live.headRefName,
              source: "poll",
            });
            if (didClean) cleaned++;
          }
        }
        console.log(`Checked ${active.length} active sessions; cleaned up ${cleaned}.`);
      }
    } finally {
      orchestrator.stop();
      state.close();
    }
    return;
  }

  if (command === "start") {
    const server = startWebhookServer(config, state, {
      onWebhook: (eventName, deliveryId, payload) =>
        orchestrator.handleWebhook(eventName, deliveryId, payload),
      onManualPoll: async () => {
        await orchestrator.runPollCycle();
      },
      getStatus: () => orchestrator.getStatus(),
    });

    if (values["no-poll"]) {
      orchestrator.startScheduler();
    } else {
      orchestrator.startPollingLoop();
    }

    const shutdown = (signal: string) => {
      log.info("Shutting down", { signal });
      orchestrator.stop();
      server.stop(true);
      state.close();
      process.exit(0);
    };

    process.on("SIGINT", () => shutdown("SIGINT"));
    process.on("SIGTERM", () => shutdown("SIGTERM"));
    return;
  }

  throw new Error(`Unknown command: ${command}. Run with --help for usage.`);
}

if (import.meta.main) main().catch((err) => {
  log.error("Fatal error", {
    error: err instanceof Error ? err.message : String(err),
  });
  process.exit(1);
});
