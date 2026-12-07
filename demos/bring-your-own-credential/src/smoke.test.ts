/*
 * Copyright (c) 2026 Atum Labs, Inc.
 * SPDX-License-Identifier: MIT
 */

import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import express from "express";
import nacl from "tweetnacl";
import { Wallet, getAddress } from "ethers";
import {
  computeRequestHash,
  didForAccount,
  verifyDeclaration,
  verifyEnvelope,
  type DeclarationRequest,
  type SignedDeclaration,
} from "@atumlabs/payment-gateway-client/signing";
import { createAgent, type SentPayment } from "./agent.js";
import { AGENT_SIGNATURE_HEADER, decodeAgentSignature, encodeAgentSignature, verifyAgentSignature } from "./agent-signature.js";
import { CHECK_NAMES, type CheckResult } from "./checks.js";
import { AgentDirectory } from "./directory.js";
import { issuerContexts } from "./issuer.js";
import {
  DATASET_PATH,
  DEST_ASSET,
  DEST_NETWORK,
  SOURCE_ASSET,
  SOURCE_NETWORK,
  RATE_LIMIT_PER_MINUTE,
  STUB_CORRIDOR,
  corridorFromGateway,
  httpFacilitator,
  startMerchant,
  stubFacilitator,
  type Facilitator,
  type FacilitatorRequest,
} from "./merchant.js";
import { AGENT_ID, enrolAgent, settingsFromEnv } from "./setup.js";
import { TAMPERS, TAMPER_MODES, runTamper } from "./tampers.js";
import { DOMAIN, enrolledAgent, presentPayment, randomWallet, validCredential } from "./testing.js";

const TSX = fileURLToPath(new URL("../node_modules/.bin/tsx", import.meta.url));
const ROOT = fileURLToPath(new URL("..", import.meta.url));

