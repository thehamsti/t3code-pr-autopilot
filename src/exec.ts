export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface ExecOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
  stdin?: string;
  timeoutMs?: number;
}

export class ExecError extends Error {
  constructor(
    public readonly cmd: string[],
    public readonly exitCode: number,
    public readonly stdout: string,
    public readonly stderr: string,
  ) {
    const detail = (stderr || stdout).trim().slice(0, 600);
    super(`Command failed (${exitCode}): ${cmd.join(" ")}${detail ? `\n${detail}` : ""}`);
    this.name = "ExecError";
  }
}

export async function execCommand(cmd: string[], opts: ExecOptions = {}): Promise<ExecResult> {
  const timeoutMs = opts.timeoutMs ?? 60_000;
  const proc = Bun.spawn(cmd, {
    cwd: opts.cwd,
    env: opts.env ? { ...process.env, ...opts.env } : process.env,
    stdin: opts.stdin !== undefined ? new TextEncoder().encode(opts.stdin) : undefined,
    stdout: "pipe",
    stderr: "pipe",
  });

  let timedOut = false;
  let forceKillTimer: ReturnType<typeof setTimeout> | undefined;
  const timer =
    timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          try {
            proc.kill();
          } catch {
            // ignore
          }
          forceKillTimer = setTimeout(() => {
            try {
              proc.kill("SIGKILL");
            } catch {
              // ignore
            }
          }, 2_000);
        }, timeoutMs)
      : undefined;

  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);

    if (timedOut) {
      return {
        exitCode: 124,
        stdout,
        stderr: `${stderr}\nCommand timed out after ${timeoutMs}ms`.trim(),
      };
    }

    return { exitCode, stdout, stderr };
  } finally {
    if (timer) clearTimeout(timer);
    if (forceKillTimer) clearTimeout(forceKillTimer);
  }
}

export async function execOrThrow(cmd: string[], opts: ExecOptions = {}): Promise<ExecResult> {
  const result = await execCommand(cmd, opts);
  if (result.exitCode !== 0) {
    throw new ExecError(cmd, result.exitCode, result.stdout, result.stderr);
  }
  return result;
}
