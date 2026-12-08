/**
 * Regression guard for the Enzonic/Lambda crash:
 *
 *   Error: Cannot find module '@swc/helpers/_/_interop_require_default'
 *   Require stack: /var/task/node_modules/next/dist/shared/lib/constants.js
 *
 * Next 14.2 compiles its own CJS with that exact specifier
 * (`next/dist/shared/lib/constants.js:279`). The `_/` subpaths only exist from
 * @swc/helpers 0.5 onwards, and the package must be reachable from the app root
 * as a production dependency: a deploy that installs with `--omit=dev` or prunes
 * "unused" packages drops a transitive-only dependency, and the server then dies
 * on boot before it can listen on its port.
 *
 * These assertions fail in exactly those conditions, on a developer machine, so
 * the deploy never gets to find out.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const requireFromApp = createRequire(resolve(appRoot, "package.json"));

/** The literal string Next requires. Not a paraphrase: copied from Next 14.2. */
const SPECIFIER = "@swc/helpers/_/_interop_require_default";

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}

test("the exact @swc/helpers subpath Next requires resolves from the app root", () => {
  const resolved = requireFromApp.resolve(SPECIFIER);

  assert.match(resolved.replace(/\\/g, "/"), /@swc\/helpers\//);
});

test("@swc/helpers is 0.5 or newer, the first line that ships the _/ subpaths", () => {
  const pkg = readJson(requireFromApp.resolve("@swc/helpers/package.json"));
  const version = String(pkg.version);
  const [major, minor] = version.split(".").map(Number);

  assert.ok(
    major > 0 || minor >= 5,
    `@swc/helpers ${version} has no _/ subpaths; Next 14.2 needs 0.5+`
  );
});

test("it is a direct production dependency, so a pruning installer keeps it", () => {
  const pkg = readJson(resolve(appRoot, "package.json"));
  const deps = (pkg.dependencies ?? {}) as Record<string, string>;
  const devDeps = (pkg.devDependencies ?? {}) as Record<string, string>;

  assert.ok(deps["@swc/helpers"], "@swc/helpers must be in dependencies");
  assert.equal(devDeps["@swc/helpers"], undefined, "must not be a devDependency");
});

test("an override pins one 0.5+ copy for the whole tree, so a 0.4 cannot be hoisted", () => {
  const pkg = readJson(resolve(appRoot, "package.json"));
  const overrides = (pkg.overrides ?? {}) as Record<string, string>;

  assert.ok(overrides["@swc/helpers"], "overrides must pin @swc/helpers");
});