/** Runs a script as `npm start` would: a stub run whatever `.env` holds, unless `overrides` set a key. */
function run(
  script: string,
  args: string[] = [],
  overrides: Record<string, string> = {},
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    // Set but empty, so dotenv leaves them alone and the run counts them as unset.
    const env = {
      ...process.env,
      PRIVATE_KEY: "",
      RUN_REAL_E2E: "",
      GATEWAY_URL: "",
      PRESENTATION_DOMAIN: "",
      RPC_URL: "",
      DEST_ADDRESS: "",
      SOURCE_NETWORK: "",
      SOURCE_ASSET: "",
      DEST_NETWORK: "",
      DEST_ASSET: "",
      FULFILLMENT_AMOUNT: "",
      MARKUP_BPS: "",
      STUB_PENDING_ATTEMPTS: process.env.STUB_PENDING_ATTEMPTS ?? "",
      ...overrides,
    };
    const child = spawn(TSX, [script, ...args], { cwd: ROOT, env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

async function stubShop(pendingAttempts = 0, facilitator: Facilitator = stubFacilitator({ pendingAttempts })) {
  const wallet = randomWallet();
  const directory = new AgentDirectory();
  const checks: CheckResult[][] = [];
  const merchant = await startMerchant({
    contracts: STUB_CORRIDOR,
    destAddress: "0x000000000000000000000000000000000000dEaD",
    facilitator,
    directory,
    domain: DOMAIN,
    serveStubDefaults: true,
    onChecked: (results) => checks.push(results),
  });
  const key = await enrolAgent(directory, wallet, "K1");
  return { wallet, directory, merchant, key, checks };
}

test("npm start (stub) runs the eight steps and ends with the revoked key refused", { timeout: 120_000 }, async () => {
  const { code, stdout, stderr } = await run("src/main.ts");
  assert.equal(code, 0, `exit ${code}\n${stdout}\n${stderr}`);
  for (let n = 1; n <= 8; n++) assert.match(stdout, new RegExp(`^  ${n}\\. `, "m"), `step ${n} missing`);
  assert.match(stdout, /✔ signed by the issuer {2}✔ not expired {2}✔ about 0x[0-9a-fA-F]{40} {2}✔ for this payment {2}✔ K1 current for agent_7f3c/);
  assert.match(stdout, /✔ paid with K2, every check passed · payment pay_stub_/);
  assert.match(stdout, /K2 revoked → ✘ merchant refused at agent-key-current \(K2 is revoked for agent_7f3c\), nothing paid/);
});

test("the corridor, amount and markup come from the environment", { timeout: 120_000 }, async () => {
  const reversed = {
    SOURCE_NETWORK: "eip155:84532",
    SOURCE_ASSET: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
    DEST_NETWORK: "eip155:42431",
    DEST_ASSET: "0x20c0000000000000000000000000000000000000",
    FULFILLMENT_AMOUNT: "70000",
  };
  const start = await run("src/main.ts", [], reversed);
  assert.equal(start.code, 0, `exit ${start.code}\n${start.stdout}\n${start.stderr}`);
  assert.match(start.stdout, /402: pay 0\.07 pathUSD, Base Sepolia USDC → Tempo \(Moderato\) pathUSD/);
  assert.match(start.stdout, /K2 revoked → ✘ merchant refused at agent-key-current/);

  const tamper = await run("src/tamper.ts", [], reversed);
  assert.equal(tamper.code, 0, `exit ${tamper.code}\n${tamper.stdout}\n${tamper.stderr}`);

  // Above the 500 bps the agent allows by default, so the agent refuses to sign.
  const markup = await run("src/main.ts", [], { MARKUP_BPS: "600" });
  assert.equal(markup.code, 1);
  assert.match(markup.stderr, /exceeds the 500 bps the payer allows/);
});

test("npm run tamper (stub) refuses every mode and exits 0", { timeout: 120_000 }, async () => {
  const { code, stdout, stderr } = await run("src/tamper.ts");
  assert.equal(code, 0, `exit ${code}\n${stdout}\n${stderr}`);
  for (const mode of TAMPER_MODES) {
    assert.match(stdout, new RegExp(`${mode}: [^\\n]+\\n +✘ refused at ${TAMPERS[mode].refusedAt} `), `${mode} not refused at ${TAMPERS[mode].refusedAt}`);
  }
  assert.doesNotMatch(stdout, /UNEXPECTED/);
});

test("an unknown tamper mode is an error", async () => {
  const { code, stderr } = await run("src/tamper.ts", ["no-such-mode"]);
  assert.equal(code, 2);
  assert.match(stderr, /Unknown mode no-such-mode/);
});

for (const mode of TAMPER_MODES) {
  test(`tamper ${mode}: 403 at ${TAMPERS[mode].refusedAt}, facilitator never called`, async () => {
    const shop = await stubShop();
    try {
      const outcome = await runTamper(mode, { ...shop, domain: DOMAIN, gatewayUrl: shop.merchant.url });
      assert.equal(outcome.status, 403);
      assert.equal(outcome.refusal.check, TAMPERS[mode].refusedAt);
      assert.deepEqual(shop.merchant.calls, { verify: 0, settle: 0 });
      // Every check before the refusing one passed: it was refused for this reason, not an earlier one.
      const ran = shop.checks.at(-1)!;
      assert.deepEqual(
        ran.map((r) => r.ok),
        [...ran.slice(0, -1).map(() => true), false],
      );
      assert.equal(ran.at(-1)!.check, TAMPERS[mode].refusedAt);
    } finally {
      await shop.merchant.close();
    }
  });
}

test("the agent attaches a presentation bound to the payment it sends, and signs that payment", async () => {
  const shop = await stubShop();
  const seen: Request[] = [];
  const sent: SentPayment[] = [];
  const recording: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    seen.push(request.clone());
    return fetch(request);
  };
  try {
    const agent = createAgent({
      wallet: shop.wallet,
      agentId: AGENT_ID,
      key: shop.key,
      credentials: [await validCredential(shop.wallet)],
      domain: DOMAIN,
      gatewayUrl: shop.merchant.url,
      onSend: (payment) => sent.push(payment),
      fetch: recording,
    });
    const { response, settle } = await agent.buy(`${shop.merchant.url}${DATASET_PATH}`, "order_presentation_test");
    assert.equal(response.status, 200);
    assert.equal(settle?.success, true);

    // What went over the wire, read back from the request the merchant received.
    const paid = seen.find((r) => r.headers.has("payment-signature"))!;
    const { paymentRequest } = JSON.parse(Buffer.from(paid.headers.get("payment-signature")!, "base64").toString("utf8")).payload;
    const requestHash = await computeRequestHash(paymentRequest as DeclarationRequest);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].requestHash, requestHash);

    const { presentation, ...declared } = paymentRequest;
    const declaration = await verifyDeclaration(declared as SignedDeclaration<DeclarationRequest>);
    assert.equal(declaration.signer.kind, "recovered-secp256k1");
    assert.equal(declaration.signer.kind === "recovered-secp256k1" && getAddress(declaration.signer.address), shop.wallet.address);
    assert.ok(paymentRequest.sender_auth, "the scheme's deposit authorization is still there");

    const holder = didForAccount(SOURCE_NETWORK, shop.wallet.address);
    await verifyEnvelope(presentation, {
      challenge: requestHash,
      domain: DOMAIN,
      holder,
      extraCredentialContexts: issuerContexts(),
      now: new Date(),
      maxProofAgeMs: 60_000,
    });

    const agentSignature = decodeAgentSignature(paid.headers.get(AGENT_SIGNATURE_HEADER) ?? undefined)!;
    assert.deepEqual({ agentId: agentSignature.agentId, keyId: agentSignature.keyId }, { agentId: AGENT_ID, keyId: "K1" });
    const k1 = shop.directory.lookup(AGENT_ID)!.keys.get("K1")!.publicKey;
    assert.ok(verifyAgentSignature(agentSignature, k1, requestHash));
  } finally {
    await shop.merchant.close();
  }
});

