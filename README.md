# @zuiio/tooling

Shared development CLI scripts and base config presets for Zuiio projects (`tsrs` + `oxlint` + `oxfmt`).

## Install

```json
{
  "devDependencies": {
    "@zuiio/tooling": "github:themuuln/zuiio-tooling#v0.1.0"
  }
}
```

## CLI Bins

- `zuiio-heavy-lock` — cross-worktree heavy verification lock (`bin/heavy-lock.mjs`)
- `zuiio-test-lock` — run a command under the heavy verification lock (`bin/with-test-lock.mjs`)
- `zuiio-tailscale` — serve/tail local dev servers over Tailscale (`bin/with-tailscale.sh`)
- `zuiio-oxlint-changed` — run `TSRS_FAST=1 oxlint --type-aware --type-check` on changed files (`--no-type-check` optional)
- `zuiio-install-hooks` — enable `.githooks` via `core.hooksPath` when unset

## JS/TS Export

- `@zuiio/tooling/heavy-lock` — programmatic `withHeavyLock`, `acquireHeavyLock`, `releaseHeavyLock`, `inspectLock`, `runUnderHeavyLock` (with `.d.mts` types)

## Config Presets

- `@zuiio/tooling/oxlint/base.json`
- `@zuiio/tooling/oxfmt/base.json`
- `@zuiio/tooling/tsconfig/base.json`
- `@zuiio/tooling/tsconfig/nextjs.json`
- `@zuiio/tooling/tsconfig/worker.json`
- `@zuiio/tooling/tsconfig/expo.json`
