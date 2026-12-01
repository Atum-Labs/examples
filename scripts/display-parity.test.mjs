#!/usr/bin/env node
/**
 * The display.ts copies are identical by design (standalone packages).
 * A drift in one recording would make the others look like a different product.
 * The identity examples' shared files are held to the same rule.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const COPIES = [
  "reference-implementations/mpp-make-payments/src/display.ts",
  "reference-implementations/mpp-accept-payments/src/display.ts",
  "reference-implementations/x402-make-payments/src/display.ts",
  "reference-implementations/x402-accept-payments/src/display.ts",
  "reference-implementations/pgc-make-payments/src/display.ts",
  "reference-implementations/identity/show-for-each-payment/src/display.ts",
  "reference-implementations/identity/show-for-session/src/display.ts",
];

// The identity examples share how a credential is issued in a stub run and how it is checked, so
// a session and a payment judge the same credential the same way.
const IDENTITY_APPS = ["reference-implementations/identity/show-for-session", "reference-implementations/identity/show-for-each-payment"];
const IDENTITY_SHARED = ["src/checks.ts", "src/stub-issuer.ts"];

function assertIdentical(copies) {
  const bodies = copies.map((rel) => readFileSync(join(root, rel), "utf8"));
  for (let i = 1; i < bodies.length; i++) {
    assert.equal(bodies[i], bodies[0], `${copies[i]} drifted from ${copies[0]}`);
  }
}

test("the display.ts copies are identical", () => assertIdentical(COPIES));

for (const file of IDENTITY_SHARED) {
  test(`the identity ${file} copies are identical`, () => assertIdentical(IDENTITY_APPS.map((app) => `${app}/${file}`)));
}
