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
import { createHash, createPublicKey, randomBytes, verify, type JsonWebKey } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { ethers } from "ethers";
import { PaymentGatewayClient, assetChainId, createSenderSigner } from "@atumlabs/payment-gateway-client";
import { verifyDeclaration, type SignedDeclaration } from "@atumlabs/payment-gateway-client/signing";
import { startStubGateway } from "./stub-gateway.js";
import { startStubAuth, stubCredential } from "./stub-auth.js";

// Runs the real pgc-make-payments client as a separate process, exactly as a
// developer would, against its in-process stub gateway. This catches the
// example's own wiring breaking (an import path, an SDK version bump, the
// offline signing flow) without needing a hosted gateway, funds, or a key —
// the client signs a Permit2 authorization off-chain, so no chain interaction
// happens here.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLIENT_DIR = path.resolve(HERE, "..");

// The client `import "dotenv/config"`s, which loads the .env in its working
// directory. Point every spawned process at a path that does not exist so dotenv
// loads nothing and the test stays hermetic — a developer's real .env can't leak in.
const NO_DOTENV = path.join(HERE, "no-such.env");

function tsxBin(dir: string): string {
  return path.join(dir, "node_modules", ".bin", "tsx");
}

function randomPrivateKey(): string {
  return `0x${randomBytes(32).toString("hex")}`;
}

interface RunResult {
  exitCode: number;
  output: string;
}

// The amount settings are read from the environment, so a developer shell that exports
// either one would silently change what these cases test. Strip both from the inherited
// environment and set only the ones a case names — "unset" has to mean absent, not "".
const AMOUNT_VARS = ["FULFILLMENT_AMOUNT", "MAX_SOURCE_AMOUNT"] as const;
// Likewise the session settings: a shell that exports USE_SESSION_TOKEN would turn every case
// into a session run.
const SESSION_VARS = ["USE_SESSION_TOKEN", "AUTH_URL", "CREDENTIAL_FILE", "STUB_AUTH_REFUSE"] as const;

const QUOTE = "src/quote.ts";
const runQuote = (env: Record<string, string>) => runClient(env, QUOTE);

function runClient(env: Record<string, string>, script = "src/client.ts"): Promise<RunResult> {
  const childEnv: NodeJS.ProcessEnv = { ...process.env, DOTENV_CONFIG_PATH: NO_DOTENV };
  for (const name of [...AMOUNT_VARS, ...SESSION_VARS]) delete childEnv[name];
  Object.assign(childEnv, env);
  return new Promise((resolve, reject) => {
    const client = spawn(tsxBin(CLIENT_DIR), [script], {
      cwd: CLIENT_DIR,
      env: childEnv,
    });
    let output = "";
    client.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
    client.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
    client.once("error", reject);
    client.once("exit", (code) => resolve({ exitCode: code ?? 1, output }));
  });
}

const STUB_ENV = {
  USE_STUB_GATEWAY: "true",
  RPC_URL: "",
  DEST_ADDRESS: "",
  GATEWAY_URL: "",
};

test("stub flow: prepare -> sign -> submit -> completed", async () => {
  const result = await runClient({ ...STUB_ENV, PRIVATE_KEY: randomPrivateKey() });
  assert.equal(result.exitCode, 0, `client exited non-zero:\n${result.output}`);
  assert.match(result.output, /settled\. — payment pay_stub_/, `expected a settled payment:\n${result.output}`);
  assert.match(
    result.output,
    /Request pmt_[0-9a-f]{20}/,
    `expected a generated request id:\n${result.output}`,
  );
});

// The exact lines a stub run prints. Integrators and the e2e log checks read this output, so a
// change to it has to be a decision, not a side effect of a refactor. The stub's knobs are pinned,
// so a shell that sets them (npm run test:smoke:pending) cannot change the lines.
const PAYER_KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
const EXACT_STUB_ENV = {
  ...STUB_ENV,
  STUB_PENDING_ATTEMPTS: "0",
  STUB_FINALIZING_CHECKS: "0",
  STUB_SETTLE_AS: "completed",
  PRIVATE_KEY: PAYER_KEY,
  REQUEST_ID: "pmt_golden",
};

test("pay's stub output is unchanged", async () => {
  const plain = await runClient(EXACT_STUB_ENV);
  assert.equal(plain.exitCode, 0, plain.output);
  assert.deepEqual(plain.output.split("\n"), [
    "",
    "⚡  ATUM · Payment Gateway client · stub  ·  no funds",
    "🎯  Request pmt_golden",
    "🛣️  0.05 pathUSD  ·  Base Sepolia USDC → Tempo (Moderato) pathUSD",
    "📡  Requesting payment via stub gateway",
    "  ✅  Payment settled. — payment pay_stub_0000000000000000",
    "   Destination  Tempo (Moderato) pathUSD — arrived (stub)",
    "Status: completed",
    "",
  ]);

  const session = await runClient({ ...EXACT_STUB_ENV, USE_SESSION_TOKEN: "true", STUB_PENDING_ATTEMPTS: "1" });
  assert.equal(session.exitCode, 0, session.output);
  assert.deepEqual(session.output.split("\n"), [
    "",
    "⚡  ATUM · Payment Gateway client · stub  ·  no funds",
    "🎫  Session token for 0x70997970C51812dc3A010C7d01b50e0d17dc79C8, sent on every gateway call",
    "🎯  Request pmt_golden",
    "🛣️  0.05 pathUSD  ·  Base Sepolia USDC → Tempo (Moderato) pathUSD",
    "📡  Requesting payment via stub gateway",
    "🔏  Payment request signed by 0x70997970C51812dc3A010C7d01b50e0d17dc79C8, the session's wallet",
    "  ⏳  still settling — waiting",
    "  ✅  Payment settled. — payment pay_stub_0000000000000000",
    "   Destination  Tempo (Moderato) pathUSD — arrived (stub)",
    "Status: completed",
    "    5 of 5 gateway calls carried the key-bound session token and a proof",
    "",
  ]);
});

test("a still-settling payment is collected by waiting on the same request id", async () => {
  const result = await runClient({
    ...STUB_ENV,
    PRIVATE_KEY: randomPrivateKey(),
    STUB_PENDING_ATTEMPTS: "2",
  });
  assert.equal(result.exitCode, 0, `client exited non-zero:\n${result.output}`);
  assert.match(result.output, /still settling/, `expected the pending wait to be reported:\n${result.output}`);
  assert.match(result.output, /settled\. — payment pay_stub_/, `expected the wait to settle:\n${result.output}`);
});

