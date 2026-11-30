import { basename } from "node:path";
import { execCommand, type ExecOptions, type ExecResult } from "./exec.ts";
import { log } from "./logger.ts";
import { parseGitHubRepoFromRemoteUrl } from "./repos.ts";
import { CliT3Client, type T3Client } from "./t3.ts";
import type { EnvironmentConfig } from "./types.ts";

export type Runner = (argv: string[], opts?: ExecOptions) => Promise<ExecResult>;

export interface HostHealth {
  reachable: boolean;
  cpus: number;
  cpuBusy: number;
  memAvailableRatio: number;
}

export interface ExecutionEnvironment {
  readonly name: string;
  readonly maxSessions: number;
  readonly t3: T3Client;
  probeHealth(): Promise<HostHealth>;
  listRunningThreadIds(): Promise<string[] | null>;
  resolveRepoPath(repo: string): Promise<string | null>;
  listRepos(): Promise<Map<string, string>>;
}

const REMOTE_PATH_PREFIX =
  "$HOME/.local/bin:$HOME/.local/share/mise/shims:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin";

export function shellQuote(arg: string): string {
  return `'${arg.replaceAll("'", `'"'"'`)}'`;
}

export function sshRunner(host: string, remotePath = REMOTE_PATH_PREFIX): Runner {
  return (argv, opts = {}) =>
    execCommand(
      [
        "ssh",
        "-o",
        "BatchMode=yes",
        "-o",
        "ConnectTimeout=10",
        "-o",
        "ServerAliveInterval=15",
        "-o",
        "ControlMaster=auto",
        "-o",
        "ControlPath=~/.ssh/t3pa-%C",
        "-o",
        "ControlPersist=10m",
        host,
        `PATH="${remotePath}:$PATH" exec ${argv.map(shellQuote).join(" ")}`,
      ],
      { ...opts, timeoutMs: (opts.timeoutMs ?? 60_000) + 15_000 },
    );
}

export const localRunner: Runner = (argv, opts) => execCommand(argv, opts);

const HEALTH_SCRIPT = `
if [ "$(uname)" = Darwin ]; then
  echo "cpus $(sysctl -n hw.ncpu)"
  top -l 2 -s 1 -n 0 | awk '/CPU usage/{line=$0} END{n=split(line,a," "); for(i=1;i<=n;i++) if (a[i] ~ /idle/) {gsub("%","",a[i-1]); print "cpubusy", 1-a[i-1]/100}}'
  memory_pressure -Q 2>/dev/null | awk -F': ' '/free percentage/{gsub("%","",$2); print "memfree", $2/100}'
else
  echo "cpus $(nproc)"
  read -r _ u1 n1 s1 i1 w1 q1 sq1 st1 _ < /proc/stat; sleep 1
  read -r _ u2 n2 s2 i2 w2 q2 sq2 st2 _ < /proc/stat
  awk -v b=$(( (u2+n2+s2+q2+sq2+st2) - (u1+n1+s1+q1+sq1+st1) )) -v i=$(( (i2+w2) - (i1+w1) )) 'BEGIN{print "cpubusy", ((b+i)>0 ? b/(b+i) : 0)}'
  awk '/MemTotal/{t=$2}/MemAvailable/{a=$2}END{print "memfree", a/t}' /proc/meminfo
fi
`;

export function parseHealthOutput(stdout: string): HostHealth {
  const values = new Map<string, number>();
  for (const line of stdout.split("\n")) {
    const [key, raw] = line.trim().split(/\s+/);
    if (key && raw !== undefined) values.set(key, Number.parseFloat(raw));
  }
  const cpus = values.get("cpus") ?? Number.NaN;
  const cpuBusy = values.get("cpubusy") ?? Number.NaN;
  const memfree = values.get("memfree") ?? Number.NaN;
  if (![cpus, cpuBusy, memfree].every(Number.isFinite) || cpus <= 0) {
    return { reachable: false, cpus: 0, cpuBusy: 1, memAvailableRatio: 0 };
  }
  return { reachable: true, cpus, cpuBusy, memAvailableRatio: memfree };
}