test("a re-attempt while settling re-signs the presentation and lands on the same payment", async () => {
  const shop = await stubShop(2);
  const sent: SentPayment[] = [];
  const paymentIds: string[] = [];
  const recording: typeof fetch = async (input, init) => {
    const response = await fetch(input, init);
    const report = response.headers.get("payment-response");
    if (report) paymentIds.push(JSON.parse(Buffer.from(report, "base64").toString("utf8")).extensions.atum.paymentId);
    return response;
  };
  try {
    const agent = createAgent({
      wallet: shop.wallet,
      agentId: AGENT_ID,
      key: shop.key,
      credentials: [await validCredential(shop.wallet)],
      domain: DOMAIN,
      gatewayUrl: shop.merchant.url,
      onSend: (payment) => sent.push(payment),
      fetch: recording,
    });
    const outcome = await agent.buy(`${shop.merchant.url}${DATASET_PATH}`, "order_reattempt_test", { intervalMs: 10 });
    assert.equal(outcome.attempts, 3);
    assert.equal(outcome.settle?.success, true);
    // Every check ran before the payment first reached Atum; a re-attempt only has to come from the same wallet.
    assert.deepEqual(
      shop.checks.map((results) => results.map((r) => `${r.check} ${r.ok ? "✔" : "✘"}`)),
      [CHECK_NAMES.map((c) => `${c} ✔`), ["bound-to-payment ✔"], ["bound-to-payment ✔"]],
    );
    // Each attempt is a new payment request with its own presentation, under one request_id...
    assert.equal(new Set(sent.map((s) => s.requestHash)).size, 3);
    assert.equal(new Set(sent.map((s) => s.paymentRequest.request_id)).size, 1);
    assert.equal(new Set(sent.map((s) => JSON.stringify(s.paymentRequest.presentation))).size, 3);
    // ...that the purchase identifier resolves onto one payment.
    assert.equal(paymentIds.length, 3);
    assert.equal(new Set(paymentIds).size, 1);
  } finally {
    await shop.merchant.close();
  }
});

test("a key revoked while its payment settles still collects the purchase; the next purchase is refused", async () => {
  const shop = await stubShop(2);
  let revoked = false;
  const revokingAfterPending: typeof fetch = async (input, init) => {
    const response = await fetch(input, init);
    if (!revoked && response.headers.get("payment-response")) {
      shop.directory.revoke(AGENT_ID, "K1");
      revoked = true;
    }
    return response;
  };
  try {
    const agent = createAgent({
      wallet: shop.wallet,
      agentId: AGENT_ID,
      key: shop.key,
      credentials: [await validCredential(shop.wallet)],
      domain: DOMAIN,
      gatewayUrl: shop.merchant.url,
      fetch: revokingAfterPending,
    });
    const outcome = await agent.buy(`${shop.merchant.url}${DATASET_PATH}`, "order_revoked_while_settling", { intervalMs: 10 });
    assert.ok(revoked);
    assert.equal(outcome.attempts, 3);
    assert.equal(outcome.settle?.success, true);
    assert.equal(outcome.response.status, 200);
    assert.equal(((await outcome.response.json()) as { status: string }).status, "fulfilled");

    const before = { ...shop.merchant.calls };
    const next = await agent.buy(`${shop.merchant.url}${DATASET_PATH}`, "order_after_revocation", { intervalMs: 10 });
    assert.equal(next.response.status, 403);
    assert.equal(((await next.response.json()) as { check: string }).check, "agent-key-current");
    assert.deepEqual(shop.merchant.calls, before);
  } finally {
    await shop.merchant.close();
  }
});

