/*
 * Copyright (c) 2026 Atum Labs, Inc.
 * SPDX-License-Identifier: MIT
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { ethers } from "ethers";
import { PaymentGatewayClient, assetChainId, createSenderSigner } from "@atumlabs/payment-gateway-client";
import { verifyDeclaration, type SignedDeclaration } from "@atumlabs/payment-gateway-client/signing";
import { startStubGateway } from "./stub-gateway.js";
import { startStubAuth, stubCredential } from "./stub-auth.js";

// Runs the real pgc-make-payments-with-quote client as a separate process,
// exactly as a developer would, against its in-process stub gateway. This
// catches the example's own wiring breaking (an import path, an SDK version
// bump, the offline signing flow) without needing a hosted gateway, funds, or a
// key — the client signs a Permit2 authorization off-chain, so no chain
// interaction happens here.
//
// The settings, the session and the outcome are pgc-make-payments' own
// (src/setup.ts is the same file in both apps), and its smoke test covers them.
// These cases cover what the quote flow adds: listing the quotes, choosing one,
// awarding it, and never awarding a second one.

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

function runClient(env: Record<string, string>): Promise<RunResult> {
  const childEnv: NodeJS.ProcessEnv = { ...process.env, DOTENV_CONFIG_PATH: NO_DOTENV };
  for (const name of [...AMOUNT_VARS, ...SESSION_VARS]) delete childEnv[name];
  Object.assign(childEnv, env);
  return new Promise((resolve, reject) => {
    const client = spawn(tsxBin(CLIENT_DIR), ["src/client.ts"], {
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

// A run whose wait ends with the payout on chain but not yet final exits 5 and prints the command
// that resumes it. The gateway counts a signed request's signer beside its request id, so a payment
// started in session mode is the same payment only when it is resumed in session mode: the printed
// command carries USE_SESSION_TOKEN=true exactly when the run had it, and the script that started it.
for (const session of [false, true]) {
  test(`a ${session ? "session" : "plain"} quote run that ends finalizing prints a resume command ${session ? "with" : "without"} USE_SESSION_TOKEN=true`, async () => {
    const result = await runClient({
      ...STUB_ENV,
      PRIVATE_KEY: randomPrivateKey(),
      STUB_PENDING_ATTEMPTS: "0", // finalizing from the award, so the short wait ends finalizing
      STUB_FINALIZING_CHECKS: "1000",
      STUB_WAIT_BUDGET_MS: "200",
      ...(session ? { USE_SESSION_TOKEN: "true" } : {}),
    });
    assert.equal(result.exitCode, 5, `expected exit 5, paid but not yet final:\n${result.output}`);
    const hint = result.output.match(/re-run with (.+) to wait again/);
    assert.ok(hint, `expected the resume command:\n${result.output}`);
    if (session) {
      assert.equal(hint[1].replace(/pmt_[0-9a-f]+/, "pmt_ID"), "USE_SESSION_TOKEN=true REQUEST_ID=pmt_ID npm run quote");
    } else {
      assert.equal(hint[1].replace(/pmt_[0-9a-f]+/, "pmt_ID"), "REQUEST_ID=pmt_ID npm run quote");
    }
  });
}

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

// --- Quote flow -------------------------------------------------------------------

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
  const result = await runClient(EXACT_STUB_ENV);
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
    const result = await runClient(realRunAgainst(stub.url));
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
  const oneWithin = await runClient({ ...STUB_ENV, PRIVATE_KEY: randomPrivateKey(), ...amounts, MAX_SOURCE_AMOUNT: "50008" });
  assert.equal(oneWithin.exitCode, 0, oneWithin.output);
  assert.match(oneWithin.output, /0\.05001 USDC from settler 0x0+a1  ·  ✗ above MAX_SOURCE_AMOUNT/);
  assert.match(oneWithin.output, /🏆  Awarding 0\.050005 USDC/);

  const noneWithin = await runClient({ ...STUB_ENV, PRIVATE_KEY: randomPrivateKey(), ...amounts, MAX_SOURCE_AMOUNT: "50004" });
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

// A re-run under the same REQUEST_ID follows the payment the first run's award made: it signs
// nothing and awards nothing. Both quotes are past their award deadline and carry no settler
// signature, so a re-run that checked or re-awarded either one would stop instead.
test("resuming under REQUEST_ID follows the awarded quote's payment and signs nothing", async () => {
  const stub = await startStubGateway({ quoteAwardDeadlineMs: -1000 });
  try {
    const env = { ...realRunAgainst(stub.url), REQUEST_ID: `pmt_resume_${randomBytes(6).toString("hex")}` };
    const awarded = await awardAsFirstRun(stub.url, env);

    const resumed = await runClient(env);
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
  ["refunded: the re-run says to start a new id", { settleAs: "refunded" }, 1, /refunded: the deposit was returned\..*NEW request id.*confirm the recipient was not paid/],
  ["unreadable: the re-run says it is not lost", { failedStatusReads: 1 }, 1, /status could not be read \(.*\)\. It is not lost/],
] as const) {
  test(`resuming an awarded payment that is ${name}`, async () => {
    const stub = await startStubGateway({ quoteAwardDeadlineMs: -1000, ...options });
    try {
      const env = { ...realRunAgainst(stub.url), REQUEST_ID: `pmt_resume_${randomBytes(6).toString("hex")}` };
      await awardAsFirstRun(stub.url, env);
      const resumed = await runClient(env);
      assert.equal(resumed.exitCode, exitCode, resumed.output);
      assert.match(resumed.output, /🏆  Already awarded: /);
      assert.match(resumed.output, expected);
      assert.equal(stub.awards().length, 1, "the re-run awards nothing");
    } finally {
      await stub.close();
    }
  });
}

test("quotes past their award deadline are listed, never awarded", async () => {
  const stub = await startStubGateway({ quoteAwardDeadlineMs: -1000 });
  try {
    const result = await runClient(realRunAgainst(stub.url));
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
    const result = await runClient(realRunAgainst(stub.url.replace("http://", "http://user:s3cret@")));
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
  const result = await runClient({ ...STUB_ENV, PRIVATE_KEY: randomPrivateKey(), STUB_SETTLE_AS: "failed" });
  assert.equal(result.exitCode, 1, result.output);
  assert.match(result.output, /failed and nothing was delivered/);
  assert.doesNotMatch(result.output, /Status: completed/);
});

test("a stub session run sends the token on the quote request, the award and every status check", async () => {
  const result = await runClient({ ...STUB_ENV, USE_SESSION_TOKEN: "true", STUB_PENDING_ATTEMPTS: "1" });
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
    const result = await runClient(env);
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
    const result = await runClient(plain);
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
  const noKey = await runClient({ ...realRunAgainst("http://127.0.0.1:9"), PRIVATE_KEY: "" });
  assert.equal(noKey.exitCode, 1, noKey.output);
  assert.match(noKey.output, /PRIVATE_KEY is required in \.env for real settlement/);

  const noCap = await runClient({ ...STUB_ENV, PRIVATE_KEY: randomPrivateKey(), FULFILLMENT_AMOUNT: "60000" });
  assert.equal(noCap.exitCode, 1, noCap.output);
  assert.match(noCap.output, /MAX_SOURCE_AMOUNT is required when FULFILLMENT_AMOUNT is set/);
});
