# Contributing

## Pull requests

`main` is protected: every change lands through a pull request with a passing `check` CI job, resolved review threads, and linear history (squash or rebase merge).

1. Branch from `main`.
2. Make the change with a regression test for any behavior change, then run `bun run typecheck` and `bun test`.
3. Open a PR describing what changed and why. Label it `enhancement`, `bug`, `breaking`, or `dependencies` so it lands in the right section of the release notes; `skip-changelog` leaves it out.

## Releases

Versions follow [semver](https://semver.org). A release is a PR that bumps `version` in `package.json`:

```bash
bun pm version patch --no-git-tag-version   # or minor / major / prerelease
```

When that PR merges, the Release workflow sees a version without a tag, runs typecheck and tests, then tags `vX.Y.Z` on the merge commit and publishes a GitHub Release with generated notes. A version with a suffix such as `1.2.0-rc.1` is published as a prerelease. Installs on the default `release` auto-update channel pick it up within 15 minutes.