test("a re-attempt skips checks only for the same wallet and purchase, bound to that attempt, for 10 minutes", async () => {
  const shop = await stubShop(1);
  let purchaseId = "order_known";
  const url = `${shop.merchant.url}${DATASET_PATH}`;
  const send = async (sent: Awaited<ReturnType<typeof presentPayment>>) =>
    fetch(url, {
      headers: {
        "payment-signature": Buffer.from(
          JSON.stringify({ x402Version: 2, payload: { paymentRequest: sent.paymentRequest }, extensions: { "payment-identifier": { info: { id: purchaseId } } } }),
        ).toString("base64"),
        [AGENT_SIGNATURE_HEADER]: encodeAgentSignature(sent.agentSignature),
      },
    });
  const k1 = { keyId: "K1", key: nacl.sign.keyPair.fromSecretKey(shop.key.secretKey) };
  try {
    const credential = await validCredential(shop.wallet);
    const requestId = "req_x402_known";
    const first = await send(await presentPayment(shop.wallet, [credential], k1, { requestId }));
    assert.equal(first.status, 402, "the stub's first answer: still settling");
    const calls = { ...shop.merchant.calls };

    const other = await presentPayment(shop.wallet, [credential], k1);
    const unbound = await send(await presentPayment(shop.wallet, [credential], k1, { requestId, challenge: other.requestHash }));
    assert.equal(unbound.status, 403);
    assert.equal(((await unbound.json()) as { check: string }).check, "bound-to-payment");
    assert.deepEqual(shop.checks.at(-1)!.map((r) => r.check), ["bound-to-payment"]);

    // Another wallet presenting this request_id is a new purchase.
    const stranger = randomWallet();
    const theirs = await send(await presentPayment(stranger, [await validCredential(stranger)], k1, { requestId }));
    assert.equal(theirs.status, 403);
    assert.equal(shop.checks.at(-1)!.length, CHECK_NAMES.length);
    assert.deepEqual(shop.merchant.calls, calls);

    // A new purchase identifier under a known request_id is a new purchase: checked in full, and K1 is revoked.
    shop.directory.revoke(AGENT_ID, "K1");
    purchaseId = "order_new";
    const renamed = await send(await presentPayment(shop.wallet, [credential], k1, { requestId }));
    assert.equal(renamed.status, 403);
    assert.equal(((await renamed.json()) as { check: string }).check, "agent-key-current");
    purchaseId = "order_known";
    assert.deepEqual(shop.merchant.calls, calls);

    // The merchant remembers the purchase for 10 minutes from Atum's first answer, however often it is
    // re-attempted; a re-attempt after that is checked in full.
    const start = Date.now();
    const reattemptAt = async (minutes: number) => {
      mock.timers.enable({ apis: ["Date"], now: start + minutes * 60_000 });
      try {
        return await send(await presentPayment(shop.wallet, [credential], k1, { requestId }));
      } finally {
        mock.timers.reset();
      }
    };
    assert.equal((await reattemptAt(6)).status, 200, "inside the window, with K1 revoked: collected");
    assert.deepEqual(shop.merchant.calls, { verify: calls.verify + 1, settle: calls.settle + 1 });
    const late = await reattemptAt(11);
    assert.equal(late.status, 403);
    assert.equal(((await late.json()) as { check: string }).check, "agent-key-current");
    assert.deepEqual(shop.merchant.calls, { verify: calls.verify + 1, settle: calls.settle + 1 });
  } finally {
    await shop.merchant.close();
  }
});

