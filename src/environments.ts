import { Database, type SQLQueryBindings } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { cpus as osCpus } from "node:os";
import { basename } from "node:path";
import { execCommand, type ExecOptions, type ExecResult } from "./exec.ts";
import { log } from "./logger.ts";
import { discoverLocalRepos, parseGitHubRepoFromRemoteUrl } from "./repos.ts";
import { CliT3Client, type ProjectThreadSummary, type T3Client } from "./t3.ts";
import type { EnvironmentConfig } from "./types.ts";

export type Runner = (argv: string[], opts?: ExecOptions) => Promise<ExecResult>;

export interface HostHealth {
  reachable: boolean;
  cpus: number;
  cpuBusy: number;
  memAvailableRatio: number;
}

export interface TrackedThreadState {
  threadId: string;
  status: string;
  archived: boolean;
  settled: boolean;
}

export interface ExecutionEnvironment {
  readonly name: string;
  readonly maxSessions: number;
  readonly t3: T3Client;
  probeHealth(): Promise<HostHealth>;
  listRunningThreadIds(): Promise<string[] | null>;
  listThreadStates?(threadIds: string[]): Promise<Map<string, TrackedThreadState> | null>;
  findThreadsForPr?(
    repo: string,
    prNumber: number,
    projectPath: string,
  ): Promise<ProjectThreadSummary[]>;
  resolveRepoPath(repo: string): Promise<string | null>;
  listRepos(): Promise<Map<string, string>>;
}

const REMOTE_PATH_PREFIX =
  "$HOME/.local/bin:$HOME/.local/share/mise/shims:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin";

export function shellQuote(arg: string): string {
  return `'${arg.replaceAll("'", `'"'"'`)}'`;
}

export function sqlStringLiteral(value: string): string {
  return `'${value.replaceAll("\0", "").replaceAll("'", "''")}'`;
}

export function deriveT3ThreadStatus(
  latestRunStatus: string | null | undefined,
  latestRunCompletedAt: string | null | undefined,
  hasPendingRequest: boolean,
): string {
  if (hasPendingRequest) return "waiting";
  if (latestRunStatus === "running" && !latestRunCompletedAt) return "running";
  if (latestRunStatus) return String(latestRunStatus);
  return "idle";
}

export function parseProcStatCpu(content: string): { busy: number; idle: number } | null {
  const firstLine = content.split("\n", 1)[0]?.trim();
  if (!firstLine?.startsWith("cpu ")) return null;
  const parts = firstLine.split(/\s+/).slice(1).map((n) => Number.parseInt(n, 10));
  if (parts.length < 4 || parts.slice(0, 4).some((n) => !Number.isFinite(n))) return null;
  const user = parts[0] ?? 0;
  const nice = parts[1] ?? 0;
  const system = parts[2] ?? 0;
  const idle = parts[3] ?? 0;
  const iowait = parts[4] ?? 0;
  const irq = parts[5] ?? 0;
  const softirq = parts[6] ?? 0;
  const steal = parts[7] ?? 0;
  return {
    busy: user + nice + system + irq + softirq + steal,
    idle: idle + iowait,
  };
}