// A payment can fail without ever being merely "pending" — the gateway settles it
// terminally and there is nothing to deliver. Previously untested: client.ts's
// `outcome.status !== "completed"` branch, which is exactly what a real user hits
// when a payment actually fails.
test("a payment that settles as failed surfaces as a terminal error, not a silent success", async () => {
  const result = await runClient({
    ...STUB_ENV,
    PRIVATE_KEY: randomPrivateKey(),
    STUB_SETTLE_AS: "failed",
  });
  assert.notEqual(result.exitCode, 0, `expected a non-zero exit for a failed settlement:\n${result.output}`);
  assert.match(
    result.output,
    /failed and nothing was delivered/,
    `expected the terminal-failure error naming what happened:\n${result.output}`,
  );
});

// The payout is shown as soon as it is on chain (finalizing), once, and the run still ends on
// the final status. The submit answers pending, so the finalizing answers arrive during the wait.
test("shows the payout while it is finalizing, then reports completed", async () => {
  const result = await runClient({
    ...STUB_ENV,
    PRIVATE_KEY: randomPrivateKey(),
    STUB_PENDING_ATTEMPTS: "1",
    STUB_FINALIZING_CHECKS: "2",
  });
  assert.equal(result.exitCode, 0, `client exited non-zero:\n${result.output}`);
  const notFinal = result.output.indexOf("payout on chain, not yet final (finalizing)");
  const completed = result.output.indexOf("Status: completed");
  assert.ok(notFinal !== -1, `expected the payout while finalizing:\n${result.output}`);
  assert.ok(completed > notFinal, `expected Status: completed after the payout:\n${result.output}`);
  assert.equal(result.output.match(/Payment settled\./g)?.length, 1, `the payout is shown once:\n${result.output}`);
});

// A run whose wait ends with the payout on chain but not yet final exits 5 and prints the command
// that resumes it. The gateway counts a signed request's signer beside its request id, so a payment
// started in session mode is the same payment only when it is resumed in session mode: the printed
// command carries USE_SESSION_TOKEN=true exactly when the run had it, and the script that started it.
for (const [script, session] of [["pay", false], ["pay", true], ["quote", false], ["quote", true]] as const) {
  test(`a ${session ? "session" : "plain"} ${script} run that ends finalizing prints a resume command ${session ? "with" : "without"} USE_SESSION_TOKEN=true`, async () => {
    const result = await runClient({
      ...STUB_ENV,
      PRIVATE_KEY: randomPrivateKey(),
      STUB_PENDING_ATTEMPTS: "0", // finalizing from the submit, so the short wait ends finalizing
      STUB_FINALIZING_CHECKS: "1000",
      STUB_WAIT_BUDGET_MS: "200",
      ...(session ? { USE_SESSION_TOKEN: "true" } : {}),
    }, script === "pay" ? undefined : QUOTE);
    assert.equal(result.exitCode, 5, `expected exit 5, paid but not yet final:\n${result.output}`);
    const hint = result.output.match(/re-run with (.+) to wait again/);
    assert.ok(hint, `expected the resume command:\n${result.output}`);
    if (session) {
      assert.equal(hint[1].replace(/pmt_[0-9a-f]+/, "pmt_ID"), `USE_SESSION_TOKEN=true REQUEST_ID=pmt_ID npm run ${script}`);
    } else {
      assert.equal(hint[1].replace(/pmt_[0-9a-f]+/, "pmt_ID"), `REQUEST_ID=pmt_ID npm run ${script}`);
    }
  });
}

// A payment waiting on its refund is not final: a late delivery can still complete it. The
// payer must be told not to pay again, and how to reach the refund, by the payment's id.
test("a payment waiting on its refund names the payment and says not to pay again", async () => {
  const result = await runClient({
    ...STUB_ENV,
    PRIVATE_KEY: randomPrivateKey(),
    STUB_SETTLE_AS: "refund_available",
  });
  assert.notEqual(result.exitCode, 0, `a refund is not a delivery:\n${result.output}`);
  assert.match(result.output, /payment pay_stub_\w+ is refund_available/, `expected the payment id:\n${result.output}`);
  assert.match(result.output, /Do not pay again/, `expected the warning:\n${result.output}`);
  assert.match(result.output, /npx payment-status pay_stub_\w+/, `expected how to read the refund:\n${result.output}`);
  assert.doesNotMatch(result.output, /Status: completed/, `must not report completion:\n${result.output}`);
});

test("a refunded payment surfaces as terminal, not as a success", async () => {
  const result = await runClient({
    ...STUB_ENV,
    PRIVATE_KEY: randomPrivateKey(),
    STUB_SETTLE_AS: "refunded",
  });
  assert.notEqual(result.exitCode, 0, `a refund is not a delivery:\n${result.output}`);
  assert.match(result.output, /refunded and nothing was delivered/, `expected the terminal error:\n${result.output}`);
  assert.doesNotMatch(result.output, /Status: completed/, `must not report completion:\n${result.output}`);
});

test("resuming a payment reuses its request id instead of generating a new one", async () => {
  const requestId = "pmt_resumed_0123456789";
  const result = await runClient({
    ...STUB_ENV,
    PRIVATE_KEY: randomPrivateKey(),
    REQUEST_ID: requestId,
  });
  assert.equal(result.exitCode, 0, `client exited non-zero:\n${result.output}`);
  assert.match(
    result.output,
    new RegExp(`Request ${requestId}`),
    `REQUEST_ID must name the payment verbatim:\n${result.output}`,
  );
});