/** The checks each paid request ran, as `name ✔` / `name ✘`. */
const ranChecks = (checks: CheckResult[][]): string[][] => checks.map((results) => results.map((r) => `${r.check} ${r.ok ? "✔" : "✘"}`));
const ALL_PASS = CHECK_NAMES.map((c) => `${c} ✔`);

async function buyFrom(shop: Awaited<ReturnType<typeof stubShop>>, purchaseId: string) {
  const agent = createAgent({
    wallet: shop.wallet,
    agentId: AGENT_ID,
    key: shop.key,
    credentials: [await validCredential(shop.wallet)],
    domain: DOMAIN,
    gatewayUrl: shop.merchant.url,
  });
  return agent.buy(`${shop.merchant.url}${DATASET_PATH}`, purchaseId, { intervalMs: 10 });
}

test("a facilitator outage on a re-attempt does not end the purchase", async () => {
  const stub = stubFacilitator({ pendingAttempts: 1 });
  let settles = 0;
  const shop = await stubShop(0, {
    verify: stub.verify,
    settle: async (body) => {
      if (++settles === 2) throw new Error("connect ECONNREFUSED");
      return stub.settle(body);
    },
  });
  const logged = console.error;
  console.error = () => {};
  try {
    const outcome = await buyFrom(shop, "order_through_outage");
    assert.equal(outcome.attempts, 3);
    assert.equal(outcome.response.status, 200);
    assert.deepEqual(ranChecks(shop.checks), [ALL_PASS, ["bound-to-payment ✔"], ["bound-to-payment ✔"]]);
  } finally {
    console.error = logged;
    await shop.merchant.close();
  }
});

test("a settle answer that names no payment is not remembered: the re-attempt is checked in full", async () => {
  const stub = stubFacilitator();
  let settles = 0;
  const shop = await stubShop(0, {
    verify: stub.verify,
    settle: async (body) =>
      ++settles === 1
        ? { success: false, transaction: "", network: SOURCE_NETWORK, errorReason: "settlement_pending" }
        : stub.settle(body),
  });
  try {
    const outcome = await buyFrom(shop, "order_unnamed_pending");
    assert.equal(outcome.response.status, 200);
    assert.deepEqual(ranChecks(shop.checks), [ALL_PASS, ALL_PASS]);
  } finally {
    await shop.merchant.close();
  }
});

test("settings: a stub run unless PRIVATE_KEY is set; a real run needs DEST_ADDRESS", () => {
  assert.equal(settingsFromEnv({}).real, false);
  assert.equal(settingsFromEnv({ PRIVATE_KEY: "" }).real, false);
  assert.throws(() => settingsFromEnv({ RUN_REAL_E2E: "1" }), /RUN_REAL_E2E=1 needs PRIVATE_KEY/);

  const key = Wallet.createRandom().privateKey;
  assert.throws(() => settingsFromEnv({ PRIVATE_KEY: key }), /needs DEST_ADDRESS/);
  const real = settingsFromEnv({ PRIVATE_KEY: key, DEST_ADDRESS: "0x742D35cC6634c0532925a3b844Bc9e7595F41360", GATEWAY_URL: "" });
  assert.equal(real.real, true);
  assert.equal(real.gatewayUrl, "https://payment-gw.production-testnet.atum.xyz");
  assert.equal(real.domain, "did:web:testnet.atum.network");
  assert.equal(real.rpcUrl, "https://rpc.moderato.tempo.xyz");
  assert.throws(() => settingsFromEnv({ STUB_PENDING_ATTEMPTS: "two" }), /STUB_PENDING_ATTEMPTS must be a whole number/);
});

test("a real-run agent refuses to approve when RPC_URL is another chain than the payment's", async () => {
  const shop = await stubShop();
  // Answers eth_chainId as Ethereum mainnet; the payment is from Tempo Moderato.
  const rpc = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const calls = [JSON.parse(body)].flat() as Array<{ id: number }>;
      const answers = calls.map(({ id }) => ({ jsonrpc: "2.0", id, result: "0x1" }));
      res.setHeader("content-type", "application/json").end(JSON.stringify(Array.isArray(JSON.parse(body)) ? answers : answers[0]));
    });
  });
  await new Promise<void>((resolve) => rpc.listen(0, resolve));
  try {
    const agent = createAgent({
      wallet: shop.wallet,
      agentId: AGENT_ID,
      key: shop.key,
      credentials: [await validCredential(shop.wallet)],
      domain: DOMAIN,
      gatewayUrl: shop.merchant.url,
      rpcUrl: `http://localhost:${(rpc.address() as AddressInfo).port}`,
    });
    await assert.rejects(agent.buy(`${shop.merchant.url}${DATASET_PATH}`, "order_wrong_rpc_chain"), /RPC_URL is chain 1, but the payment is from eip155:42431/);
    assert.deepEqual(shop.merchant.calls, { verify: 0, settle: 0 });
    assert.equal(shop.checks.length, 0, "nothing was sent to the merchant");
  } finally {
    rpc.closeAllConnections();
    rpc.close();
    await shop.merchant.close();
  }
});

