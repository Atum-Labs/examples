/*
 * Copyright (c) 2026 Atum Labs, Inc.
 * SPDX-License-Identifier: MIT
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { ethers } from "ethers";
import { PaymentGatewayClient, assetChainId, createSenderSigner, signPaymentRequest } from "@atumlabs/payment-gateway-client";
import { presentCredentials } from "./presentation.js";
import { STUB_ATUM_ISSUER, STUB_UNTRUSTED_ISSUER, issueKnownToAtum } from "./stub-issuer.js";
import { startStubGateway } from "./stub-gateway.js";
import { KNOWN_TO_ATUM } from "./checks.js";
import { checkPresentation, type CheckId } from "./verify.js";

// Runs the client as a separate process against the stub gateway, once per tamper switch, and
// checks the pieces it is built from. No gateway, funds, credential or key are needed.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLIENT_DIR = path.resolve(HERE, "..");
const NO_DOTENV = path.join(HERE, "no-such.env");

// Nothing listens here, so a real run that got as far as the network would fail loudly.
const NOWHERE = "http://127.0.0.1:9";

function runClient(env: Record<string, string>): Promise<{ exitCode: number; output: string }> {
  const childEnv: NodeJS.ProcessEnv = { ...process.env, DOTENV_CONFIG_PATH: NO_DOTENV };
  for (const name of [
    "TAMPER",
    "ENFORCEMENT",
    "USE_STUB_GATEWAY",
    "PRIVATE_KEY",
    "CREDENTIAL_FILE",
    "PRESENTATION_DOMAIN",
    "DEST_ADDRESS",
    "RPC_URL",
    "GATEWAY_URL",
  ]) {
    delete childEnv[name];
  }
  Object.assign(childEnv, env);
  return new Promise((resolve, reject) => {
    const client = spawn(path.join(CLIENT_DIR, "node_modules", ".bin", "tsx"), ["src/client.ts"], {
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

/** The labels the client printed with a ✗. */
function failedChecks(output: string): string[] {
  return [...output.matchAll(/✗ ([^(\n]+?)(?:\s{2}\(|\n)/g)].map((m) => m[1].trim());
}

/** A credential file for a real run, and the settings that point the run at it. */
function realRunFiles(credentialFor: (wallet: ethers.HDNodeWallet) => Record<string, unknown>): Record<string, string> {
  const wallet = ethers.Wallet.createRandom();
  const file = path.join(mkdtempSync(path.join(tmpdir(), "show-for-each-payment-")), "credential.json");
  writeFileSync(file, JSON.stringify(credentialFor(wallet)));
  return {
    USE_STUB_GATEWAY: "false",
    PRIVATE_KEY: wallet.privateKey,
    CREDENTIAL_FILE: file,
    PRESENTATION_DOMAIN: "did:web:example.invalid",
    DEST_ADDRESS: "0x000000000000000000000000000000000000dEaD",
    GATEWAY_URL: NOWHERE,
  };
}

test("stub run: every check passes and the payment completes", async () => {
  const { exitCode, output } = await runClient({});
  assert.equal(exitCode, 0, output);
  assert.deepEqual(failedChecks(output), []);
  assert.match(output, /Every check passed/);
  assert.match(output, /Status: completed/);
  assert.match(output, /Payment carried a verified credential\./);
});

const TAMPER_CASES: Array<[string, string[]]> = [
  ["env", ["It names this environment"]],
  ["replay", ["It names this payment"]],
  ["other-holder", ["The presentation's holder is the account that signed the payment"]],
  ["forged-document", ["The payment document is signed"]],
  ["wrong-wallet", ["Known to Atum is about the holder"]],
  ["untrusted-issuer", ["Known to Atum comes from Atum"]],
  ["expired", ["Known to Atum has not expired"]],
  ["wrong-type", ["It carries a Known to Atum credential"]],
  ["missing", ["A presentation travels with the payment"]],
];

for (const [tamper, expected] of TAMPER_CASES) {
  test(`TAMPER=${tamper} fails only its check, and audit still lets the payment through`, async () => {
    const { exitCode, output } = await runClient({ TAMPER: tamper });
    assert.equal(exitCode, 0, output);
    assert.deepEqual(failedChecks(output), expected, output);
    assert.match(output, /audit {6}recorded; the payment goes ahead {2}← this run/);
    assert.match(output, /answers this payment exactly as it answers a verified one/);
    assert.match(output, /Status: completed/);
    assert.doesNotMatch(output, /verified credential/);
  });
}

test("strict enforcement rejects a failed presentation and leaves the request id unused", async () => {
  const { exitCode, output } = await runClient({ TAMPER: "replay", ENFORCEMENT: "strict" });
  assert.equal(exitCode, 1, output);
  assert.match(output, /Rejected {2}UNAUTHENTICATED: .*It names this payment/);
  assert.match(output, /submit the same request_id/);
  assert.doesNotMatch(output, /Status: completed/);
});

test("strict enforcement lets a valid presentation through", async () => {
  const { exitCode, output } = await runClient({ ENFORCEMENT: "strict" });
  assert.equal(exitCode, 0, output);
  assert.match(output, /Status: completed/);
});

test("a real run without a wallet, credential, environment and destination refuses to start", async () => {
  const { exitCode, output } = await runClient({ USE_STUB_GATEWAY: "false" });
  assert.equal(exitCode, 1);
  assert.match(output, /PRIVATE_KEY, CREDENTIAL_FILE, PRESENTATION_DOMAIN and DEST_ADDRESS are required/);
});

test("a real run checks the credential first, and sends nothing when it is about another wallet", async () => {
  const env = realRunFiles(() => issueKnownToAtum("eip155:84532", ethers.Wallet.createRandom().address));
  const { exitCode, output } = await runClient(env);
  assert.equal(exitCode, 1, output);
  assert.deepEqual(failedChecks(output), ["Known to Atum is about the holder"], output);
  assert.match(output, /Fix the credential first/);
  assert.doesNotMatch(output, /Request pmt_/);
});

test("a real run does not accept TAMPER or ENFORCEMENT", async () => {
  const env = realRunFiles((wallet) => issueKnownToAtum("eip155:84532", wallet.address));
  const extras: Array<Record<string, string>> = [{ TAMPER: "env" }, { ENFORCEMENT: "strict" }];
  for (const extra of extras) {
    const { exitCode, output } = await runClient({ ...env, ...extra });
    assert.equal(exitCode, 1);
    assert.match(output, /TAMPER and ENFORCEMENT run against the stub only/);
  }
});

test("an unknown TAMPER is refused before anything is signed", async () => {
  const { exitCode, output } = await runClient({ TAMPER: "nonsense" });
  assert.equal(exitCode, 1);
  assert.match(output, /TAMPER must be one of/);
});

test("the presentation names the payment's hash, which signing does not change", async () => {
  const gateway = await startStubGateway({ trustedIssuers: [STUB_ATUM_ISSUER] });
  try {
    const wallet = ethers.Wallet.createRandom();
    const client = new PaymentGatewayClient({ BASE: gateway.url });
    const sourceAsset = "eip155:84532/erc20:0x036CbD53842c5426634e7929541eC2318f3dCF7e";
    const request = await client.preparePaymentRequest({
      depositor: wallet.address,
      fulfillmentAmount: "50000",
      maxSourceAmount: "50010",
      sourceAsset,
      destinationAccount: "0x000000000000000000000000000000000000dEaD",
      destinationAsset: "eip155:42431/erc20:0x20c0000000000000000000000000000000000000",
      requestId: "pmt_test",
    });
    await signPaymentRequest(
      request,
      createSenderSigner(assetChainId(sourceAsset), { provider: "raw", privateKey: wallet.privateKey, pinnedAddress: wallet.address }),
    );
    const body = await presentCredentials({
      request,
      wallet,
      chainId: "eip155:84532",
      credentials: [issueKnownToAtum("eip155:84532", wallet.address)],
      domain: gateway.domain,
    });

    assert.equal(body.presentation?.holder, `did:pkh:eip155:84532:${wallet.address.toLowerCase()}`);
    assert.deepEqual(body.presentation?.type, ["VerifiablePresentation", "PaymentRequestEnvelope"]);

    const checks = await checkPresentation(body as unknown as Record<string, unknown>, {
      domain: gateway.domain,
      trustedIssuers: [STUB_ATUM_ISSUER],
      requiredType: KNOWN_TO_ATUM,
    });
    const failed: CheckId[] = checks.filter((c) => !c.passed).map((c) => c.id);
    assert.deepEqual(failed, []);

    // Changing the payment after the presentation was made breaks the binding.
    const altered = { ...body, fulfillment_amount: "50001" };
    const after = await checkPresentation(altered as unknown as Record<string, unknown>, {
      domain: gateway.domain,
      trustedIssuers: [STUB_ATUM_ISSUER],
      requiredType: KNOWN_TO_ATUM,
    });
    assert.ok(after.some((c) => c.id === "this-payment" && !c.passed), "an altered payment no longer matches");
  } finally {
    await gateway.close();
  }
});

test("a partner credential rides along unchecked: Atum judges only Known to Atum", async () => {
  const gateway = await startStubGateway({ trustedIssuers: [STUB_ATUM_ISSUER] });
  try {
    const wallet = ethers.Wallet.createRandom();
    const client = new PaymentGatewayClient({ BASE: gateway.url });
    const sourceAsset = "eip155:84532/erc20:0x036CbD53842c5426634e7929541eC2318f3dCF7e";
    const request = await client.preparePaymentRequest({
      depositor: wallet.address,
      fulfillmentAmount: "50000",
      maxSourceAmount: "50010",
      sourceAsset,
      destinationAccount: "0x000000000000000000000000000000000000dEaD",
      destinationAsset: "eip155:42431/erc20:0x20c0000000000000000000000000000000000000",
      requestId: "pmt_partner",
    });
    await signPaymentRequest(
      request,
      createSenderSigner(assetChainId(sourceAsset), { provider: "raw", privateKey: wallet.privateKey, pinnedAddress: wallet.address }),
    );
    // From another issuer, about another wallet, and expired: none of it is Atum's to judge.
    const partner = issueKnownToAtum("eip155:84532", ethers.Wallet.createRandom().address, {
      issuer: STUB_UNTRUSTED_ISSUER,
      expiresAt: new Date(Date.now() - 60_000),
      type: "PartnerCredential",
    });
    const body = await presentCredentials({
      request,
      wallet,
      chainId: "eip155:84532",
      credentials: [issueKnownToAtum("eip155:84532", wallet.address), partner],
      domain: gateway.domain,
    });

    const checks = await checkPresentation(body as unknown as Record<string, unknown>, {
      domain: gateway.domain,
      trustedIssuers: [STUB_ATUM_ISSUER],
      requiredType: KNOWN_TO_ATUM,
    });
    assert.deepEqual(checks.filter((c) => !c.passed).map((c) => c.id), []);
  } finally {
    await gateway.close();
  }
});
