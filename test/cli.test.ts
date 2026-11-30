import { describe, expect, test } from "bun:test";
import { renderSystemdUnit } from "../src/cli.ts";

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
    expect(unit).toContain("WantedBy=default.target");
  });
});