test("a real-run merchant reads its corridor from the gateway and settles through Atum's facilitator", async () => {
  // Stands in for the gateway: its /v1/defaults, and the facilitator under /x402/v1.
  const stubGateway = await stubShop();
  const received: Array<{ path: string; body: FacilitatorRequest }> = [];
  const facilitator = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      received.push({ path: req.url ?? "", body: JSON.parse(body) });
      const answer = req.url?.endsWith("/verify")
        ? { isValid: true }
        : { success: true, transaction: `0x${"ab".repeat(32)}`, network: "eip155:84532", extensions: { atum: { paymentId: "pay_real_path" } } };
      res.setHeader("content-type", "application/json").end(JSON.stringify(answer));
    });
  });
  await new Promise<void>((resolve) => facilitator.listen(0, resolve));
  const facilitatorUrl = `http://localhost:${(facilitator.address() as AddressInfo).port}/x402/v1`;

  const wallet = randomWallet();
  const directory = new AgentDirectory();
  let merchant: Awaited<ReturnType<typeof startMerchant>> | undefined;
  try {
    const contracts = await corridorFromGateway(stubGateway.merchant.url);
    assert.deepEqual(contracts, STUB_CORRIDOR);
    merchant = await startMerchant({
      contracts,
      destAddress: "0x742D35cC6634c0532925a3b844Bc9e7595F41360",
      facilitator: httpFacilitator(facilitatorUrl),
      directory,
      domain: DOMAIN,
    });
    const agent = createAgent({
      wallet,
      agentId: AGENT_ID,
      key: await enrolAgent(directory, wallet, "K1"),
      credentials: [await validCredential(wallet)],
      domain: DOMAIN,
      gatewayUrl: stubGateway.merchant.url,
    });
    const { response, settle } = await agent.buy(`${merchant.url}${DATASET_PATH}`, "order_real_path_test");
    assert.equal(response.status, 200);
    assert.equal(settle?.extensions?.atum?.paymentId, "pay_real_path");
    assert.deepEqual(received.map((r) => r.path), ["/x402/v1/verify", "/x402/v1/settle"]);
    const offer = received[1].body.paymentRequirements;
    assert.deepEqual(
      [offer.extra.atum.escrow, offer.extra.atum.reserver, offer.extra.atum.releaser, offer.extra.atum.fulfillmentProxy],
      [STUB_CORRIDOR.escrow, STUB_CORRIDOR.reserver, STUB_CORRIDOR.releaser, STUB_CORRIDOR.fulfillmentProxy],
    );
    assert.ok((received[1].body.paymentPayload.payload.paymentRequest as { presentation?: unknown }).presentation);
  } finally {
    facilitator.closeAllConnections();
    facilitator.close();
    await merchant?.close();
    await stubGateway.merchant.close();
  }
});

