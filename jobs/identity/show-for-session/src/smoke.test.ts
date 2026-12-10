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
import { PaymentGatewayClient } from "@atumlabs/payment-gateway-client";
import { createSessionTokenSource, signerFromEthersWallet } from "@atumlabs/payment-gateway-client/signing";
import { startStubAuth } from "./stub-auth.js";
import { startStubGateway } from "./stub-gateway.js";
import { STUB_ATUM_ISSUER, issueKnownToAtum } from "./stub-issuer.js";

// Runs the client as a separate process against the in-process stubs, once per tamper switch, and
// checks the pieces it is built from. No credential, network or key is needed.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLIENT_DIR = path.resolve(HERE, "..");
// The client loads .env from its working directory; point it at nothing so the test is hermetic.
const NO_DOTENV = path.join(HERE, "no-such.env");
// Nothing listens here, so a real run that got as far as the network would fail loudly.
const NOWHERE = "http://127.0.0.1:9";

function runClient(env: Record<string, string>): Promise<{ exitCode: number; output: string }> {
  const childEnv: NodeJS.ProcessEnv = { ...process.env, DOTENV_CONFIG_PATH: NO_DOTENV };
  for (const name of ["PRIVATE_KEY", "CREDENTIAL_FILE", "AUTH_URL", "GATEWAY_URL", "USE_STUB_AUTH", "STUB_AUTH_REFUSE", "TAMPER"]) {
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

/** A credential file for a real run, and the key of the wallet it should belong to. */
function realRunFiles(credentialFor: (wallet: ethers.HDNodeWallet) => Record<string, unknown>): Record<string, string> {
  const wallet = ethers.Wallet.createRandom();
  const file = path.join(mkdtempSync(path.join(tmpdir(), "show-for-session-")), "credential.json");
  writeFileSync(file, JSON.stringify(credentialFor(wallet)));
  return { USE_STUB_AUTH: "false", PRIVATE_KEY: wallet.privateKey, CREDENTIAL_FILE: file, AUTH_URL: NOWHERE, GATEWAY_URL: NOWHERE };
}

test("stub run: nonce -> signed presentation -> key-bound token -> gateway calls that carry it", async () => {
  const { exitCode, output } = await runClient({});
  assert.equal(exitCode, 0, output);
  assert.deepEqual(failedChecks(output), []);
  assert.match(output, /Every check passed, so the service issues a token/);
  assert.match(output, /Session token, valid for 60 minutes/);
  assert.match(output, /bound to a key this process holds/);
  assert.equal(output.match(/GET \/v1\/defaults {2}Authorization: DPoP, proof /g)?.length, 2, output);
  assert.match(output, /a new proof on every call/);
  assert.match(output, /Session established\./);
});

const TAMPER_CASES: Array<[string, string, string]> = [
  ["env", "It names this environment", "401 INVALID_PRESENTATION"],
  ["replay", "It answers a nonce this service issued, unused", "401 CHALLENGE_REPLAYED"],
  ["wrong-purpose", "It was signed to log in", "401 INVALID_PRESENTATION"],
  ["untrusted-issuer", "Known to Atum comes from Atum", "403 CREDENTIAL_UNTRUSTED"],
  ["expired", "Known to Atum has not expired", "403 CREDENTIAL_MISSING"],
  ["wrong-type", "It carries a Known to Atum credential", "403 CREDENTIAL_MISSING"],
];

for (const [tamper, check, refusal] of TAMPER_CASES) {
  test(`TAMPER=${tamper} fails only its check, and the session is refused ${refusal}`, async () => {
    const { exitCode, output } = await runClient({ TAMPER: tamper });
    assert.equal(exitCode, 1, output);
    assert.deepEqual(failedChecks(output), [check], output);
    assert.match(output, new RegExp(`The session was refused: ${refusal}`));
    assert.match(output, /there is no audit stage/);
    assert.match(output, /A payment still works/);
    assert.doesNotMatch(output, /Session established/);
  });
}

for (const tamper of ["wrong-wallet", "missing"]) {
  test(`TAMPER=${tamper} is refused by the client before anything is sent`, async () => {
    const { exitCode, output } = await runClient({ TAMPER: tamper });
    assert.equal(exitCode, 1, output);
    assert.match(output, /The client refused before anything was sent/);
    assert.doesNotMatch(output, /What the authorization service checked/);
  });
}

test("a refused session says why and that payments still work without one", async () => {
  const { exitCode, output } = await runClient({ STUB_AUTH_REFUSE: "true" });
  assert.equal(exitCode, 1, output);
  assert.match(output, /The session was refused: 503 SERVICE_UNAVAILABLE/);
  assert.match(output, /A payment still works/);
});

test("a real run without a wallet and credential refuses to start", async () => {
  const { exitCode, output } = await runClient({ USE_STUB_AUTH: "false" });
  assert.equal(exitCode, 1);
  assert.match(output, /PRIVATE_KEY and CREDENTIAL_FILE are required/);
});

test("a real run checks the credential first, and sends nothing when it is about another wallet", async () => {
  const env = realRunFiles(() => issueKnownToAtum("eip155:84532", ethers.Wallet.createRandom().address));
  const { exitCode, output } = await runClient(env);
  assert.equal(exitCode, 1, output);
  assert.deepEqual(failedChecks(output), ["Known to Atum is about the holder"], output);
  assert.match(output, /Fix the credential first/);
});

test("a real run does not accept TAMPER", async () => {
  const env = realRunFiles((wallet) => issueKnownToAtum("eip155:84532", wallet.address));
  const { exitCode, output } = await runClient({ ...env, TAMPER: "env" });
  assert.equal(exitCode, 1);
  assert.match(output, /TAMPER runs against the stub only/);
});

test("an unknown TAMPER is refused before anything is signed", async () => {
  const { exitCode, output } = await runClient({ TAMPER: "nonsense" });
  assert.equal(exitCode, 1);
  assert.match(output, /TAMPER must be one of/);
});

test("every gateway call carries the token with its own proof for that call", async () => {
  const auth = await startStubAuth({ trustedIssuers: [STUB_ATUM_ISSUER] });
  const gateway = await startStubGateway();
  try {
    const wallet = ethers.Wallet.createRandom();
    const session = createSessionTokenSource({
      authUrl: auth.url,
      credentials: [issueKnownToAtum("eip155:84532", wallet.address)],
      signer: signerFromEthersWallet(wallet),
    });
    const client = new PaymentGatewayClient({ BASE: gateway.url, session });

    await client.chainDefaults.getDefaults({ chainId: "eip155:84532" });
    await client.chainDefaults.getDefaults({ chainId: "eip155:84532" });

    const calls = gateway.calls();
    assert.equal(auth.tokensIssued.length, 1, "one session covers both calls");
    for (const call of calls) assert.equal(call.authorization, `DPoP ${auth.tokensIssued[0]}`);
    assert.equal(new Set(calls.map((c) => c.dpop)).size, 2, "a fresh proof per call");
  } finally {
    await auth.close();
    await gateway.close();
  }
});
