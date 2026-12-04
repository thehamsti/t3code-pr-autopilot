import { describe, expect, test } from "bun:test";
import { renderSystemdUnit, resolveServicePaths } from "../src/cli.ts";

describe("renderSystemdUnit", () => {
  test("points at this checkout, the given bun, and a PATH that reaches gh/t3/git", () => {
    const unit = renderSystemdUnit({
      workingDirectory: "/opt/t3code-pr-autopilot",
      bunPath: "/usr/local/bin/bun",
      pathDirs: ["/home/me/.local/bin", "/usr/bin"],
      configPath: "/etc/t3code-pr-autopilot.json",
    });
    expect(unit).toContain("WorkingDirectory=/opt/t3code-pr-autopilot");
    expect(unit).toContain("Environment=PATH=/home/me/.local/bin:/usr/bin");
    expect(unit).toContain(
      "ExecStart=/usr/local/bin/bun run /opt/t3code-pr-autopilot/src/cli.ts start --config /etc/t3code-pr-autopilot.json",
    );
    expect(unit).toContain("SyslogIdentifier=t3code-pr-autopilot");
    expect(unit).toContain("TimeoutStopSec=15");
    expect(unit).toContain("WantedBy=default.target");
  });
});

describe("resolveServicePaths", () => {
  test("prefers stable mise shims over ephemeral versioned mise install dirs", () => {
    const existing = new Set([
      "/home/u/.local/share/mise/shims",
      "/home/u/.local/share/mise/shims/bun",
      "/home/u/.local/share/mise/shims/gh",
      "/home/u/.local/bin",
    ]);
    const whichMap: Record<string, string> = {
      bun: "/home/u/.local/share/mise/installs/bun/1.4.5/bin/bun",
      gh: "/home/u/.local/share/mise/installs/gh/latest/gh_2.106.1_linux_amd64/bin/gh",
      t3: "/home/u/.local/bin/t3",
      git: "/usr/bin/git",
      ssh: "/usr/bin/ssh",
      sqlite3: "/usr/bin/sqlite3",
    };

    const resolved = resolveServicePaths({
      homeDir: "/home/u",
      env: {},
      which: (bin) => whichMap[bin] ?? null,
      exists: (p) => existing.has(p),
      execPath: "/home/u/.local/share/mise/installs/bun/1.4.5/bin/bun",
    });

    expect(resolved.bunPath).toBe("/home/u/.local/share/mise/shims/bun");
    expect(resolved.pathDirs[0]).toBe("/home/u/.local/share/mise/shims");
    expect(resolved.pathDirs).toContain("/home/u/.local/bin");
    expect(resolved.pathDirs.some((d) => d.includes("mise/installs"))).toBe(false);
  });

  test("keeps non-mise tool directories when mise shims are absent", () => {
    const whichMap: Record<string, string> = {
      bun: "/opt/bun/bin/bun",
      gh: "/opt/gh/bin/gh",
      t3: "/home/u/.local/bin/t3",
      git: "/usr/bin/git",
    };

    const resolved = resolveServicePaths({
      homeDir: "/home/u",
      env: {},
      which: (bin) => whichMap[bin] ?? null,
      exists: (p) => p === "/home/u/.local/bin",
      execPath: "/opt/bun/bin/bun",
    });

    expect(resolved.bunPath).toBe("/opt/bun/bin/bun");
    expect(resolved.pathDirs).toContain("/opt/bun/bin");
    expect(resolved.pathDirs).toContain("/opt/gh/bin");
    expect(resolved.pathDirs).toContain("/home/u/.local/bin");
  });
});
