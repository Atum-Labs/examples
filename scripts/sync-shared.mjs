#!/usr/bin/env node
/**
 * Copies each file under shared/ into the apps that keep a copy of it.
 *
 *   npm run sync:shared            write the copies
 *   npm run sync:shared -- --check change nothing; exit 1 if a copy differs
 *
 * Every app is a standalone package (no workspaces), so it can't import from the
 * repo root: a copy is committed in each one and runs without this repo around it.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

export const SHARED = {
  "shared/display.ts": [
    "jobs/mpp-make-payments/src/display.ts",
    "jobs/mpp-accept-payments/src/display.ts",
    "jobs/x402-make-payments/src/display.ts",
    "jobs/x402-accept-payments/src/display.ts",
    "jobs/pgc-make-payments/src/display.ts",
    "jobs/pgc-make-payments-with-quote/src/display.ts",
    "jobs/x402-make-payments-standard-scheme/src/display.ts",
    "jobs/identity/show-for-each-payment/src/display.ts",
    "jobs/identity/show-for-session/src/display.ts",
    "demos/bring-your-own-credential/src/display.ts",
  ],
  ...Object.fromEntries(
    ["setup.ts", "purchase.ts", "stub-gateway.ts", "stub-auth.ts"].map((file) => [
      `shared/pgc/${file}`,
      [`jobs/pgc-make-payments/src/${file}`, `jobs/pgc-make-payments-with-quote/src/${file}`],
    ]),
  ),
};

/** Returns the copies that differ from their source; writes them unless `check` is set. */
export function sync({ root = repoRoot, shared = SHARED, check = false } = {}) {
  const drifted = [];
  for (const [source, copies] of Object.entries(shared)) {
    const body = readFileSync(join(root, source), "utf8");
    for (const copy of copies) {
      let current = null;
      try {
        current = readFileSync(join(root, copy), "utf8");
      } catch (err) {
        if (err.code !== "ENOENT") throw err;
      }
      if (current === body) continue;
      drifted.push(copy);
      if (!check) writeFileSync(join(root, copy), body);
    }
  }
  return drifted;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const check = process.argv.includes("--check");
  const drifted = sync({ check });
  if (check && drifted.length) {
    console.error(`These copies differ from shared/. Run npm run sync:shared:\n  ${drifted.join("\n  ")}`);
    process.exit(1);
  }
  console.log(drifted.length ? `Updated:\n  ${drifted.join("\n  ")}` : "Every copy matches shared/.");
}
