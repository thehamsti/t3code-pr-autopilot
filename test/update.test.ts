import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderUpdateUnits } from "../src/cli.ts";
import { selfUpdate } from "../src/update.ts";

function sh(cwd: string, ...cmd: string[]): string {
  const res = Bun.spawnSync(cmd, { cwd, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" } });
  if (res.exitCode !== 0) throw new Error(`${cmd.join(" ")}: ${res.stderr.toString()}`);
  return res.stdout.toString().trim();
}

function writeProject(dir: string, testBody: string): void {
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "p", scripts: { typecheck: "true" } }));
  writeFileSync(join(dir, "a.test.ts"), `import { test, expect } from "bun:test";\ntest("a", () => { ${testBody} });\n`);
}

describe("selfUpdate", () => {
  test("fast-forwards to a verified revision and refuses one whose tests fail", async () => {
    const root = mkdtempSync(join(tmpdir(), "t3code-pr-autopilot-selfupdate-"));
    try {
      const origin = join(root, "origin.git");
      const seed = join(root, "seed");
      const checkout = join(root, "checkout");
      sh(root, "git", "init", "-q", "--bare", "-b", "main", origin);
      sh(root, "git", "clone", "-q", origin, seed);
      writeProject(seed, "expect(1).toBe(1);");
      sh(seed, "bun", "install", "--save-text-lockfile");
      sh(seed, "git", "add", "-A");
      sh(seed, "git", "commit", "-qm", "v1");
      sh(seed, "git", "push", "-q", "origin", "HEAD:main");
      sh(root, "git", "clone", "-q", origin, checkout);

      expect((await selfUpdate(checkout, null)).kind).toBe("up-to-date");

      writeFileSync(join(seed, "a.test.ts"), `import { test, expect } from "bun:test";\ntest("a", () => { expect(2).toBe(2); });\n`);
      sh(seed, "git", "commit", "-qam", "v2");
      sh(seed, "git", "push", "-q", "origin", "HEAD:main");
      const v2 = sh(seed, "git", "rev-parse", "HEAD");
      const updated = await selfUpdate(checkout, null);
      expect(updated).toMatchObject({ kind: "updated" });
      expect(sh(checkout, "git", "rev-parse", "HEAD")).toBe(v2);

      writeFileSync(join(seed, "a.test.ts"), `import { test, expect } from "bun:test";\ntest("a", () => { expect(1).toBe(2); });\n`);
      sh(seed, "git", "commit", "-qam", "broken");
      sh(seed, "git", "push", "-q", "origin", "HEAD:main");
      const refused = await selfUpdate(checkout, null);
      expect(refused.kind).toBe("skipped");
      expect(sh(checkout, "git", "rev-parse", "HEAD")).toBe(v2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("renderUpdateUnits", () => {
  test("runs self-update on a timer and restarts the daemon unit", () => {
    const { service, timer } = renderUpdateUnits({
      workingDirectory: "/opt/t3code-pr-autopilot",
      bunPath: "/usr/bin/bun",
      pathDirs: ["/usr/bin"],
      intervalMinutes: 15,
    });
    expect(service).toContain(
      "ExecStart=/usr/bin/bun run /opt/t3code-pr-autopilot/src/cli.ts self-update --restart t3code-pr-autopilot",
    );
    expect(timer).toContain("OnUnitActiveSec=15min");
  });
});
