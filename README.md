<img src="assets/icon.svg" width="64" height="64" alt="">

# t3code-pr-autopilot

[![CI](https://github.com/thehamsti/t3code-pr-autopilot/actions/workflows/ci.yml/badge.svg)](https://github.com/thehamsti/t3code-pr-autopilot/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/thehamsti/t3code-pr-autopilot)](https://github.com/thehamsti/t3code-pr-autopilot/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Autopilot for your pull requests in [T3 Code](https://t3.codes): it watches every open PR you authored and dispatches T3 Code agent sessions (Claude Code, Codex, Gemini, or any provider you have in T3) to deal with what blocks them:

- **Review feedback, failing CI, or merge conflicts** → a *full stop* session fixes every comment, check, and conflict and leaves the PR ready, without merging.
- **Merge queue failure** → a *full send* session fixes it and gets the PR merged.
- **PR merged** → the session is archived and its git worktree and branch are removed.

Work is queued and balanced across one or more machines running T3 Code (this host plus any number of SSH hosts), with a per-host cap that shrinks when the host is busy.

> Community project, not affiliated with or endorsed by the T3 Code team.

## How it works

```
GitHub webhooks ─┐                       ┌─► host A (local)   t3 thread start/send
                 ├─► triggers ─► queue ─► scheduler
periodic poll ───┘   (SQLite)            └─► host B (ssh)     t3 thread start/send
```

1. **Detect.** A webhook server receives `pull_request`, review, comment, check, workflow, status and `merge_group` events in real time. A poller re-reads all your open PRs over GraphQL on an interval, so nothing is missed while the daemon was down or a webhook was dropped.
2. **Queue.** Each actionable event becomes a trigger, deduplicated by comment/review/check id and coalesced per PR. Triggers land in a persistent SQLite job queue; merge queue failures go first.
3. **Count real usage.** Every scheduler tick (20s) probes each host: CPU busy fraction, available memory, and the number of T3 runs executing right now across every project on that host, subagents and your own threads included (read from T3's local database with `sqlite3 -readonly`). If that count can't be read, the host takes no new work.
4. **Dispatch.** A job goes to the host with the most free slots that has a clone of the repo:
   - If a dispatcher session already exists for the PR, it gets a follow-up message.
   - If any other thread on the PR is running or waiting on you, the job waits.
   - Otherwise a new thread starts in a fresh worktree on the PR branch, rotating across the configured models with automatic fallback.
5. **Shed load.** A host whose CPU or memory stays past the thresholds for 2 minutes has the newest dispatched session's worktree processes stopped; that session is told to pause and is requeued to resume. Being at the session cap alone never stops anything.
6. **Clean up.** When a PR merges, the thread is asked to archive itself, then the worktree and local branch are removed.

Agents do not watch PRs themselves: they push, settle their thread when nothing is left to do, and end their turn; the dispatcher reopens the same thread on the next event. That is what keeps the cap meaningful.

## Requirements

- [Bun](https://bun.sh) 1.1+
- [GitHub CLI](https://cli.github.com) (`gh`), authenticated as the account whose PRs you want handled
- [T3 Code](https://t3.codes) with its `t3` CLI, running on every host you dispatch to
- `git` and `sqlite3` on every host, and for remote hosts, key-based `ssh` access (the remote host needs `t3`, `git`, `sqlite3`, and its own GitHub credentials for pushing)

## Setup

```bash
git clone https://github.com/thehamsti/t3code-pr-autopilot.git
cd t3code-pr-autopilot
bun install

cp config.example.json config.local.json
chmod 600 config.local.json
```

Edit `config.local.json`:

1. **`environments`**: one entry per host. Leave out `ssh` for the machine the daemon runs on. For a remote host, set `ssh` to anything `ssh` accepts (`user@host`, a `~/.ssh/config` alias), and use absolute remote paths for `t3BaseDir` and `scanDirs`.
2. **`models`**: the T3 provider instance ids and model slugs you have. The model picker in T3 Code shows what is available; `options` are model options such as `effort` or `reasoningEffort`.
3. **`webhookSecret`**: generate one with `openssl rand -hex 32` (only needed for webhooks).
4. Optionally **`prompts`**: name agent skills to follow (`fullStopSkill`, `fullSendSkill`) and append house rules (`extraInstructions`).

Check what it sees, then preview without launching anything:

```bash
bun run repos                       # host health + repos discovered on each host
bun run src/cli.ts poll --dry-run   # what would be dispatched right now
```

Run it:

```bash
bun run start
```

### Run as a service (Linux, systemd)

```bash
bun run install-service             # writes ~/.config/systemd/user/t3code-pr-autopilot.service
systemctl --user daemon-reload
systemctl --user enable --now t3code-pr-autopilot
loginctl enable-linger "$USER"      # keep running after logout
journalctl --user -u t3code-pr-autopilot -f
```

The unit pins the current paths of `bun`, `gh`, `t3` and `git`; re-run `install-service` after moving the checkout or upgrading those tools.

### Auto-update (optional)

`install-service` also writes `t3code-pr-autopilot-update.timer`. Enable it:

```bash
systemctl --user enable --now t3code-pr-autopilot-update.timer
```

Every 15 minutes it runs `self-update` on one of two channels, picked with `install-service --channel`:

- **`release`** (default): the newest `vX.Y.Z` tag. Releases are cut from `main` after CI passes.
- **`branch`**: the tip of the branch the checkout is on, for running unreleased changes.

When the target moved forward, the new revision is checked out in a scratch worktree, where `bun install --frozen-lockfile`, `typecheck` and the tests run. Only a revision that passes is deployed and the daemon restarted. Updates are skipped when the checkout has uncommitted changes to tracked files or the target isn't ahead of the current commit, so edits you make on the server are never overwritten.

To start on the latest release right away: `git fetch --tags && git checkout "$(git tag --list 'v*' --sort=-v:refname | head -1)"`.

## Webhooks (optional, for real-time reaction)

Without webhooks the poller still catches everything within `pollIntervalSeconds`. To react in seconds, expose only the webhook path. With Tailscale Funnel:

```bash
tailscale funnel --bg --https=8443 --set-path=/webhook http://127.0.0.1:8797/webhook
```

Then register it (re-running updates hooks that already use the URL):

```bash
# every repo in an org (needs: gh auth refresh -h github.com -s admin:org_hook)
bun run src/cli.ts setup-webhook --org my-org --url https://my-host.my-tailnet.ts.net:8443/webhook

# or specific repos
bun run src/cli.ts setup-webhook --repo me/app,me/site --url https://my-host.my-tailnet.ts.net:8443/webhook
```

Deliveries are verified with `X-Hub-Signature-256` and deduplicated by `X-GitHub-Delivery`. For local experiments, `gh webhook forward --url=http://127.0.0.1:8797/webhook` plus `--allow-unsigned-webhooks` works too.

## Configuration reference

Config is read from `--config <path>`, `$T3CODE_PR_AUTOPILOT_CONFIG`, `./config.local.json`, `./config.json`, or `~/.config/t3code-pr-autopilot/config.json` (first found). Built-in defaults apply to anything left out.

| Key | Default | Meaning |
| --- | --- | --- |
| `githubUser` | `gh api user` | Whose PRs to handle |
| `environments[]` | this host | `name`, `ssh?`, `t3BaseDir`, `scanDirs`, `scanMaxDepth`, `repoMap`, `maxSessions` (3), `remotePath?` |
| `overloadCpuBusy` | `0.85` | Host CPU busy fraction at which it takes no new sessions (holds steady from 70% of this) |
| `minMemAvailableRatio` | `0.15` | Free memory fraction below which a host takes no new sessions |
| `schedulerIntervalSeconds` | `20` | How often the queue is evaluated |
| `pollIntervalSeconds` | `600` | Full open-PR reconciliation interval |
| `maxOpenPrs` | `0` | Limit PRs per poll (most recently updated first); `0` = all |
| `models[]` | Claude / Codex / Antigravity | `name`, `provider` (T3 provider instance id), `model`, `options` |
| `modelSelectionStrategy` | `round-robin` | Or `random`, `ordered`; failures fall through to the next model |
| `prompts` | no skills | `fullStopSkill`, `fullSendSkill`, `extraInstructions` |
| `ignoreAuthors` | common bots | Comment/review authors to ignore (`[bot]` suffix optional) |
| `ignoreCommentPatterns` | `[]` | Regexes for comment bodies to ignore |
| `includeRepos` / `excludeRepos` | `[]` | `owner/repo` allow/deny lists |
| `ignorePrs` | `[]` | Specific PRs to ignore (`owner/repo#123`, `repo#123`, or GitHub PR URL) |
| `includeDrafts` | `false` | Act on draft PRs |
| `debounceMs` | `15000` | Coalesce bursts of webhook events per PR |
| `prCooldownSeconds` | `120` | Minimum gap between follow-ups to an idle session (merge queue escalations skip it) |
| `cleanupOnMerged` / `cleanupOnClosedUnmerged` | `true` / `false` | When to clean up sessions and worktrees |
| `sessionCleanupMode` | `archive` | `archive`, `settle`, or `none` |
| `host` / `port` | `127.0.0.1` / `8797` | Webhook server bind address |
| `webhookSecret` | `""` | HMAC secret; also `$GITHUB_WEBHOOK_SECRET` |
| `stalledReviewMinutes` | `0` | Re-request review from a reviewer who requested changes when the PR has moved on with no failing checks or open threads and the reviewer has not reviewed again for this long. Once per reviewer per head commit. Reviewer bots that pause after a round cap resume on a new request. `0` turns it off |
| `stateDbPath` | `~/.local/state/t3code-pr-autopilot/state.db` | Queue, sessions and dedupe state |

Most scalar keys can also be set through environment variables (`GITHUB_USER`, `POLL_INTERVAL_SECONDS`, `INCLUDE_REPOS`, `DRY_RUN`, ...); see `src/config.ts`.

## Commands

| Command | Purpose |
| --- | --- |
| `bun run start` | Webhook server + poller + scheduler |
| `bun run src/cli.ts poll [--dry-run]` | One reconciliation pass |
| `bun run status` | Tracked sessions (with host) and the job queue |
| `bun run repos` | Per-host health and discovered repos |
| `bun run src/cli.ts requeue --pr owner/repo#1,...` | Ask tracked sessions to resume |
| `bun run src/cli.ts cleanup [--pr owner/repo#1]` | Clean up sessions for merged PRs |
| `bun run src/cli.ts setup-webhook ...` | Create or update GitHub webhooks |
| `bun run install-service` | Write the systemd user units (daemon + auto-update timer) |
| `bun run src/cli.ts self-update [--channel release\|branch] [--restart <unit>]` | Move to a newer verified release or branch tip |
| `bun run src/cli.ts --version` | Print the installed version |
| `bun run src/cli.ts print-config` | Effective config, secrets redacted |

HTTP: `POST /webhook`, `GET /health`, `GET /status` (per-host busy/capacity, queue, sessions), `POST /poll`.

## Limitations

- The `t3` CLI cannot interrupt a running turn, so load shedding stops the session's worktree processes and asks it to pause rather than halting the agent.
- The running-run count reads T3 Code's internal `statev2.sqlite` schema, which can change between T3 releases. If the query stops working, that host takes no new work and a warning is logged.
- Only PRs authored by `githubUser` are handled, and only in repos cloned on at least one host.

## Development

```bash
bun run typecheck
bun test
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for the pull request and release process. Releases and their notes are on the [releases page](https://github.com/thehamsti/t3code-pr-autopilot/releases).

## Security

See [SECURITY.md](SECURITY.md) to report a vulnerability privately.

Every push and PR is scanned by GitHub CodeQL (JavaScript/TypeScript and GitHub Actions), and property-based fuzz tests run in CI. Releases are immutable and published with SHA-256 checksums and SLSA build provenance attestations. Dependabot keeps dependencies and pinned actions current, and secret scanning with push protection is on.

## License

[MIT](LICENSE)