// The test above only proves the client READS REQUEST_ID into the outgoing request — it
// spawns one client against its own private, per-process stub, so it cannot prove the
// gateway actually treats a resumed payment idempotently. This test proves that: it starts
// ONE stub gateway shared by two separate client processes (mirroring how a real gateway
// is shared across runs), submits under a request id, kills that process the moment its
// own submission is confirmed accepted (simulating a crash mid-poll, not a slow payment),
// then reruns under the SAME request id against the SAME still-running stub and asserts the
// gateway hands back the original payment (`idempotent_replay: true`) instead of the client
// silently creating a second one.
test("a payment interrupted mid-poll is resumed via REQUEST_ID and hands back the original payment, not a second charge", async () => {
  // pendingAttempts: 1 — the first status check (which prints "still settling", our kill
  // signal) leaves the payment just short of terminal. By the time the second run resubmits,
  // that one check already used up the only pending attempt, so the resubmission itself
  // resolves as terminal immediately — no arbitrary sleep needed to make this test fast.
  const stub = await startStubGateway({ pendingAttempts: 1 });
  try {
    const requestId = `pmt_resume_${randomBytes(6).toString("hex")}`;
    const sharedEnv = {
      USE_STUB_GATEWAY: "false", // so the client points at OUR shared stub instead of spinning its own
      GATEWAY_URL: stub.url,
      RPC_URL: "",
      DEST_ADDRESS: "0x0000000000000000000000000000000000000001",
      PRIVATE_KEY: randomPrivateKey(),
      REQUEST_ID: requestId,
    };

    const firstEnv: NodeJS.ProcessEnv = { ...process.env, DOTENV_CONFIG_PATH: NO_DOTENV };
    for (const name of AMOUNT_VARS) delete firstEnv[name];
    Object.assign(firstEnv, sharedEnv);

    let firstOutput = "";
    await new Promise<void>((resolve, reject) => {
      // detached: true puts the child in its own process group, so we can kill that
      // WHOLE group below — tsx runs the client as a subprocess of this immediate
      // child, and a plain firstRun.kill() only reaches the tsx launcher, leaving the
      // real client process (mid-poll, holding a connection to our stub gateway)
      // running for up to its full 120s wait budget after our own "kill" returns.
      const firstRun = spawn(tsxBin(CLIENT_DIR), ["src/client.ts"], {
        cwd: CLIENT_DIR,
        env: firstEnv,
        detached: true,
      });
      const onChunk = (chunk: Buffer) => {
        firstOutput += chunk.toString();
        // The exact moment the payment is confirmed accepted server-side, and before it
        // could possibly reach a terminal outcome — killing here is the "process died
        // mid-settlement" this test exists to simulate, not "the payment finished".
        if (firstOutput.includes("still settling") && firstRun.pid) {
          try {
            process.kill(-firstRun.pid, "SIGKILL");
          } catch {
            firstRun.kill("SIGKILL"); // process already gone, or no permission to signal the group
          }
        }
      };
      firstRun.stdout.on("data", onChunk);
      firstRun.stderr.on("data", onChunk);
      firstRun.once("error", reject);
      firstRun.once("exit", () => resolve());
    });

    assert.deepEqual(
      stub.submitted(),
      [requestId],
      `expected exactly one submission before the simulated crash:\n${firstOutput}`,
    );

    const resumed = await runClient(sharedEnv);
    assert.equal(resumed.exitCode, 0, `resumed run exited non-zero:\n${resumed.output}`);
    assert.match(
      resumed.output,
      /handed back existing payment .* — nothing additional was charged/,
      `expected the gateway's idempotent replay to be reported, not a fresh charge:\n${resumed.output}`,
    );
    assert.match(resumed.output, /settled\. — payment pay_stub_/, `expected the resumed run to settle:\n${resumed.output}`);
    assert.deepEqual(
      stub.submitted(),
      [requestId, requestId],
      "expected the SAME request id on both submissions — a different one would mean this paid twice",
    );
  } finally {
    await stub.close();
  }
});

// A stub run signs offline and never touches a chain, so it needs a well-formed key
// rather than a funded one. Generating one keeps `npm run pay` working on a first
// run instead of stopping it to go and produce a key by hand.
test("stub run with no PRIVATE_KEY signs with a generated throwaway key", async () => {
  const result = await runClient({ ...STUB_ENV, PRIVATE_KEY: "" });
  assert.equal(result.exitCode, 0, `client exited non-zero:\n${result.output}`);
  assert.match(result.output, /settled\. — payment pay_stub_/, `expected a settled payment:\n${result.output}`);
  assert.match(
    result.output,
    /No PRIVATE_KEY set — signing this stub run with a throwaway key \(0x[0-9a-fA-F]{40}\)/,
    `expected the generated-key notice naming the address:\n${result.output}`,
  );
});

// Real settlement is the case where a generated key is the wrong answer: it would be
// an unfunded address, and the failure would surface as a reverted transaction rather
// than the missing config that caused it. RPC_URL (or USE_STUB_GATEWAY=false) is what
// marks the run as real.
test("exits with an error when PRIVATE_KEY is missing and RPC_URL is set", async () => {
  const result = await runClient({
    ...STUB_ENV,
    PRIVATE_KEY: "",
    RPC_URL: "http://127.0.0.1:1",
  });
  assert.notEqual(result.exitCode, 0, `expected a non-zero exit:\n${result.output}`);
  assert.match(
    result.output,
    /PRIVATE_KEY is required in \.env for real settlement/,
    `expected the missing-key error:\n${result.output}`,
  );
});

test("exits with an error when PRIVATE_KEY is missing and USE_STUB_GATEWAY=false", async () => {
  const result = await runClient({
    USE_STUB_GATEWAY: "false",
    PRIVATE_KEY: "",
    RPC_URL: "",
    DEST_ADDRESS: "0x0000000000000000000000000000000000000001",
  });
  assert.notEqual(result.exitCode, 0, `expected a non-zero exit:\n${result.output}`);
  assert.match(
    result.output,
    /PRIVATE_KEY is required in \.env for real settlement/,
    `expected the missing-key error:\n${result.output}`,
  );
});

function runStubWithAmounts(amounts: Partial<Record<(typeof AMOUNT_VARS)[number], string>>): Promise<RunResult> {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    DOTENV_CONFIG_PATH: NO_DOTENV,
    ...STUB_ENV,
    PRIVATE_KEY: randomPrivateKey(),
  };
  for (const name of AMOUNT_VARS) delete env[name];
  Object.assign(env, amounts);
  return new Promise((resolve, reject) => {
    const client = spawn(tsxBin(CLIENT_DIR), ["src/client.ts"], { cwd: CLIENT_DIR, env });
    let output = "";
    client.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
    client.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
    client.once("error", reject);
    client.once("exit", (code) => resolve({ exitCode: code ?? 1, output }));
  });
}

const SETTLED = /settled\. — payment pay_stub_/;

