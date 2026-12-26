# @zuiio/tooling

Shared development CLI scripts and base config presets for Zuiio projects (`tsrs` + `oxlint` + `oxfmt`).

## Install

```json
{
  "devDependencies": {
    "@zuiio/tooling": "github:themuuln/zuiio-tooling#v0.2.0"
  }
}
```

## CLI Bins

- `zuiio-heavy-lock` — cross-worktree heavy verification lock (`bin/heavy-lock.mjs`)
- `zuiio-test-lock` — run a command under the heavy verification lock (`bin/with-test-lock.mjs`)
- `zuiio-tailscale` — serve/tail local dev servers over Tailscale (`bin/with-tailscale.sh`)
- `zuiio-oxlint-changed` — run `TSRS_FAST=1 oxlint --type-aware --type-check` on changed files (`--no-type-check` optional)
- `zuiio-install-hooks` — enable `.githooks` via `core.hooksPath` when unset
- `zuiio-check-sizes` — open pages in Chrome and fail when controls in one row differ in height or centre line ([usage](#check-control-sizes))

## Check control sizes

Start the app, then pass the pages you changed:

```sh
pnpm exec zuiio-check-sizes --base http://localhost:3000 / /settings
```

No server? Pass the file: `zuiio-check-sizes index.html`.

Each page opens at 375px and 768px with touch and at 1280px with a mouse. The check measures what is painted, so raw markup and touch-only sizes count too.

| Exit code | Meaning |
|---|---|
| 0 | every row is consistent |
| 1 | controls in a row differ by more than 1px |
| 2 | a page could not be checked (error, redirect, no controls) |

- Fix a failure by using the same component and size token across the row, with the height on the outer box.
- `--within "<selector>"` checks one part of a page; `--storage-state <file>` opens signed-in pages.
- For a deliberate difference, add `data-size-ok="reason"` to the control or row.
- Needs Google Chrome (or `CHROME_PATH`) and `playwright-core`, `playwright` or `@playwright/test` in the project.

## JS/TS Export

- `@zuiio/tooling/control-sizes` — `measureControlRows`, for `locator.evaluate` in your own Playwright tests
- `@zuiio/tooling/heavy-lock` — programmatic `withHeavyLock`, `acquireHeavyLock`, `releaseHeavyLock`, `inspectLock`, `runUnderHeavyLock` (with `.d.mts` types)

## Config Presets

- `@zuiio/tooling/oxlint/base.json`
- `@zuiio/tooling/oxfmt/base.json`
- `@zuiio/tooling/tsconfig/base.json`
- `@zuiio/tooling/tsconfig/nextjs.json`
- `@zuiio/tooling/tsconfig/worker.json`
- `@zuiio/tooling/tsconfig/expo.json`
