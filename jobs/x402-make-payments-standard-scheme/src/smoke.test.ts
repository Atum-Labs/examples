/*
 * Copyright (c) 2026 Atum Labs, Inc.
 * SPDX-License-Identifier: MIT
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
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
  const { exitCode, output } = await runClient({ STUB_PENDING_ATTEMPTS: "3" });
  assert.equal(exitCode, 0, output);
  assert.match(output, /Deposit taken on Arbitrum Sepolia USDC/, output);
  assert.match(output, /Status: 200/, output);
});

test("a failed status check is retried rather than ending the run", async () => {
  const { exitCode, output } = await runClient({ STUB_FAULTS: "status-503-once" });
  assert.equal(exitCode, 0, output);
  assert.match(output, /A status check failed \(.*\); still waiting/, output);
  assert.match(output, /Merchant paid/, output);
});

test("an error after the submit exits 3 with the request id, never 1", async () => {
  const { exitCode, output } = await runClient({ STUB_FAULTS: "clock-fails" });
  assert.equal(exitCode, 3, output);
  assert.match(output, /A deposit may have been taken\. Re-run with REQUEST_ID=pmt_[0-9a-f]+/, output);
});

test("a refused submit exits 1 only when the gateway says the request id is unused", async () => {
  const cases: [Record<string, string>, number][] = [
    [{ STUB_FAULTS: "submit-refuses" }, 1],
    [{ STUB_FAULTS: "submit-refuses-bare" }, 3],
    [{ STUB_FAULTS: "submit-refuses-payment" }, 3],
    [{ STUB_FAULTS: "submit-fails" }, 3],
    [{ STUB_FAULTS: "submit-refuses", REQUEST_ID: "pmt_resumed" }, 3],
  ];
  for (const [env, expected] of cases) {
    const { exitCode, output } = await runClient(env);
    assert.equal(exitCode, expected, `${JSON.stringify(env)}\n${output}`);
    assert.match(output, /the gateway refused the payment/, output);
    if (expected === 3) assert.match(output, /Re-run with REQUEST_ID=pmt_[0-9a-z_]+|re-run with the same REQUEST_ID/i, output);
  }
});

test("a submit that times out or loses its connection exits 3 with the request id", async () => {
  const cases: [string, RegExp][] = [
    ["submit-hangs", /submit timed out; the payment may still have been accepted/],
    ["submit-drops", /did not complete/],
  ];
  for (const [fault, said] of cases) {
    const { exitCode, output } = await runClient({ STUB_FAULTS: fault });
    assert.equal(exitCode, 3, `${fault}\n${output}`);
    assert.match(output, said, output);
    assert.match(output, /Re-run with REQUEST_ID=pmt_[0-9a-f]+/, output);
  }
});

test("a garbled payment response falls through to the chain, which says the merchant was paid", async () => {
  const { exitCode, output } = await runClient({ STUB_FAULTS: "garbled-settle-header" });
  assert.equal(exitCode, 0, output);
  assert.match(output, /The transfer was used, so the merchant was paid in Base Sepolia USDC; its payment response didn't decode/, output);
  assert.match(output, /Report delivered/, output);
});

test("a resource that isn't JSON is printed as text", async () => {
  const { exitCode, output } = await runClient({ STUB_FAULTS: "text-resource" });
  assert.equal(exitCode, 0, output);
  assert.match(output, /Merchant paid/, output);
  assert.match(output, /Report delivered as text\./, output);
});

test("resuming after the merchant used the transfer reports it paid, with no refund claim", async () => {
  const { exitCode, output } = await runClient({ STUB_FAULTS: "already-paid", REQUEST_ID: "pmt_resumed" });
  assert.equal(exitCode, 3, output);
  assert.match(output, /already used: the merchant was paid/, output);
  assert.doesNotMatch(output, /refunded|Sending the transfer authorization/, output);
});

// A resumed run may already have a deposit, so no refusal may tell it to start over (exit 1).
test("resuming against an offer this run refuses exits 3, never 'nothing deposited'", async () => {
  const { exitCode, output } = await runClient({ REQUEST_ID: "pmt_resumed", MAX_AMOUNT: "1" });
  assert.equal(exitCode, 3, output);
  assert.match(output, /above this payer's limit of 1/, output);
  assert.match(output, /the run under REQUEST_ID=pmt_resumed may already have taken a deposit/, output);
  assert.doesNotMatch(output, /Nothing was signed or deposited/, output);
});

test("resuming with an incomplete config exits 3 with the request id", async () => {
  const { exitCode, output } = await runClient({ REQUEST_ID: "pmt_resumed", USE_STUB_GATEWAY: "false", MERCHANT_URL: "https://merchant.invalid/paid" });
  assert.equal(exitCode, 3, output);
  assert.match(output, /PRIVATE_KEY is required/, output);
  assert.match(output, /REQUEST_ID=pmt_resumed may already have taken a deposit/, output);
});

test("an invalid key exits 3 with the request id when resuming, 1 on a fresh run", async () => {
  const resumed = await runClient({ REQUEST_ID: "pmt_resumed", PRIVATE_KEY: "not-a-key" });
  assert.equal(resumed.exitCode, 3, resumed.output);
  assert.match(resumed.output, /PRIVATE_KEY is not a valid private key/, resumed.output);
  assert.match(resumed.output, /REQUEST_ID=pmt_resumed may already have taken a deposit/, resumed.output);
  assert.doesNotMatch(resumed.output, /not-a-key/, resumed.output);
  const fresh = await runClient({ PRIVATE_KEY: "not-a-key" });
  assert.equal(fresh.exitCode, 1, fresh.output);
  assert.match(fresh.output, /PRIVATE_KEY is not a valid private key/, fresh.output);
});

test("the payment names the given fulfillment proxy and source cap", async () => {
  const proxy = "0x0000000000000000000000000000000000000007";
  const { exitCode, output } = await runClient({ FULFILLMENT_PROXY: proxy, MAX_SOURCE_AMOUNT: "20000" });
  assert.equal(exitCode, 0, output);
  assert.match(output, /at most 0\.02\b/, output);
  assert.match(output, new RegExp(`Fulfillment proxy: ${proxy}`, "i"), output);
});

test("a fresh run that can't pay exits 1 before anything is signed", async () => {
  const badCap = await runClient({ MAX_SOURCE_AMOUNT: "1e3" });
  assert.equal(badCap.exitCode, 1, badCap.output);
  assert.match(badCap.output, /MAX_SOURCE_AMOUNT 1e3 is not an integer/, badCap.output);
  const refused = await runClient({ MAX_AMOUNT: "1" });
  assert.equal(refused.exitCode, 1, refused.output);
  assert.match(refused.output, /Nothing was signed or deposited/, refused.output);
});

test("a merchant that refuses or fails after the transfer is sent exits 3", async () => {
  const refused = await runClient({ STUB_FAULTS: "merchant-refuses" });
  assert.equal(refused.exitCode, 3, refused.output);
  assert.match(refused.output, /The merchant refused or did not answer \(402\), and the transfer is unused/, refused.output);
  const failed = await runClient({ STUB_FAULTS: "merchant-fails" });
  assert.equal(failed.exitCode, 3, failed.output);
  assert.match(failed.output, /The transfer was used, so the merchant was paid, but it answered 500/, failed.output);
});

test("a response cut off before the resource arrives exits 3, not 0", async () => {
  const { exitCode, output } = await runClient({ STUB_FAULTS: "body-cut" });
  assert.equal(exitCode, 3, output);
  assert.match(output, /The merchant's response was cut off/, output);
  assert.match(output, /Merchant paid/, output);
  assert.match(output, /The response was cut off before the resource arrived/, output);
  assert.doesNotMatch(output, /fulfilled/, output);
});

test("a transfer the merchant's verify would refuse is held, not sent", async () => {
  const { exitCode, output } = await runClient({ STUB_FAULTS: "verify-refuses" });
  assert.equal(exitCode, 3, output);
  assert.match(output, /the merchant's verify would refuse it \(invalid_exact_evm_insufficient_balance\)/, output);
  assert.doesNotMatch(output, /Sending the transfer authorization/, output);
});

test("when the merchant refuses and the chain can't be read, the output makes no refund claim", async () => {
  const { exitCode, output } = await runClient({ STUB_FAULTS: "merchant-refuses,used-read-fails" });
  assert.equal(exitCode, 3, output);
  assert.match(output, /reading whether the transfer was used failed/, output);
  assert.match(output, /Re-run with REQUEST_ID=/, output);
  assert.doesNotMatch(output, /refunded|transfer is unused/, output);
});

test("a failed payment is final: buying again needs a new request id", async () => {
  const { exitCode, output } = await runClient({ STUB_END_STATUS: "failed" });
  assert.equal(exitCode, 3, output);
  assert.match(output, /The payment is final\. .* buying again needs a new request id/, output);
  assert.doesNotMatch(output, /Check it later/, output);
});

test("a failed payment that still carries a transfer authorization is not sent to the merchant", async () => {
  const { exitCode, output } = await runClient({ STUB_FAULTS: "failed-authorized" });
  assert.equal(exitCode, 3, output);
  assert.match(output, /The payment failed, but a transfer authorization was issued .* it was not sent/, output);
  assert.match(output, /Don't pay again: the wallet admin checks it/, output);
  assert.doesNotMatch(output, /Sending the transfer authorization|signed a transfer authorization/, output);
});

test("a stub run never touches SOURCE_RPC_URL, even with a key set", async () => {
  let calls = 0;
  const rpc = createServer((_req, res) => {
    calls += 1;
    res.writeHead(500).end();
  });
  await new Promise<void>((resolve) => rpc.listen(0, "127.0.0.1", resolve));
  try {
    const { exitCode, output } = await runClient({
      PRIVATE_KEY: `0x${"11".repeat(32)}`,
      SOURCE_RPC_URL: `http://127.0.0.1:${(rpc.address() as AddressInfo).port}`,
    });
    assert.equal(exitCode, 0, output);
    assert.equal(calls, 0, output);
  } finally {
    await new Promise<void>((resolve) => rpc.close(() => resolve()));
  }
});

test("when no settlement operator delivers, nothing is sent to the merchant and the refund is named", async () => {
  const { exitCode, output } = await runClient({ STUB_NEVER_AUTHORIZE: "true" });
  assert.equal(exitCode, 3, output);
  assert.match(output, /No transfer authorization: the payment is refund_available/, output);
  assert.match(output, /No settlement operator delivered in time\. The deposit can be refunded/, output);
  assert.match(output, /Don't pay again until the refund has landed/, output);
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

test("real settlement refuses to start without a pinned fulfillment proxy", async () => {
  const { exitCode, output } = await runClient({
    USE_STUB_GATEWAY: "false",
    PRIVATE_KEY: `0x${"11".repeat(32)}`,
    MERCHANT_URL: "https://merchant.invalid/paid",
    FULFILLMENT_PROXY: "",
  });
  assert.equal(exitCode, 1, output);
  assert.match(output, /FULFILLMENT_PROXY is required for real settlement/, output);
  assert.doesNotMatch(output, /Requesting resource/, output);
});

test("another source token needs its own cap", async () => {
  const { exitCode, output } = await runClient({ SOURCE_ASSET: "0x000000000000000000000000000000000000dEaD", MAX_SOURCE_AMOUNT: "" });
  assert.equal(exitCode, 1, output);
  assert.match(output, /MAX_SOURCE_AMOUNT is required when SOURCE_ASSET is set/, output);
});
