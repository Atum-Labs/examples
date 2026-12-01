/*
 * Copyright (c) 2026 Atum Labs, Inc.
 * SPDX-License-Identifier: MIT
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

// Runs the real client as a separate process, exactly as a developer would, in stub mode: the
// in-process gateway and standard merchant, no chain, no funds. This catches the example's own
// wiring breaking (an import, an SDK bump, the signing flow) end to end.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP = path.resolve(HERE, "..");
// The client loads .env from its working directory; point it at nothing so a developer's
// real .env cannot leak into the test.
const NO_DOTENV = path.join(HERE, "no-such.env");

function runClient(env: Record<string, string>): Promise<{ exitCode: number; output: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(path.join(APP, "node_modules", ".bin", "tsx"), ["src/client.ts"], {
      cwd: APP,
      env: { ...process.env, DOTENV_CONFIG_PATH: NO_DOTENV, USE_STUB_GATEWAY: "true", PRIVATE_KEY: "", REQUEST_ID: "", ...env },
    });
    let output = "";
    child.stdout.on("data", (c: Buffer) => (output += c.toString()));
    child.stderr.on("data", (c: Buffer) => (output += c.toString()));
    child.once("error", reject);
    child.once("exit", (code) => resolve({ exitCode: code ?? 1, output }));
  });
}

test("stub flow: 402 -> request a transfer authorization -> pay the merchant -> 200", async () => {
  const { exitCode, output } = await runClient({});
  assert.equal(exitCode, 0, output);
  assert.match(output, /No PRIVATE_KEY set — signing this stub run with a throwaway key/, output);
  assert.match(output, /The merchant asks for 0\.01 Base Sepolia USDC/, output);
  assert.match(output, /pay from Arbitrum Sepolia USDC, at most 0\.0101/, output);
  assert.match(output, /requesting a transfer authorization/, output);
  assert.match(output, /The settlement operator signed a transfer authorization to the merchant/, output);
  assert.match(output, /Merchant paid in Base Sepolia USDC/, output);
  assert.match(output, /Status: 200/, output);
  assert.match(output, /Report delivered/, output);
});

test("waits through pending status checks until the authorization arrives", async () => {
  const { exitCode, output } = await runClient({ STUB_PENDING_CHECKS: "3" });
  assert.equal(exitCode, 0, output);
  assert.match(output, /Deposit taken on Arbitrum Sepolia USDC/, output);
  assert.match(output, /Status: 200/, output);
});

test("when no operator delivers, nothing is sent to the merchant and the refund is named", async () => {
  const { exitCode, output } = await runClient({ STUB_NEVER_AUTHORIZE: "true" });
  assert.equal(exitCode, 3, output);
  assert.match(output, /No transfer authorization: the payment is refund_available/, output);
  assert.match(output, /The deposit can be refunded/, output);
  assert.doesNotMatch(output, /Sending the transfer authorization/, output);
});

test("real settlement refuses to start without a key", async () => {
  const { exitCode, output } = await runClient({ USE_STUB_GATEWAY: "false", MERCHANT_URL: "https://merchant.invalid/paid" });
  assert.equal(exitCode, 1, output);
  assert.match(output, /PRIVATE_KEY is required in \.env for real settlement/, output);
});

test("real settlement refuses to start without a merchant", async () => {
  const { exitCode, output } = await runClient({
    USE_STUB_GATEWAY: "false",
    PRIVATE_KEY: `0x${"11".repeat(32)}`,
    MERCHANT_URL: "",
  });
  assert.equal(exitCode, 1, output);
  assert.match(output, /MERCHANT_URL is required/, output);
});