// The spend cap is signed into the Permit2, so it must be a deliberate choice. Once the
// payer moves off the default fulfillment amount, any cap derived for them would be a
// guess about fees — refuse to run rather than sign one.
test("a custom FULFILLMENT_AMOUNT without MAX_SOURCE_AMOUNT is refused before anything is signed", async () => {
  const result = await runStubWithAmounts({ FULFILLMENT_AMOUNT: "60000" });
  assert.notEqual(result.exitCode, 0, `expected a non-zero exit:\n${result.output}`);
  assert.match(result.output, /MAX_SOURCE_AMOUNT/, `expected the error to name MAX_SOURCE_AMOUNT:\n${result.output}`);
  assert.doesNotMatch(result.output, SETTLED, `a refused payment must not settle:\n${result.output}`);
});

// This spawns its own stub inside the client, so it proves the explicit pair is accepted
// end to end; the verbatim test below checks the submitted body.
test("a custom FULFILLMENT_AMOUNT with an explicit MAX_SOURCE_AMOUNT settles", async () => {
  const result = await runStubWithAmounts({ FULFILLMENT_AMOUNT: "60000", MAX_SOURCE_AMOUNT: "60012" });
  assert.equal(result.exitCode, 0, `client exited non-zero:\n${result.output}`);
  assert.match(result.output, SETTLED, `expected a settled payment:\n${result.output}`);
});

// The cap is an integer count of the source token's smallest units. Zero authorizes
// nothing, a leading zero is ambiguous, and a decimal is a unit mix-up — each must be
// rejected up front rather than signed.
for (const malformed of ["abc", "0", "01", "1.5"]) {
  test(`a malformed MAX_SOURCE_AMOUNT (${JSON.stringify(malformed)}) is rejected`, async () => {
    const result = await runStubWithAmounts({ MAX_SOURCE_AMOUNT: malformed });
    assert.notEqual(result.exitCode, 0, `expected a non-zero exit:\n${result.output}`);
    assert.match(result.output, /MAX_SOURCE_AMOUNT/, `expected the error to name MAX_SOURCE_AMOUNT:\n${result.output}`);
  });
}

// The cap the payer names must be the cap the gateway is asked to settle under — not one
// the SDK re-derives on its own. 61000 is deliberately not what a fee-based derivation
// from 60000 would produce, so only a client that forwards MAX_SOURCE_AMOUNT verbatim can
// make the submitted body match. A shared stub is used because it is the only way to see
// the submitted body from the test process.
test("an explicit MAX_SOURCE_AMOUNT is submitted to the gateway verbatim as the spend cap", async () => {
  const stub = await startStubGateway();
  try {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      DOTENV_CONFIG_PATH: NO_DOTENV,
      USE_STUB_GATEWAY: "false", // so the client points at OUR shared stub instead of spinning its own
      GATEWAY_URL: stub.url,
      RPC_URL: "",
      DEST_ADDRESS: "0x0000000000000000000000000000000000000001",
      PRIVATE_KEY: randomPrivateKey(),
    };
    for (const name of AMOUNT_VARS) delete env[name];
    Object.assign(env, { FULFILLMENT_AMOUNT: "60000", MAX_SOURCE_AMOUNT: "61000" });

    const result = await new Promise<RunResult>((resolve, reject) => {
      const client = spawn(tsxBin(CLIENT_DIR), ["src/client.ts"], { cwd: CLIENT_DIR, env });
      let output = "";
      client.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
      client.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
      client.once("error", reject);
      client.once("exit", (code) => resolve({ exitCode: code ?? 1, output }));
    });

    assert.equal(result.exitCode, 0, `client exited non-zero:\n${result.output}`);
    assert.match(result.output, SETTLED, `expected a settled payment:\n${result.output}`);
    const requests = stub.submittedRequests();
    assert.equal(requests.length, 1, `expected exactly one submission:\n${result.output}`);
    assert.equal(requests[0].fulfillment_amount, "60000");
    assert.equal(requests[0].max_source_amount, "61000");
  } finally {
    await stub.close();
  }
});

// A request id names one payment for good: re-running it with other amounts is a different
// payment, and the gateway refuses it. The run must say so rather than print the raw refusal.
test("re-using a request id for different amounts is refused, naming why", async () => {
  const stub = await startStubGateway();
  try {
    const shared = {
      USE_STUB_GATEWAY: "false", // so the client points at OUR shared stub instead of spinning its own
      GATEWAY_URL: stub.url,
      RPC_URL: "",
      DEST_ADDRESS: "0x0000000000000000000000000000000000000001",
      PRIVATE_KEY: randomPrivateKey(),
      REQUEST_ID: `pmt_terms_${randomBytes(6).toString("hex")}`,
      FULFILLMENT_AMOUNT: "60000",
    };
    const first = await runClient({ ...shared, MAX_SOURCE_AMOUNT: "60012" });
    assert.equal(first.exitCode, 0, first.output);

    const second = await runClient({ ...shared, MAX_SOURCE_AMOUNT: "61000" });
    assert.equal(second.exitCode, 1, second.output);
    assert.match(second.output, /already identifies a payment with different economics/);
    assert.doesNotMatch(second.output, /Status: completed/);
  } finally {
    await stub.close();
  }
});

// Approving on another chain than the corridor's would let the deposit revert at settlement.
test("an RPC_URL on another chain is refused before anything is approved or requested", async () => {
  const rpcCalls: string[] = [];
  const rpc = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk: Buffer) => (raw += chunk.toString()));
    req.on("end", () => {
      const body = JSON.parse(raw) as { id: number; method: string } | { id: number; method: string }[];
      const answer = (call: { id: number; method: string }) => {
        rpcCalls.push(call.method);
        return { jsonrpc: "2.0", id: call.id, result: "0x1" }; // Ethereum mainnet, not Base Sepolia
      };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(Array.isArray(body) ? body.map(answer) : answer(body)));
    });
  });
  await new Promise<void>((resolve) => rpc.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = rpc.address() as AddressInfo;
    const result = await runClient({ ...STUB_ENV, PRIVATE_KEY: randomPrivateKey(), RPC_URL: `http://127.0.0.1:${port}` });
    assert.equal(result.exitCode, 1, result.output);
    assert.match(result.output, /RPC_URL is chain 1, but this payment settles on eip155:84532/);
    assert.doesNotMatch(result.output, /Requesting payment/);
    assert.deepEqual([...new Set(rpcCalls)], ["eth_chainId"], "nothing but the chain id is read, nothing sent");
  } finally {
    rpc.closeAllConnections();
    await new Promise<void>((resolve) => rpc.close(() => resolve()));
  }
});