export function parseProcMeminfo(content: string): number {
  let total = Number.NaN;
  let available = Number.NaN;
  let free = Number.NaN;
  for (const line of content.split("\n")) {
    if (line.startsWith("MemTotal:")) {
      total = Number.parseInt(line.split(/\s+/)[1] ?? "", 10);
    } else if (line.startsWith("MemAvailable:")) {
      available = Number.parseInt(line.split(/\s+/)[1] ?? "", 10);
    } else if (line.startsWith("MemFree:")) {
      free = Number.parseInt(line.split(/\s+/)[1] ?? "", 10);
    }
  }
  const usable = Number.isFinite(available) ? available : free;
  if (!Number.isFinite(total) || total <= 0 || !Number.isFinite(usable)) return Number.NaN;
  return Math.max(0, Math.min(1, usable / total));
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
  busy=$(iostat -n 0 -c 2 -w 1 2>/dev/null | awk 'NR>2 && NF>=6 {id=$(NF-3)} END{if (id != "") printf "%.4f", 1 - id/100}')
  if [ -n "$busy" ]; then
    echo "cpubusy $busy"
  else
    top -l 2 -s 1 -n 0 | awk '/CPU usage/{line=$0} END{n=split(line,a," "); for(i=1;i<=n;i++) if (a[i] ~ /idle/) {gsub("%","",a[i-1]); print "cpubusy", 1-a[i-1]/100}}'
  fi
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
  "SELECT DISTINCT thread_id FROM orchestration_v2_projection_runs WHERE status = 'running' AND completed_at IS NULL";

const REPO_CACHE_MS = 10 * 60_000;
const SQLITE_CHUNK_SIZE = 200;

interface ThreadStateSqlRow {
  threadId: string;
  archived: number;
  settled: number;
  latestRunStatus: string | null;
  latestRunCompletedAt: string | null;
  hasPendingReq: number;
}

interface PrThreadSqlRow {
  threadId: string;
  title: string;
  createdBy: string;
  latestRunStatus: string | null;
  latestRunCompletedAt: string | null;
  hasPendingReq: number;
  pullRequestsJson: string | null;
}

function parsePullRequestsJson(raw: string | null): ProjectThreadSummary["pullRequests"] {
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    return arr
      .filter((pr): pr is Record<string, any> => Boolean(pr && typeof pr === "object"))
      .map((pr) => ({
        repository: String(pr.repository ?? ""),
        number: Number(pr.number),
        state: typeof pr.snapshot?.state === "string" ? pr.snapshot.state : pr.state,
      }));
  } catch {
    return [];
  }
}

export class ShellEnvironment implements ExecutionEnvironment {
  readonly name: string;
  readonly maxSessions: number;
  readonly t3: T3Client;
  private readonly useDirectLocal: boolean;
  private repoCache: { at: number; map: Map<string, string> } | null = null;
  private lastCpuSample: { busy: number; idle: number; at: number } | null = null;

  constructor(
    private readonly config: EnvironmentConfig,
    private readonly run: Runner,
    opts: { useDirectLocal?: boolean } = {},
  ) {
    this.name = config.name;
    this.maxSessions = config.maxSessions;
    this.t3 = new CliT3Client(run, config.t3BaseDir);
    this.useDirectLocal = opts.useDirectLocal ?? (!config.ssh && run === localRunner);
  }

  private get stateDbPath(): string {
    return `${this.config.t3BaseDir}/userdata/statev2.sqlite`;
  }

  private queryLocalSqlite<T>(sql: string, params: SQLQueryBindings[] = []): T[] {
    const db = new Database(this.stateDbPath, { readonly: true });
    try {
      db.run("PRAGMA busy_timeout = 5000;");
      return db.query<T, SQLQueryBindings[]>(sql).all(...params);
    } finally {
      db.close();
    }
  }

  private async queryRemoteSqliteJson<T>(sql: string): Promise<T[] | null> {
    const res = await this.run(["sqlite3", "-readonly", "-json", this.stateDbPath, sql], {
      timeoutMs: 20_000,
    });
    if (res.exitCode !== 0) return null;
    const trimmed = res.stdout.trim();
    if (!trimmed) return [];
    try {
      const parsed = JSON.parse(trimmed);
      return Array.isArray(parsed) ? (parsed as T[]) : null;
    } catch {
      return null;
    }
  }