const REPO_SCAN_SCRIPT = `
depth="$1"; shift
for d in "$@"; do
  [ -d "$d" ] || continue
  find "$d" -maxdepth "$depth" \\( -name node_modules -o -name .next -o -name target -o -name worktrees \\) -prune -o -type d -name .git -print -prune 2>/dev/null
done | while read -r g; do
  r="\${g%/.git}"
  u="$(git -C "$r" config --get remote.origin.url 2>/dev/null)"
  [ -n "$u" ] && printf '%s\\t%s\\n' "$u" "$r"
done
`;

export function parseRepoScan(
  stdout: string,
  explicitMap: Record<string, string>,
): Map<string, string> {
  const found = new Map<string, string>();
  for (const line of stdout.split("\n")) {
    const [url, path] = line.split("\t");
    if (!url || !path) continue;
    const repo = parseGitHubRepoFromRemoteUrl(url);
    if (!repo) continue;
    const repoName = repo.split("/")[1]!;
    const current = found.get(repo);
    const isCanonical = basename(path).toLowerCase() === repoName;
    if (!current || (isCanonical && basename(current).toLowerCase() !== repoName)) {
      found.set(repo, path);
    }
  }
  for (const [repo, path] of Object.entries(explicitMap)) {
    found.set(repo.toLowerCase(), path);
  }
  return found;
}

const RUNNING_THREADS_QUERY =
  "SELECT thread_id FROM orchestration_v2_projection_runs WHERE status = 'running' AND completed_at IS NULL";

const REPO_CACHE_MS = 10 * 60_000;

export class ShellEnvironment implements ExecutionEnvironment {
  readonly name: string;
  readonly maxSessions: number;
  readonly t3: T3Client;
  private repoCache: { at: number; map: Map<string, string> } | null = null;

  constructor(
    private readonly config: EnvironmentConfig,
    private readonly run: Runner,
  ) {
    this.name = config.name;
    this.maxSessions = config.maxSessions;
    this.t3 = new CliT3Client(run, config.t3BaseDir);
  }

  async listRunningThreadIds(): Promise<string[] | null> {
    const res = await this.run(
      [
        "sqlite3",
        "-readonly",
        `${this.config.t3BaseDir}/userdata/statev2.sqlite`,
        RUNNING_THREADS_QUERY,
      ],
      { timeoutMs: 20_000 },
    );
    if (res.exitCode !== 0) {
      log.warn("Could not read running T3 threads; treating environment as full", {
        environment: this.name,
        stderr: res.stderr.trim().slice(0, 200),
      });
      return null;
    }
    return [...new Set(res.stdout.split("\n").map((l) => l.trim()).filter(Boolean))];
  }

  async probeHealth(): Promise<HostHealth> {
    const res = await this.run(["sh", "-c", HEALTH_SCRIPT], { timeoutMs: 15_000 });
    if (res.exitCode !== 0) {
      log.warn("Environment health probe failed", {
        environment: this.name,
        stderr: res.stderr.trim().slice(0, 200),
      });
      return parseHealthOutput("");
    }
    return parseHealthOutput(res.stdout);
  }

  async listRepos(): Promise<Map<string, string>> {
    if (this.repoCache && Date.now() - this.repoCache.at < REPO_CACHE_MS) {
      return this.repoCache.map;
    }
    const res = await this.run(
      ["sh", "-c", REPO_SCAN_SCRIPT, "sh", String(this.config.scanMaxDepth + 1), ...this.config.scanDirs],
      { timeoutMs: 90_000 },
    );
    if (res.exitCode !== 0 && !res.stdout) {
      log.warn("Repo discovery failed", { environment: this.name, stderr: res.stderr.slice(0, 200) });
      return this.repoCache?.map ?? new Map();
    }
    const map = parseRepoScan(res.stdout, this.config.repoMap);
    this.repoCache = { at: Date.now(), map };
    return map;
  }

  async resolveRepoPath(repo: string): Promise<string | null> {
    return (await this.listRepos()).get(repo.toLowerCase()) ?? null;
  }
}

export function buildEnvironments(configs: EnvironmentConfig[]): ExecutionEnvironment[] {
  return configs.map(
    (c) => new ShellEnvironment(c, c.ssh ? sshRunner(c.ssh, c.remotePath) : localRunner),
  );
}