/** Answers as the gateway does: corridor defaults, the x402 facilitator, and a payment's status. */
async function fakeGateway() {
  let payments = 0;
  const app = express();
  app.use(express.json());
  app.get("/v1/defaults", (req, res) => {
    const chainId = String(req.query.chain_id);
    const token = { [SOURCE_NETWORK]: { symbol: "pathUSD", address: SOURCE_ASSET, decimals: 6 }, [DEST_NETWORK]: { symbol: "USDC", address: DEST_ASSET, decimals: 6 } }[chainId];
    if (!token) return void res.status(404).end();
    res.json({
      chain_id: chainId,
      escrow_contract: STUB_CORRIDOR.escrow,
      quote_selector: STUB_CORRIDOR.reserver,
      fulfillment_proxy: STUB_CORRIDOR.fulfillmentProxy,
      fulfillment_verifier: { account: STUB_CORRIDOR.releaser, endpoint: STUB_CORRIDOR.fulfillmentVerifierEndpoint },
      tokens: [token],
    });
  });
  app.post("/x402/v1/verify", (_req, res) => void res.json({ isValid: true }));
  // A settled answer names only the payout on the destination chain, as Atum's does.
  app.post("/x402/v1/settle", (_req, res) => {
    payments++;
    res.json({
      success: true,
      transaction: `0x${"de".repeat(32)}`,
      network: DEST_NETWORK,
      extensions: { atum: { paymentId: `0x${String(payments).padStart(64, "0")}`, state: "finalizing" } },
    });
  });
  app.get("/v1/payments/:id/status", (req, res) =>
    void res.json({
      payment_id: req.params.id,
      status: "finalizing",
      transactions: {
        deposit: { transaction_hash: `0x${"5e".repeat(32)}`, chain_id: SOURCE_NETWORK },
        fulfillment: { transaction_hash: `0x${"de".repeat(32)}`, chain_id: DEST_NETWORK },
      },
    }),
  );
  const server = app.listen(0);
  await new Promise<void>((resolve) => server.once("listening", resolve));
  return { url: `http://localhost:${(server.address() as AddressInfo).port}`, payments: () => payments, server };
}

/** Answers eth_chainId as Tempo Moderato and every allowance read as unlimited, so no approval is sent. */
async function fakeTempoRpc() {
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const parsed = JSON.parse(body);
      const answer = (call: { id: number; method: string }) => ({
        jsonrpc: "2.0",
        id: call.id,
        result: call.method === "eth_chainId" ? "0xa5bf" : call.method === "eth_call" ? `0x${"f".repeat(64)}` : "0x1",
      });
      res.setHeader("content-type", "application/json").end(JSON.stringify(Array.isArray(parsed) ? parsed.map(answer) : answer(parsed)));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  return { url: `http://localhost:${(server.address() as AddressInfo).port}`, server };
}

test("npm start (real mode, fake gateway) prints the payment id, status link and both explorer links", { timeout: 120_000 }, async () => {
  const gateway = await fakeGateway();
  const rpc = await fakeTempoRpc();
  try {
    const { code, stdout, stderr } = await run("src/main.ts", [], {
      PRIVATE_KEY: Wallet.createRandom().privateKey,
      DEST_ADDRESS: "0x742D35cC6634c0532925a3b844Bc9e7595F41360",
      GATEWAY_URL: gateway.url,
      RPC_URL: rpc.url,
    });
    assert.equal(code, 0, `exit ${code}\n${stdout}\n${stderr}`);
    const first = `0x${"1".padStart(64, "0")}`;
    assert.match(stdout, new RegExp(`6\\. Atum settled: payment ${first}`));
    assert.ok(stdout.includes(`status:  ${gateway.url}/v1/payments/${first}/status`), stdout);
    assert.ok(stdout.includes(`Tempo (Moderato) deposit:  https://explore.testnet.tempo.xyz/tx/0x${"5e".repeat(32)}`), stdout);
    assert.ok(stdout.includes(`Base Sepolia payout:  https://sepolia.basescan.org/tx/0x${"de".repeat(32)}`), stdout);
    assert.match(stdout, /✔ paid with K2, every check passed · payment 0x0+2/);
    assert.equal(gateway.payments(), 2, "the revoked key's payment never reached the facilitator");
  } finally {
    gateway.server.closeAllConnections();
    gateway.server.close();
    rpc.server.closeAllConnections();
    rpc.server.close();
  }
});

/** A merchant over `facilitator`, and the headers of a payment that passes every check. */
async function shopWith(facilitator: Facilitator) {
  const wallet = randomWallet();
  const agent = await enrolledAgent(wallet);
  const merchant = await startMerchant({
    contracts: STUB_CORRIDOR,
    destAddress: "0x000000000000000000000000000000000000dEaD",
    facilitator,
    directory: agent.directory,
    domain: DOMAIN,
  });
  const sent = await presentPayment(wallet, [await validCredential(wallet)], agent);
  const headers = {
    "payment-signature": Buffer.from(JSON.stringify({ x402Version: 2, payload: { paymentRequest: sent.paymentRequest } })).toString("base64"),
    [AGENT_SIGNATURE_HEADER]: encodeAgentSignature(sent.agentSignature),
  };
  return { merchant, headers, url: `${merchant.url}${DATASET_PATH}` };
}