  async listRunningThreadIds(): Promise<string[] | null> {
    if (this.useDirectLocal) {
      try {
        const rows = this.queryLocalSqlite<{ thread_id: string }>(RUNNING_THREADS_QUERY);
        return [...new Set(rows.map((r) => r.thread_id.trim()).filter(Boolean))];
      } catch (err) {
        log.warn("Could not read running T3 threads; treating environment as full", {
          environment: this.name,
          stderr: err instanceof Error ? err.message.slice(0, 200) : String(err),
        });
        return null;
      }
    }

    const res = await this.run(
      ["sqlite3", "-readonly", this.stateDbPath, RUNNING_THREADS_QUERY],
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

  async listThreadStates(threadIds: string[]): Promise<Map<string, TrackedThreadState> | null> {
    const uniqueIds = [...new Set(threadIds.filter(Boolean))];
    if (uniqueIds.length === 0) return new Map();

    const result = new Map<string, TrackedThreadState>();
    const baseSelect = `
      SELECT
        t.thread_id AS threadId,
        t.archived_at IS NOT NULL AS archived,
        json_extract(t.payload_json, '$.settledAt') IS NOT NULL AS settled,
        (SELECT r.status FROM orchestration_v2_projection_runs r WHERE r.thread_id = t.thread_id ORDER BY r.ordinal DESC LIMIT 1) AS latestRunStatus,
        (SELECT r.completed_at FROM orchestration_v2_projection_runs r WHERE r.thread_id = t.thread_id ORDER BY r.ordinal DESC LIMIT 1) AS latestRunCompletedAt,
        EXISTS (
          SELECT 1 FROM orchestration_v2_projection_runtime_requests rr
          WHERE rr.thread_id = t.thread_id AND rr.resolved_at IS NULL AND rr.status IN ('pending', 'open', 'waiting')
        ) AS hasPendingReq
      FROM orchestration_v2_projection_threads t
      WHERE t.deleted_at IS NULL AND t.thread_id IN`;

    for (let i = 0; i < uniqueIds.length; i += SQLITE_CHUNK_SIZE) {
      const chunk = uniqueIds.slice(i, i + SQLITE_CHUNK_SIZE);
      let rows: ThreadStateSqlRow[] | null = null;

      if (this.useDirectLocal) {
        try {
          const placeholders = chunk.map(() => "?").join(", ");
          rows = this.queryLocalSqlite<ThreadStateSqlRow>(
            `${baseSelect} (${placeholders})`,
            chunk,
          );
        } catch (err) {
          log.warn("Could not query tracked T3 thread states from local SQLite", {
            environment: this.name,
            error: err instanceof Error ? err.message.slice(0, 200) : String(err),
          });
          return null;
        }
      } else {
        const literals = chunk.map(sqlStringLiteral).join(", ");
        rows = await this.queryRemoteSqliteJson<ThreadStateSqlRow>(`${baseSelect} (${literals})`);
        if (!rows) {
          log.warn("Could not query tracked T3 thread states from remote SQLite", {
            environment: this.name,
          });
          return null;
        }
      }

      for (const row of rows) {
        result.set(String(row.threadId), {
          threadId: String(row.threadId),
          status: deriveT3ThreadStatus(
            row.latestRunStatus,
            row.latestRunCompletedAt,
            Boolean(row.hasPendingReq),
          ),
          archived: Boolean(row.archived),
          settled: Boolean(row.settled),
        });
      }
    }

    return result;
  }

  async findThreadsForPr(
    repo: string,
    prNumber: number,
    projectPath: string,
  ): Promise<ProjectThreadSummary[]> {
    if (!Number.isInteger(prNumber) || prNumber <= 0) return [];
    const normalizedRepo = repo.toLowerCase();

    const mapRows = (rows: PrThreadSqlRow[]): ProjectThreadSummary[] =>
      rows.map((row) => ({
        threadId: String(row.threadId),
        status: deriveT3ThreadStatus(
          row.latestRunStatus,
          row.latestRunCompletedAt,
          Boolean(row.hasPendingReq),
        ),
        title: String(row.title ?? ""),
        createdBy: String(row.createdBy ?? ""),
        link: null,
        pullRequests: parsePullRequestsJson(row.pullRequestsJson),
      }));

    if (this.useDirectLocal) {
      try {
        const rows = this.queryLocalSqlite<PrThreadSqlRow>(
          `SELECT
            t.thread_id AS threadId,
            t.title AS title,
            COALESCE(json_extract(t.payload_json, '$.createdBy'), '') AS createdBy,
            (SELECT r.status FROM orchestration_v2_projection_runs r WHERE r.thread_id = t.thread_id ORDER BY r.ordinal DESC LIMIT 1) AS latestRunStatus,
            (SELECT r.completed_at FROM orchestration_v2_projection_runs r WHERE r.thread_id = t.thread_id ORDER BY r.ordinal DESC LIMIT 1) AS latestRunCompletedAt,
            EXISTS (
              SELECT 1 FROM orchestration_v2_projection_runtime_requests rr
              WHERE rr.thread_id = t.thread_id AND rr.resolved_at IS NULL AND rr.status IN ('pending', 'open', 'waiting')
            ) AS hasPendingReq,
            json_extract(t.payload_json, '$.pullRequests') AS pullRequestsJson
          FROM orchestration_v2_projection_threads t
          WHERE t.deleted_at IS NULL
            AND t.archived_at IS NULL
            AND EXISTS (
              SELECT 1 FROM json_each(t.payload_json, '$.pullRequests') pr
              WHERE lower(json_extract(pr.value, '$.repository')) = ?
                AND json_extract(pr.value, '$.number') = ?
            )`,
          [normalizedRepo, prNumber],
        );
        return mapRows(rows);
      } catch (err) {
        log.warn("Local SQLite PR thread lookup failed; falling back to t3 thread list for project", {
          environment: this.name,
          repo,
          prNumber,
          error: err instanceof Error ? err.message.slice(0, 200) : String(err),
        });
        return this.t3.listThreads([projectPath]);
      }
    }

    const rows = await this.queryRemoteSqliteJson<PrThreadSqlRow>(
      `SELECT
        t.thread_id AS threadId,
        t.title AS title,
        COALESCE(json_extract(t.payload_json, '$.createdBy'), '') AS createdBy,
        (SELECT r.status FROM orchestration_v2_projection_runs r WHERE r.thread_id = t.thread_id ORDER BY r.ordinal DESC LIMIT 1) AS latestRunStatus,
        (SELECT r.completed_at FROM orchestration_v2_projection_runs r WHERE r.thread_id = t.thread_id ORDER BY r.ordinal DESC LIMIT 1) AS latestRunCompletedAt,
        EXISTS (
          SELECT 1 FROM orchestration_v2_projection_runtime_requests rr
          WHERE rr.thread_id = t.thread_id AND rr.resolved_at IS NULL AND rr.status IN ('pending', 'open', 'waiting')
        ) AS hasPendingReq,
        json_extract(t.payload_json, '$.pullRequests') AS pullRequestsJson
      FROM orchestration_v2_projection_threads t
      WHERE t.deleted_at IS NULL
        AND t.archived_at IS NULL
        AND EXISTS (
          SELECT 1 FROM json_each(t.payload_json, '$.pullRequests') pr
          WHERE lower(json_extract(pr.value, '$.repository')) = ${sqlStringLiteral(normalizedRepo)}
            AND json_extract(pr.value, '$.number') = ${prNumber}
        )`,
    );
    if (rows) return mapRows(rows);

    log.warn("Remote SQLite PR thread lookup failed; falling back to t3 thread list for project", {
      environment: this.name,
      repo,
      prNumber,
    });
    return this.t3.listThreads([projectPath]);
  }

  private async probeLocalLinuxHealth(): Promise<HostHealth | null> {
    if (process.platform !== "linux") return null;
    try {
      const cpuCount = osCpus().length;
      if (cpuCount <= 0) return null;

      let prev = this.lastCpuSample;
      const now = Date.now();
      if (!prev || now - prev.at < 200) {
        const first = parseProcStatCpu(readFileSync("/proc/stat", "utf8"));
        if (!first) return null;
        prev = { ...first, at: now };
        await Bun.sleep(150);
      }

      const current = parseProcStatCpu(readFileSync("/proc/stat", "utf8"));
      const memAvailableRatio = parseProcMeminfo(readFileSync("/proc/meminfo", "utf8"));
      if (!current || !Number.isFinite(memAvailableRatio)) return null;

      this.lastCpuSample = { ...current, at: Date.now() };
      const busyDelta = Math.max(0, current.busy - prev.busy);
      const idleDelta = Math.max(0, current.idle - prev.idle);
      const totalDelta = busyDelta + idleDelta;
      const cpuBusy = totalDelta > 0 ? Math.max(0, Math.min(1, busyDelta / totalDelta)) : 0;

      return { reachable: true, cpus: cpuCount, cpuBusy, memAvailableRatio };
    } catch {
      return null;
    }
  }

  async probeHealth(): Promise<HostHealth> {
    if (this.useDirectLocal) {
      const local = await this.probeLocalLinuxHealth();
      if (local) return local;
    }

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
    if (this.useDirectLocal) {
      const map = discoverLocalRepos(
        this.config.scanDirs,
        this.config.scanMaxDepth,
        this.config.repoMap,
      );
      this.repoCache = { at: Date.now(), map };
      return map;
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
