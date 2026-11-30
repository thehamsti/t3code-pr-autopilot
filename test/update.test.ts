import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseUpdateChannel, renderUpdateUnits } from "../src/cli.ts";
import { selfUpdate } from "../src/update.ts";

const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
};

function sh(cwd: string, ...cmd: string[]): string {
  const res = Bun.spawnSync(cmd, { cwd, env: gitEnv });
  if (res.exitCode !== 0) throw new Error(`${cmd.join(" ")}: ${res.stderr.toString()}`);
  return res.stdout.toString().trim();
}

function writeTest(dir: string, assertion: string): void {
  writeFileSync(
    join(dir, "a.test.ts"),
    `import { test, expect } from "bun:test";\ntest("a", () => { ${assertion} });\n`,
  );
}

function fixture(): { root: string; checkout: string; publish: (assertion: string, tag?: string) => string } {
  const root = mkdtempSync(join(tmpdir(), "t3code-pr-autopilot-selfupdate-"));
  const origin = join(root, "origin.git");
  const seed = join(root, "seed");
  const checkout = join(root, "checkout");
  sh(root, "git", "init", "-q", "--bare", "-b", "main", origin);
  sh(root, "git", "clone", "-q", origin, seed);
  writeFileSync(join(seed, "package.json"), JSON.stringify({ name: "p", scripts: { typecheck: "true" } }));
  writeTest(seed, "expect(1).toBe(1);");
  sh(seed, "bun", "install", "--save-text-lockfile");
  sh(seed, "git", "add", "-A");
  sh(seed, "git", "commit", "-qm", "v1");
  sh(seed, "git", "tag", "v0.1.0");
  sh(seed, "git", "push", "-q", "origin", "HEAD:main", "v0.1.0");
  sh(root, "git", "clone", "-q", origin, checkout);

  const publish = (assertion: string, tag?: string) => {
    writeTest(seed, assertion);
    sh(seed, "git", "commit", "-qam", tag ?? "change");
    if (tag) sh(seed, "git", "tag", tag);
    sh(seed, "git", "push", "-q", "origin", "HEAD:main", ...(tag ? [tag] : []));
    return sh(seed, "git", "rev-parse", "HEAD");
  };
  return { root, checkout, publish };
}

describe("selfUpdate", () => {
  test("branch channel fast-forwards to a verified tip and refuses one whose tests fail", async () => {
    const { root, checkout, publish } = fixture();
    try {
      expect((await selfUpdate(checkout, "branch", null)).kind).toBe("up-to-date");

      const v2 = publish("expect(2).toBe(2);");
      expect(await selfUpdate(checkout, "branch", null)).toMatchObject({ kind: "updated", to: v2 });
      expect(sh(checkout, "git", "rev-parse", "HEAD")).toBe(v2);

      publish("expect(1).toBe(2);");
      expect((await selfUpdate(checkout, "branch", null)).kind).toBe("skipped");
      expect(sh(checkout, "git", "rev-parse", "HEAD")).toBe(v2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  test("release channel moves only to the newest version tag, ignoring untagged commits", async () => {
    const { root, checkout, publish } = fixture();
    try {
      expect(await selfUpdate(checkout, "release", null)).toMatchObject({
        kind: "up-to-date",
        target: "v0.1.0",
      });

      const v010 = publish("expect(3).toBe(3);", "v0.10.0");
      publish("expect(4).toBe(4);");
      expect(await selfUpdate(checkout, "release", null)).toMatchObject({
        kind: "updated",
        to: v010,
        target: "v0.10.0",
      });
      expect(sh(checkout, "git", "rev-parse", "HEAD")).toBe(v010);
      expect(await selfUpdate(checkout, "release", null)).toMatchObject({ kind: "up-to-date" });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("update units", () => {
  test("timer runs self-update on the chosen channel and restarts the daemon", () => {
    const { service, timer } = renderUpdateUnits({
      workingDirectory: "/opt/t3code-pr-autopilot",
      bunPath: "/usr/bin/bun",
      pathDirs: ["/usr/bin"],
      intervalMinutes: 15,
      channel: "release",
    });
    expect(service).toContain(
      "ExecStart=/usr/bin/bun run /opt/t3code-pr-autopilot/src/cli.ts self-update --channel release --restart t3code-pr-autopilot",
    );
    expect(timer).toContain("OnUnitActiveSec=15min");
  });

  test("channel defaults to release and rejects unknown values", () => {
    expect(parseUpdateChannel(undefined)).toBe("release");
    expect(parseUpdateChannel("branch")).toBe("branch");
    expect(() => parseUpdateChannel("nightly")).toThrow("Unknown update channel");
  });
});
