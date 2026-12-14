#!/usr/bin/env node
/**
 * The display.ts copies match shared/display.ts by design (standalone packages).
 * A drift in one recording would make the others look like a different product.
 * The PGC payers' copies of shared/pgc/ and the identity examples' shared files are
 * held to the same rule.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { SHARED, sync } from "./sync-shared.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

// The identity examples share how a credential is issued in a stub run and how it is checked, so
// a session and a payment judge the same credential the same way.
const IDENTITY_APPS = ["jobs/identity/show-for-session", "jobs/identity/show-for-each-payment"];
const IDENTITY_SHARED = ["src/checks.ts", "src/stub-issuer.ts"];

function assertIdentical(copies) {
  const bodies = copies.map((rel) => readFileSync(join(root, rel), "utf8"));
  for (let i = 1; i < bodies.length; i++) {
    assert.equal(bodies[i], bodies[0], `${copies[i]} drifted from ${copies[0]}`);
  }
}

function findDisplayCopies(dir) {
  const found = [];
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === "node_modules") continue;
    const path = posix.join(dir, entry.name);
    if (entry.name === "src") {
      if (readdirSync(join(root, path)).includes("display.ts")) found.push(posix.join(path, "display.ts"));
    } else {
      found.push(...findDisplayCopies(path));
    }
  }
  return found;
}

for (const [source, copies] of Object.entries(SHARED)) {
  test(`every copy of ${source} matches it`, () => {
    const body = readFileSync(join(root, source), "utf8");
    for (const copy of copies) {
      assert.equal(readFileSync(join(root, copy), "utf8"), body, `${copy} differs from ${source}: edit ${source} and run npm run sync:shared`);
    }
  });
}

test("every app's display.ts is listed in scripts/sync-shared.mjs", () => {
  const listed = new Set(SHARED["shared/display.ts"]);
  const unlisted = [...findDisplayCopies("jobs"), ...findDisplayCopies("demos")].filter((path) => !listed.has(path));
  assert.deepEqual(unlisted, [], "add these to SHARED in scripts/sync-shared.mjs");
});

test("sync rewrites a drifted or missing copy, and --check only reports it", () => {
  const dir = mkdtempSync(join(tmpdir(), "sync-shared-"));
  try {
    mkdirSync(join(dir, "shared"));
    mkdirSync(join(dir, "a"));
    mkdirSync(join(dir, "b"));
    writeFileSync(join(dir, "shared/x.ts"), "source\n");
    writeFileSync(join(dir, "a/x.ts"), "drifted\n");
    const shared = { "shared/x.ts": ["a/x.ts", "b/x.ts"] };

    assert.deepEqual(sync({ root: dir, shared, check: true }), ["a/x.ts", "b/x.ts"]);
    assert.equal(readFileSync(join(dir, "a/x.ts"), "utf8"), "drifted\n");

    assert.deepEqual(sync({ root: dir, shared }), ["a/x.ts", "b/x.ts"]);
    assert.equal(readFileSync(join(dir, "a/x.ts"), "utf8"), "source\n");
    assert.equal(readFileSync(join(dir, "b/x.ts"), "utf8"), "source\n");
    assert.deepEqual(sync({ root: dir, shared, check: true }), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const file of IDENTITY_SHARED) {
  test(`the identity ${file} copies are identical`, () => assertIdentical(IDENTITY_APPS.map((app) => `${app}/${file}`)));
}