// --- Session tokens (USE_SESSION_TOKEN=true) --------------------------------------
// These run the client against a stub gateway and a stub authorization service started here,
// so the test reads what each gateway call carried rather than what the client printed.

// The settings a run against our own stubs needs, with a credential issued to its payer.
function sessionRun(gatewayUrl: string, authUrl: string): Record<string, string> {
  const privateKey = randomPrivateKey();
  const file = path.join(mkdtempSync(path.join(tmpdir(), "pgc-session-")), "credential.json");
  writeFileSync(file, JSON.stringify(stubCredential(new ethers.Wallet(privateKey).address)));
  return {
    USE_STUB_GATEWAY: "false", // so the client points at OUR stubs instead of spinning its own
    GATEWAY_URL: gatewayUrl,
    RPC_URL: "",
    DEST_ADDRESS: "0x0000000000000000000000000000000000000001",
    PRIVATE_KEY: privateKey,
    USE_SESSION_TOKEN: "true",
    AUTH_URL: authUrl,
    CREDENTIAL_FILE: file,
  };
}

// A DPoP proof's claims, after checking it is signed by the key in its own header.
function verifiedProof(proof: string): { htm: string; htu: string; ath: string } {
  const [h, p, sig] = proof.split(".");
  const header = JSON.parse(Buffer.from(h, "base64url").toString("utf8")) as { jwk: JsonWebKey };
  const key = createPublicKey({ key: header.jwk, format: "jwk" });
  const ok = verify("sha256", Buffer.from(`${h}.${p}`), { key, dsaEncoding: "ieee-p1363" }, Buffer.from(sig, "base64url"));
  assert.ok(ok, "the proof does not verify under the key in its own header");
  return JSON.parse(Buffer.from(p, "base64url").toString("utf8")) as { htm: string; htu: string; ath: string };
}

test("a session run sends the token on prepare, submit and every status check", async () => {
  const gateway = await startStubGateway({ pendingAttempts: 1 });
  const auth = await startStubAuth();
  try {
    const result = await runClient(sessionRun(gateway.url, auth.url));
    assert.equal(result.exitCode, 0, `client exited non-zero:\n${result.output}`);

    const calls = gateway.calls();
    assert.ok(calls.some((c) => c.call === "POST /v1/payments"), "expected a submit");
    assert.ok(calls.some((c) => /^GET \/v1\/payments\/.+\/status$/.test(c.call)), "expected a status check");
    assert.equal(auth.tokensIssued.length, 1, "one session covers the whole payment");
    const token = auth.tokensIssued[0];
    for (const call of calls) {
      // Bound to the client's key: DPoP, with a proof made for this very call.
      assert.equal(call.authorization, `DPoP ${token}`, `${call.call} went without the token`);
      assert.ok(call.dpop, `${call.call} carried no proof`);
      const claims = verifiedProof(call.dpop);
      const [method, path] = call.call.split(" ");
      assert.equal(claims.htm, method);
      assert.equal(claims.htu, `${gateway.url}${path}`);
      assert.equal(claims.ath, createHash("sha256").update(token).digest("base64url"));
    }
  } finally {
    await auth.close();
    await gateway.close();
  }
});

// The document proof a session run puts on its request: by the wallet's did:pkh on the source chain,
// for assertion, verifying over the body as the gateway received it.
async function assertSignedBy(body: Record<string, unknown>, address: string): Promise<void> {
  const signed = body as unknown as SignedDeclaration;
  assert.ok(signed.proof, "the request carries no document proof");
  assert.equal(signed.proof.verificationMethod, `did:pkh:eip155:84532:${address.toLowerCase()}#blockchainAccountId`);
  assert.equal(signed.proof.proofPurpose, "assertionMethod");
  const { signer } = await verifyDeclaration(signed).catch((error: Error) =>
    assert.fail(`the proof does not verify over the request sent: ${error.message}`),
  );
  assert.ok(signer.kind === "recovered-secp256k1", `expected a recovered signer, got ${signer.kind}`);
  assert.equal(signer.address.toLowerCase(), address.toLowerCase(), "the proof recovers another signer than the wallet");
}

// The gateway ties a session to the payment through the request's signer, so a session run
// submits a request signed by the session's wallet. The proof is checked on the body the gateway
// received, so it also proves nothing changed after signing: it covers sender_auth's signatures.
test("a session run submits a payment request signed by the session's wallet", async () => {
  const gateway = await startStubGateway();
  const auth = await startStubAuth();
  try {
    const env = sessionRun(gateway.url, auth.url);
    const address = new ethers.Wallet(env.PRIVATE_KEY).address;
    const result = await runClient(env);
    assert.equal(result.exitCode, 0, `client exited non-zero:\n${result.output}`);
    assert.ok(
      result.output.includes(`Payment request signed by ${address}, the session's wallet`),
      `expected the signed-request line:\n${result.output}`,
    );

    const requests = gateway.submittedRequests();
    assert.equal(requests.length, 1, `expected exactly one submission:\n${result.output}`);
    await assertSignedBy(requests[0], address);
  } finally {
    await auth.close();
    await gateway.close();
  }
});

