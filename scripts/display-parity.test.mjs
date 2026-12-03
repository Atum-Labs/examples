#!/usr/bin/env node
/**
 * The six display.ts copies are identical by design (standalone packages).
 * A drift in one recording would make the others look like a different product.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const COPIES = [
  "jobs/mpp-make-payments/src/display.ts",
  "jobs/mpp-accept-payments/src/display.ts",
  "jobs/x402-make-payments-atum-scheme/src/display.ts",
  "jobs/x402-accept-payments/src/display.ts",
  "jobs/pgc-make-payments/src/display.ts",
  "jobs/x402-make-payments-standard-scheme/src/display.ts",
];

test("the six display.ts copies are identical", () => {
  const bodies = COPIES.map((rel) => readFileSync(join(root, rel), "utf8"));
  for (let i = 1; i < bodies.length; i++) {
    assert.equal(bodies[i], bodies[0], `${COPIES[i]} drifted from ${COPIES[0]}`);
  }
});
