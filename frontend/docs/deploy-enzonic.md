# Deploying on Enzonic (the `@swc/helpers` boot crash)

## The error

```
Error: Cannot find module '@swc/helpers/_/_interop_require_default'
Require stack:
- /var/task/node_modules/next/dist/shared/lib/constants.js
- /var/task/node_modules/next/dist/server/config.js
- /var/task/node_modules/next/dist/server/next.js
- /var/task/server.js
Node.js v22.23.5
[enzonic] server exited (1)
instance failed to start: server did not become healthy on port 3000
```

The "did not become healthy on port 3000" lines are the crash repeating, not a
second fault. Nothing ever listened, because the process died on its first
`require`.

## Why it happens

Next 14.2 compiles its own CommonJS and requires that exact specifier from
`next/dist/shared/lib/constants.js:279`:

```js
const _interop_require_default = require("@swc/helpers/_/_interop_require_default");
```

Two conditions make it fail:

1. **The `_/` subpaths only exist from `@swc/helpers` 0.5 onwards.** 0.4.x has
   `lib/_interop_require_default.js` and no `_/` directory at all, so the require
   cannot resolve even though a copy of the package is there.
2. **The package must be materialised in the deployed `node_modules`.** It is a
   transitive dependency of `next` only, so any packaging step that keeps direct
   dependencies but drops transitive ones (a traced bundle, a pnpm store copied
   without symlinks, a "slim" node_modules) removes it. `next` survives because
   it is declared here; `@swc/helpers` does not.

## What was measured, and what was not

Reproduced from this repo, on a clean tree, with real output:

| Scenario | `@swc/helpers/_/_interop_require_default` |
| --- | --- |
| `npm ci` (full) | resolves |
| `npm ci --omit=dev` (231 packages) | resolves |
| `next build` with `output: 'standalone'`, traced bundle | resolves, and `next/dist/shared/lib/constants.js` loads |

**Not reproduced from the repo.** Both install shapes and Next's own tracer keep
the package, so the copy is lost in Enzonic's own packaging step, not in this
build. That is why the fix below hardens the repo instead of pretending to patch
a build we can see.

## What the repo now guarantees

- `@swc/helpers` is a **direct production dependency** (`^0.5.5`), so any
  installer that keeps `dependencies` keeps it, and it sits at the top level
  where a non-symlinked copy still finds it.
- An **`overrides`** entry pins one 0.5+ copy for the whole tree, so a hoisted
  0.4.x from some future dependency cannot win.
- `experimental.outputFileTracingIncludes` in `next.config.mjs` puts the package
  into a traced bundle. In Next 14 this key must sit under `experimental`; at the
  top level it is ignored with an "Unrecognized key" warning.
- `app/__tests__/swc-helpers-resolution.test.ts` resolves the literal specifier
  Next uses, so a dependency change that breaks it fails locally, not on deploy.

## Enzonic settings to check

1. **Project root must be `frontend/`.** The repo root has no `package.json`
   (only `frontend/` and `backend/`), so a build that installs at the repo root
   installs nothing and packages whatever tree it finds.
2. Build command: `npm ci && npm run build`. Do not add `--omit=dev` to the
   install, and do not prune `node_modules` after the build.
3. Start command: `npm run start` (which runs `next start` on `$PORT`), or
   `node .next/standalone/server.js` if you deploy the standalone output. If you
   use standalone, copy `public/` and `.next/static` next to it.
4. Health check path: `/` answers 200 on this app, so port 3000 and the path
   already match.
5. Node 22 is fine. The version was never the problem.

## If it still fails after this

Check the artifact itself, not the log:

```bash
ls node_modules/@swc/helpers/_/_interop_require_default/package.json
node -e "console.log(require('@swc/helpers/package.json').version)"
```

A missing path or a 0.4.x version means the packager is still pruning. Add
`@swc/helpers` to that platform's include/keep list, or deploy the standalone
output, which the repo has already verified carries the file.