// A session run signs the payment request with its EVM wallet, so a non-EVM source stops the run
// at startup, with the other settings it checks, before any call to the gateway or to auth.
test("a session run with a non-EVM SOURCE_NETWORK stops at startup, before any call", async () => {
  const gateway = await startStubGateway();
  const auth = await startStubAuth();
  try {
    const result = await runClient({ ...sessionRun(gateway.url, auth.url), SOURCE_NETWORK: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1" });
    assert.notEqual(result.exitCode, 0, `expected a non-zero exit:\n${result.output}`);
    assert.match(result.output, /SOURCE_NETWORK must be an eip155 chain/);
    assert.deepEqual(gateway.calls(), [], "the gateway was called before the stop");
    assert.equal(auth.tokensIssued.length, 0, "auth issued a token before the stop");
  } finally {
    await auth.close();
    await gateway.close();
  }
});

test("without USE_SESSION_TOKEN the payment request carries no document proof", async () => {
  const gateway = await startStubGateway();
  try {
    const { USE_SESSION_TOKEN: _on, AUTH_URL: _auth, CREDENTIAL_FILE: _file, ...plain } = sessionRun(gateway.url, "");
    const result = await runClient(plain);
    assert.equal(result.exitCode, 0, `client exited non-zero:\n${result.output}`);
    assert.doesNotMatch(result.output, /Payment request signed by/);
    const requests = gateway.submittedRequests();
    assert.equal(requests.length, 1, `expected exactly one submission:\n${result.output}`);
    assert.equal("proof" in requests[0], false, "an unsigned run must not attach a proof");
    assert.equal("@context" in requests[0], false, "an unsigned run must not attach a JSON-LD context");
  } finally {
    await gateway.close();
  }
});

test("a refused session does not stop the payment: the calls go without a token", async () => {
  const gateway = await startStubGateway();
  const auth = await startStubAuth({ refuse: true });
  try {
    const result = await runClient(sessionRun(gateway.url, auth.url));
    assert.equal(result.exitCode, 0, `client exited non-zero:\n${result.output}`);
    assert.match(result.output, /No session token \(503 SERVICE_UNAVAILABLE\)/);
    assert.ok(gateway.submitted().length > 0, "expected the payment to be submitted");
    assert.deepEqual(
      gateway.calls().filter((c) => c.authorization !== undefined),
      [],
      "no call should carry a token",
    );
  } finally {
    await auth.close();
    await gateway.close();
  }
});

test("without USE_SESSION_TOKEN no gateway call carries a token", async () => {
  const gateway = await startStubGateway();
  try {
    const { USE_SESSION_TOKEN: _on, AUTH_URL: _auth, CREDENTIAL_FILE: _file, ...plain } = sessionRun(gateway.url, "");
    const result = await runClient(plain);
    assert.equal(result.exitCode, 0, `client exited non-zero:\n${result.output}`);
    assert.ok(gateway.calls().length > 0);
    assert.deepEqual(gateway.calls().filter((c) => c.authorization !== undefined), []);
  } finally {
    await gateway.close();
  }
});

test("a session run against a real gateway needs CREDENTIAL_FILE", async () => {
  const result = await runClient({
    USE_STUB_GATEWAY: "false",
    GATEWAY_URL: "http://127.0.0.1:9",
    RPC_URL: "",
    DEST_ADDRESS: "0x0000000000000000000000000000000000000001",
    PRIVATE_KEY: randomPrivateKey(),
    USE_SESSION_TOKEN: "true",
  });
  assert.equal(result.exitCode, 1);
  assert.match(result.output, /CREDENTIAL_FILE is required when USE_SESSION_TOKEN=true/);
});

test("a stub session run says every gateway call carried the token", async () => {
  const result = await runClient({ ...STUB_ENV, USE_SESSION_TOKEN: "true", STUB_PENDING_ATTEMPTS: "1" });
  assert.equal(result.exitCode, 0, `client exited non-zero:\n${result.output}`);
  assert.match(result.output, /Session token for 0x[0-9a-fA-F]{40}, sent on every gateway call/);
  assert.match(result.output, /Payment request signed by 0x[0-9a-fA-F]{40}, the session's wallet/);
  assert.match(result.output, /(\d+) of \1 gateway calls carried the key-bound session token and a proof/);
});

// --- Quote flow (npm run quote) ---------------------------------------------------
// The same setup and outcome as npm run pay; these cases cover what the quote flow adds: listing
// the quotes, choosing one, awarding it, and never awarding a second one.


// A run against a stub started here, as a client of a real gateway: it checks every signature. The
// stub's quotes carry none, since the SDK has no quote signer to make one with, so these runs prove
// that an unsigned quote is never awarded; a quote that verifies is awarded only in a funded run.
function realRunAgainst(gatewayUrl: string) {
  return {
    USE_STUB_GATEWAY: "false",
    GATEWAY_URL: gatewayUrl,
    RPC_URL: "",
    DEST_ADDRESS: "0x0000000000000000000000000000000000000001",
    PRIVATE_KEY: randomPrivateKey(),
  };
}

test("quote's stub output: every quote listed, the cheaper awarded, then completed", async () => {
  const result = await runQuote(EXACT_STUB_ENV);
  assert.equal(result.exitCode, 0, result.output);
  assert.deepEqual(result.output.split("\n"), [
    "",
    "⚡  ATUM · Payment Gateway client · quote · stub  ·  no funds",
    "🎯  Request pmt_golden",
    "🛣️  0.05 pathUSD  ·  Base Sepolia USDC → Tempo (Moderato) pathUSD",
    "📡  Requesting quotes via stub gateway",
    "💬  2 quotes (qr_stub_0000000000000000)",
    "    0.050005 USDC from settler 0x00000000000000000000000000000000000000a2  ·  stub quote, signature not checked",
    "    0.05001 USDC from settler 0x00000000000000000000000000000000000000a1  ·  stub quote, signature not checked",
    "🏆  Awarding 0.050005 USDC from settler 0x00000000000000000000000000000000000000a2",
    "  ✅  Payment settled. — payment pay_stub_0000000000000000",
    "   Destination  Tempo (Moderato) pathUSD — arrived (stub)",
    "Status: completed",
    "",
  ]);
});

// Against a real gateway the settler's signature is checked before anything is signed. The stub's
// quotes come from no settler, so a run that checks them must list them and award none. Its quote
// request answers while still collecting, and its first read after the deadline is still open with
// one quote, so this also covers reading the quotes again until bidding has closed.
test("on a real gateway every quote's signature is checked: unsigned quotes are listed, never awarded", async () => {
  const stub = await startStubGateway({ quotesCollecting: true });
  try {
    const result = await runQuote(realRunAgainst(stub.url));
    assert.equal(result.exitCode, 1, result.output);
    assert.match(result.output, /💬  2 quotes \(qr_stub_0+\)/, "the quotes are read once bidding has closed");
    assert.equal(result.output.match(/✗ the quote's signature does not verify/g)?.length, 2, result.output);
    assert.match(result.output, /no quote of qr_stub_0+ can be awarded, so no deposit was signed/);
    assert.doesNotMatch(result.output, /Awarding/);
    const reads = stub.calls().filter((c) => c.call === "GET /v1/payments/quote-requests/qr_stub_0000000000000000");
    assert.equal(reads.length, 2, "read again while bidding was still open");
    assert.deepEqual(stub.awards(), [], "no award was sent");
  } finally {
    await stub.close();
  }
});

// The gateway lists no quote above the payer's cap and the SDK signs none, but a quote above it
// must not stop the run when another one is within it, and must never be awarded.
test("a quote above MAX_SOURCE_AMOUNT is listed but never awarded", async () => {
  const amounts = { FULFILLMENT_AMOUNT: "50000" };
  const oneWithin = await runQuote({ ...STUB_ENV, PRIVATE_KEY: randomPrivateKey(), ...amounts, MAX_SOURCE_AMOUNT: "50008" });
  assert.equal(oneWithin.exitCode, 0, oneWithin.output);
  assert.match(oneWithin.output, /0\.05001 USDC from settler 0x0+a1  ·  ✗ above MAX_SOURCE_AMOUNT/);
  assert.match(oneWithin.output, /🏆  Awarding 0\.050005 USDC/);

  const noneWithin = await runQuote({ ...STUB_ENV, PRIVATE_KEY: randomPrivateKey(), ...amounts, MAX_SOURCE_AMOUNT: "50004" });
  assert.equal(noneWithin.exitCode, 1, noneWithin.output);
  assert.equal(noneWithin.output.match(/✗ above MAX_SOURCE_AMOUNT/g)?.length, 2, noneWithin.output);
  assert.match(noneWithin.output, /no deposit was signed/);
  assert.doesNotMatch(noneWithin.output, /Awarding|Status:/);
});

// What a first run of `npm run quote` leaves behind: the pricier of the stub's quotes awarded under
// the bare request id, as the quote script awards. Made here with the SDK, as that run would have
// made it, since a run cannot be stopped between its award and its outcome.
async function awardAsFirstRun(gatewayUrl: string, env: { PRIVATE_KEY: string; DEST_ADDRESS: string; REQUEST_ID: string }) {
  const depositor = new ethers.Wallet(env.PRIVATE_KEY).address;
  const sourceAsset = "eip155:84532/erc20:0x036CbD53842c5426634e7929541eC2318f3dCF7e";
  const client = new PaymentGatewayClient({ BASE: gatewayUrl });
  const quoteRequest = await client.prepareQuoteRequest({
    depositor,
    fulfillmentAmount: "50000",
    maxSourceAmount: "50010",
    sourceAsset,
    destinationAccount: env.DEST_ADDRESS,
    destinationAsset: "eip155:42431/erc20:0x20c0000000000000000000000000000000000000",
    requestId: env.REQUEST_ID,
  });
  const opened = await client.quoteRequests.createQuoteRequest({ requestBody: quoteRequest, wait: true });
  const quotes = "quotes" in opened ? (opened.quotes ?? []) : [];
  const pricier = quotes.find((q) => q.fulfillment_quote.source_amount === "50010");
  assert.ok(pricier, "expected the stub's 50010 quote");
  // Awarded while it was still open: the SDK refuses a quote past its award deadline.
  const stillOpen = { ...pricier.fulfillment_quote, award_deadline: new Date(Date.now() + 30_000).toISOString() };
  await client.awardQuote({
    requestId: env.REQUEST_ID,
    quoteRequestId: opened.quote_request_id,
    quoteRequest,
    quote: { ...pricier, fulfillment_quote: stillOpen },
    depositorSigner: createSenderSigner(assetChainId(sourceAsset), { provider: "raw", privateKey: env.PRIVATE_KEY }),
  });
  return pricier.quote_id;
}

// The Permit2 nonce a submit or an award signs, from its deposit's typed data.
function permitNonceOf(body: Record<string, unknown>): string {
  const auth = body.sender_auth as { signed_messages: { message_prehash: string }[] };
  return String((JSON.parse(auth.signed_messages[0].message_prehash) as { message: { nonce: string } }).message.nonce);
}

// A re-run under the same REQUEST_ID follows the payment the first run's award made: it signs
// nothing and awards nothing. Both quotes are past their award deadline and carry no settler
// signature, so a re-run that checked or re-awarded either one would stop instead.
test("resuming under REQUEST_ID follows the awarded quote's payment and signs nothing", async () => {
  const stub = await startStubGateway({ quoteAwardDeadlineMs: -1000 });
  try {
    const env = { ...realRunAgainst(stub.url), REQUEST_ID: `pmt_resume_${randomBytes(6).toString("hex")}` };
    const awarded = await awardAsFirstRun(stub.url, env);

    const resumed = await runQuote(env);
    assert.equal(resumed.exitCode, 0, resumed.output);
    assert.match(resumed.output, /0\.05001 USDC from settler 0x0+a1  ·  awarded, payment pay_stub_0+\n/);
    assert.match(resumed.output, /🏆  Already awarded: 0\.05001 USDC from settler 0x0+a1\n/);
    assert.match(resumed.output, /Status: completed/);
    assert.doesNotMatch(resumed.output, /Awarding/);
    assert.deepEqual(
      stub.awards().map((a) => [a.request_id, a.quote_id]),
      [[env.REQUEST_ID, awarded]],
      "only the first award: the re-run awards nothing",
    );
    assert.ok(
      stub.calls().some((c) => c.call === "GET /v1/payments/pay_stub_0000000000000000/status"),
      "the re-run reads the awarded payment's status",
    );
  } finally {
    await stub.close();
  }
});

// The awarded payment may still be settling, may have failed, or its status may not answer when
// the re-run reads it: each ends as the same payment would after a submit.
for (const [name, options, exitCode, expected] of [
  ["still settling: the re-run waits for it", { pendingAttempts: 2 }, 0, /still settling — waiting[\s\S]*Status: completed/],
  ["failed: the re-run says to start a new id", { settleAs: "failed" }, 1, /failed and nothing was delivered\..*NEW request id/],
  ["unreadable: the re-run says it is not lost", { failedStatusReads: 1 }, 1, /status could not be read \(.*\)\. It is not lost/],
] as const) {
  test(`resuming an awarded payment that is ${name}`, async () => {
    const stub = await startStubGateway({ quoteAwardDeadlineMs: -1000, ...options });
    try {
      const env = { ...realRunAgainst(stub.url), REQUEST_ID: `pmt_resume_${randomBytes(6).toString("hex")}` };
      await awardAsFirstRun(stub.url, env);
      const resumed = await runQuote(env);
      assert.equal(resumed.exitCode, exitCode, resumed.output);
      assert.match(resumed.output, /🏆  Already awarded: /);
      assert.match(resumed.output, expected);
      assert.equal(stub.awards().length, 1, "the re-run awards nothing");
    } finally {
      await stub.close();
    }
  });
}

// One REQUEST_ID is one payment whichever script made it: the award and a submit sign the same
// Permit2 nonce, so at most one deposit can land, and the gateway refuses the second script's
// terms. The run must name the script to resume with.
test("pay under a REQUEST_ID that quote awarded is refused and names the script to resume with", async () => {
  const stub = await startStubGateway();
  try {
    const env = { ...realRunAgainst(stub.url), REQUEST_ID: `pmt_mixed_${randomBytes(6).toString("hex")}` };
    await awardAsFirstRun(stub.url, env);

    const paid = await runClient(env);
    assert.equal(paid.exitCode, 1, paid.output);
    assert.match(paid.output, /already identifies a payment with different economics\. If `npm run quote` started it, resume it with that script\./);
    assert.doesNotMatch(paid.output, /Status: completed/);
    const [award] = stub.awards();
    const [submit] = stub.submittedRequests();
    assert.equal(permitNonceOf(submit), permitNonceOf(award), "the submit and the award sign the same deposit nonce");
  } finally {
    await stub.close();
  }
});

// An error whose body names a payment means that payment exists: the run must point at the
// resume command, never at a new id.
test("an error naming a payment says it exists and how to collect it", async () => {
  const stub = await startStubGateway({
    failSubmitsWith: { status: 500, body: { code: "INTERNAL_ERROR", message: "stub", payment_id: "pay_stub_0000000000000000" } },
  });
  try {
    const env = { ...realRunAgainst(stub.url), REQUEST_ID: `pmt_exists_${randomBytes(6).toString("hex")}` };
    const result = await runClient(env);
    assert.equal(result.exitCode, 1, result.output);
    assert.ok(
      result.output.includes(
        "submit answered INTERNAL_ERROR (stub), but payment pay_stub_0000000000000000 exists. " +
          `Re-run under REQUEST_ID=${env.REQUEST_ID} npm run pay to read its outcome.`,
      ),
      result.output,
    );
  } finally {
    await stub.close();
  }
});

test("quotes past their award deadline are listed, never awarded", async () => {
  const stub = await startStubGateway({ quoteAwardDeadlineMs: -1000 });
  try {
    const result = await runQuote(realRunAgainst(stub.url));
    assert.equal(result.exitCode, 1, result.output);
    assert.equal(result.output.match(/✗ award deadline passed/g)?.length, 2, result.output);
    assert.deepEqual(stub.awards(), [], "no award was sent");
  } finally {
    await stub.close();
  }
});

test("when no settler quotes, the run shows the gateway's reason and awards nothing", async () => {
  const stub = await startStubGateway({ quoteSourceAmounts: [] });
  try {
    // A gateway URL can carry a credential: output names its origin only.
    const result = await runQuote(realRunAgainst(stub.url.replace("http://", "http://user:s3cret@")));
    assert.equal(result.exitCode, 1, result.output);
    assert.match(result.output, /no settler quoted \(qr_stub_0+: NO_SETTLER_FOR_CORRIDOR\)/);
    assert.match(result.output, /📡  Requesting quotes via http:\/\/127\.0\.0\.1:\d+\n/);
    assert.doesNotMatch(result.output, /s3cret/);
    assert.deepEqual(stub.awards(), [], "no award was sent");
  } finally {
    await stub.close();
  }
});

test("an award that settles as failed surfaces as terminal", async () => {
  const result = await runQuote({ ...STUB_ENV, PRIVATE_KEY: randomPrivateKey(), STUB_SETTLE_AS: "failed" });
  assert.equal(result.exitCode, 1, result.output);
  assert.match(result.output, /failed and nothing was delivered/);
  assert.doesNotMatch(result.output, /Status: completed/);
});

test("a stub session run sends the token on the quote request, the award and every status check", async () => {
  const result = await runQuote({ ...STUB_ENV, USE_SESSION_TOKEN: "true", STUB_PENDING_ATTEMPTS: "1" });
  assert.equal(result.exitCode, 0, result.output);
  assert.match(result.output, /Quote request signed by 0x[0-9a-fA-F]{40}, the session's wallet/);
  assert.match(result.output, /(\d+) of \1 gateway calls carried the key-bound session token and a proof/);
});

// As a session payment does: the gateway ties the session to the quote request through its signer,
// so a session run opens a quote request signed by the session's wallet. The proof is checked on
// the body the gateway received.
test("a session run opens a quote request signed by the session's wallet", async () => {
  const gateway = await startStubGateway();
  const auth = await startStubAuth();
  try {
    const env = sessionRun(gateway.url, auth.url);
    const address = new ethers.Wallet(env.PRIVATE_KEY).address;
    // A run against this stub as a real gateway checks every quote's settler signature, and the
    // stub's quotes have none, so it awards nothing: what is checked here is what it sent.
    const result = await runQuote(env);
    assert.ok(
      result.output.includes(`Quote request signed by ${address}, the session's wallet`),
      `expected the signed-request line:\n${result.output}`,
    );
    const bodies = gateway.quoteRequestBodies();
    assert.equal(bodies.length, 1, result.output);
    await assertSignedBy(bodies[0], address);
  } finally {
    await auth.close();
    await gateway.close();
  }
});

test("without USE_SESSION_TOKEN the quote request carries no document proof", async () => {
  const gateway = await startStubGateway();
  try {
    const { USE_SESSION_TOKEN: _on, AUTH_URL: _auth, CREDENTIAL_FILE: _file, ...plain } = sessionRun(gateway.url, "");
    const result = await runQuote(plain);
    assert.doesNotMatch(result.output, /Quote request signed by/);
    const bodies = gateway.quoteRequestBodies();
    assert.equal(bodies.length, 1, result.output);
    assert.equal("proof" in bodies[0], false, "an unsigned run must not attach a proof");
    assert.equal("@context" in bodies[0], false, "an unsigned run must not attach a JSON-LD context");
  } finally {
    await gateway.close();
  }
});

test("the quote flow keeps pay's checks: a real run needs PRIVATE_KEY, a custom amount needs a cap", async () => {
  const noKey = await runQuote({ ...realRunAgainst("http://127.0.0.1:9"), PRIVATE_KEY: "" });
  assert.equal(noKey.exitCode, 1, noKey.output);
  assert.match(noKey.output, /PRIVATE_KEY is required in \.env for real settlement/);

  const noCap = await runQuote({ ...STUB_ENV, PRIVATE_KEY: randomPrivateKey(), FULFILLMENT_AMOUNT: "60000" });
  assert.equal(noCap.exitCode, 1, noCap.output);
  assert.match(noCap.output, /MAX_SOURCE_AMOUNT is required when FULFILLMENT_AMOUNT is set/);
});