const never: Facilitator = {
  verify: async () => assert.fail("/verify must not be called"),
  settle: async () => assert.fail("/settle must not be called"),
};

test("the merchant answers 400 to an unreadable payment, and calls no facilitator", async () => {
  const { merchant, url } = await shopWith(never);
  try {
    const garbled = await fetch(url, { headers: { "payment-signature": "%%%" } });
    assert.equal(garbled.status, 400);
    const empty = await fetch(url, { headers: { "payment-signature": Buffer.from(JSON.stringify({ payload: {} })).toString("base64") } });
    assert.equal(empty.status, 400);
    assert.deepEqual(merchant.calls, { verify: 0, settle: 0 });
  } finally {
    await merchant.close();
  }
});

test("a payment /verify finds invalid is answered 402 and never settled", async () => {
  const { merchant, headers, url } = await shopWith({
    verify: async () => ({ isValid: false, invalidReason: "insufficient_allowance" }),
    settle: never.settle,
  });
  try {
    const res = await fetch(url, { headers });
    assert.equal(res.status, 402);
    assert.equal(((await res.json()) as { error?: string }).error, "insufficient_allowance");
    assert.deepEqual(merchant.calls, { verify: 1, settle: 0 });
  } finally {
    await merchant.close();
  }
});

for (const failing of ["verify", "settle"] as const) {
  test(`a facilitator /${failing} that fails is answered 502, without its error`, async () => {
    const secret = "upstream said: connect ECONNREFUSED 10.0.0.7:8443";
    const { merchant, headers, url } = await shopWith({
      verify: async () => {
        if (failing === "verify") throw new Error(secret);
        return { isValid: true };
      },
      settle: async () => {
        throw new Error(secret);
      },
    });
    const logged = console.error;
    console.error = () => {};
    try {
      const res = await fetch(url, { headers });
      assert.equal(res.status, 502);
      const body = await res.text();
      assert.match(body, new RegExp(`/${failing} unreachable`));
      assert.ok(!body.includes("ECONNREFUSED"), body);
      assert.equal(res.headers.get("payment-response"), null);
    } finally {
      console.error = logged;
      await merchant.close();
    }
  });
}

test("a copy of a paid request is refused with 409 and never reaches Atum again", async () => {
  const { merchant, headers, url } = await shopWith(stubFacilitator());
  try {
    assert.equal((await fetch(url, { headers })).status, 200);
    assert.deepEqual(merchant.calls, { verify: 1, settle: 1 });

    mock.timers.enable({ apis: ["Date"], now: Date.now() + 4 * 60_000 });
    try {
      const replay = await fetch(url, { headers });
      assert.equal(replay.status, 409);
      assert.equal(replay.headers.get("payment-response"), null);
    } finally {
      mock.timers.reset();
    }
    assert.deepEqual(merchant.calls, { verify: 1, settle: 1 });
  } finally {
    await merchant.close();
  }
});

test("two copies of one payment sent at once: one is served, the other refused", async () => {
  const stub = stubFacilitator();
  // A slow /verify keeps the first copy in flight while the second arrives.
  const { merchant, headers, url } = await shopWith({
    verify: async (body) => {
      await new Promise((resolve) => setTimeout(resolve, 300));
      return stub.verify(body);
    },
    settle: stub.settle,
  });
  try {
    const statuses = (await Promise.all([fetch(url, { headers }), fetch(url, { headers })])).map((r) => r.status);
    assert.deepEqual(statuses.sort(), [200, 409]);
    assert.deepEqual(merchant.calls, { verify: 1, settle: 1 });
  } finally {
    await merchant.close();
  }
});

test("a client over the rate limit is answered 429 before any check runs", async () => {
  const { merchant, headers, url } = await shopWith(never);
  try {
    for (let i = 0; i < RATE_LIMIT_PER_MINUTE; i++) assert.equal((await fetch(url)).status, 402);
    const limited = await fetch(url, { headers });
    assert.equal(limited.status, 429);
    assert.deepEqual(merchant.calls, { verify: 0, settle: 0 });
  } finally {
    await merchant.close();
  }
});
