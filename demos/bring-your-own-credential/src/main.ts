/*
 * Copyright (c) 2026 Atum Labs, Inc.
 * SPDX-License-Identifier: MIT
 */

/**
 * `npm start`: the whole story in one process. The merchant listens on a local port, and the
 * agent pays it over HTTP with the issuer's credential attached. Then the agent's key changes:
 * the new key, under the same agent ID, still passes, and a revoked one is refused.
 */

import "dotenv/config";
import { randomBytes } from "node:crypto";
import nacl from "tweetnacl";
import { didForAccount } from "@atumlabs/payment-gateway-client/signing";
import { createAgent, type Agent } from "./agent.js";
import { CHECK_NAMES, type CheckName, type CheckResult } from "./checks.js";
import { AgentDirectory, walletLinkMessage } from "./directory.js";
import { banner, chainName, corridorLabel, formatAmount, assetName, style, txLink } from "./display.js";
import { atSecond, issueCredential } from "./issuer.js";
import { DATASET_PATH, DEST_NETWORK, SOURCE_NETWORK, type Refusal, type RunningMerchant } from "./merchant.js";
import { describeError, type PurchaseOutcome } from "./purchase.js";
import { AGENT_ID, enrolAgent, settingsFromEnv, startMerchantFor, trustedGateway } from "./setup.js";

const DAY_MS = 24 * 3600_000;

const step = (n: number, message: string): void => console.log(`  ${n}. ${message}`);
const detail = (message: string): void => console.log(`     ${message}`);
const ok = (text: string): string => `${style.green("✔")} ${text}`;
const fail = (text: string): string => `✘ ${text}`;

function fatal(message: string): never {
  console.error(`\n${fail(message)}`);
  process.exit(1);
}

const settings = (() => {
  try {
    return settingsFromEnv();
  } catch (err) {
    return fatal((err as Error).message);
  }
})();
const { wallet } = settings;

banner("bring your own credential", settings.real ? "real settlement" : "stub  ·  no funds");
console.log(
  settings.real
    ? `Settling through ${new URL(settings.gatewayUrl!).origin} · presentation domain ${settings.domain}\n`
    : `Stub run: a throwaway wallet, and a merchant that settles in-process. Set PRIVATE_KEY for a real run.\n`,
);

const label = (check: CheckName, keyId: string): string =>
  ({
    "issuer-signature": "signed by the issuer",
    "not-expired": "not expired",
    "about-payer": `about ${wallet.address}`,
    "bound-to-payment": "for this payment",
    "agent-key-current": `${keyId} current for ${AGENT_ID}`,
  })[check];

const printChecks = (results: CheckResult[], keyId: string): void =>
  detail(results.map((r) => (r.ok ? ok(label(r.check, keyId)) : `${fail(label(r.check, keyId))}: ${r.reason}`)).join("  "));

// Steps 3-5 narrate the first payment; later payments are summed up in step 8.
const told = new Set<string>();
const once = (key: string, tell: () => void): void => {
  if (told.has(key)) return;
  told.add(key);
  tell();
};

const directory = new AgentDirectory();
let lastChecks: CheckResult[] = [];
let merchant: RunningMerchant;
try {
  merchant = await startMerchantFor(settings, directory, (results) => {
    // A re-attempt of a purchase at Atum runs only bound-to-payment; keep the purchase's full run.
    if (results.length === CHECK_NAMES.length) lastChecks = results;
    once("checks", () => {
      step(5, "Merchant checked, before any money moved:");
      printChecks(results, currentKeyId);
    });
  });
} catch (err) {
  fatal(`the merchant could not start: ${describeError(err)}`);
}

// 1. The issuer vouches for the wallet and names its agent.
const payer = didForAccount(SOURCE_NETWORK, wallet.address);
const expires = atSecond(Date.now() + 90 * DAY_MS);
const credential = await issueCredential(payer, { agentId: AGENT_ID, expirationDate: expires });
step(1, `Issuer signed a credential for ${wallet.address}: cardholderVerified · ${AGENT_ID} · expires ${expires.slice(0, 10)}`);

// 2. The wallet claims the agent ID, and the agent's first key goes into the directory.
let currentKeyId = "K1";
const k1 = await enrolAgent(directory, wallet, currentKeyId);
step(2, `Wallet signed "${walletLinkMessage(AGENT_ID, wallet.address)}"; agent key K1 is ${AGENT_ID}'s current key`);

const agent: Agent = createAgent({
  wallet,
  agentId: AGENT_ID,
  key: k1,
  credentials: [credential],
  domain: settings.domain,
  gatewayUrl: trustedGateway(settings, merchant),
  rpcUrl: settings.rpcUrl,
  onChallenge: (c) =>
    once("challenge", () => {
      const corridor = corridorLabel(c.network, c.asset, c.extra.atum.destination.network, c.extra.atum.destination.asset);
      const amount = `${formatAmount(c.extra.atum.fulfillmentAmount)} ${assetName(c.extra.atum.destination.asset)}`;
      step(3, `Agent → merchant: GET ${DATASET_PATH} → 402: pay ${amount}, ${corridor}`);
    }),
  onSend: (sent) =>
    once("send", () => step(4, `Agent paid: payment signed, credential attached and bound to it, signed with ${sent.keyId}`)),
});

const url = `${merchant.url}${DATASET_PATH}`;
const newPurchaseId = (): string => `order_${randomBytes(10).toString("hex")}`;

async function buy(): Promise<PurchaseOutcome> {
  try {
    return await agent.buy(url, newPurchaseId());
  } catch (err) {
    return fatal(`the purchase did not complete: ${describeError(err)}`);
  }
}

/** The settled payment's id, or exits when the purchase did not settle. */
async function settledPayment(outcome: PurchaseOutcome): Promise<string> {
  const { response, settle } = outcome;
  if (!settle?.success || !response.ok) {
    const body = await response.text();
    fatal(`not settled (HTTP ${response.status}): ${body}`);
  }
  const paymentId = settle.extensions?.atum?.paymentId;
  if (!paymentId) fatal("settled, but the settlement report names no payment id");
  return paymentId;
}

// 3-7. The first purchase, narrated by the agent's and merchant's callbacks.
const first = await buy();
const paymentId = await settledPayment(first);
if (settings.real) {
  // The settle answer names the payout; the deposit is read once from the payment's status,
  // the same link Atum hands out for a payment that is still settling.
  const settle = first.settle!;
  const statusUrl = `${settings.gatewayUrl}/v1/payments/${encodeURIComponent(paymentId)}/status`;
  let deposit: { transaction_hash?: string; chain_id?: string } | undefined;
  try {
    const res = await fetch(statusUrl);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    deposit = ((await res.json()) as { transactions?: { deposit?: typeof deposit } }).transactions?.deposit;
  } catch (err) {
    fatal(`settled, but the payment status did not answer: ${describeError(err)}`);
  }
  const sourceChain = deposit?.chain_id ?? SOURCE_NETWORK;
  const destChain = settle.network ?? DEST_NETWORK;
  step(6, `Atum settled: payment ${paymentId}`);
  detail(`status:  ${statusUrl}`);
  detail(`${chainName(sourceChain)} deposit:  ${txLink(sourceChain, deposit?.transaction_hash)}`);
  detail(`${chainName(destChain)} payout:  ${txLink(destChain, settle.transaction)}`);
  if (!deposit?.transaction_hash || !settle.transaction) fatal("the payment status or the settle answer is missing a transaction");
} else {
  step(6, `Settled in-process (stub, no funds moved): payment ${paymentId}`);
}
const { dataset } = (await first.response.json()) as { dataset: { title: string; rows: number } };
step(7, `Dataset delivered: ${dataset.title} (${dataset.rows.toLocaleString("en-US")} rows)`);

// 8. The key changes; the agent ID does not.
const k2 = nacl.sign.keyPair();
directory.rotate(AGENT_ID, "K2", k2.publicKey);
currentKeyId = "K2";
agent.useKey({ keyId: "K2", secretKey: k2.secretKey });
step(8, `Key change: K2 is now ${AGENT_ID}'s current key, K1 is revoked`);

const second = await buy();
const secondPaymentId = await settledPayment(second);
if (!lastChecks.every((r) => r.ok)) fatal("the rotated key did not pass every check");
detail(`${ok(`paid with K2, every check passed`)} · payment ${secondPaymentId}`);

directory.revoke(AGENT_ID, "K2");
const before = { ...merchant.calls };
const third = await buy();
const refusal = (await third.response.json().catch(() => ({}))) as Partial<Refusal>;
const untouched = merchant.calls.verify === before.verify && merchant.calls.settle === before.settle;
if (third.response.status !== 403 || refusal.check !== "agent-key-current" || !untouched) {
  fatal(`expected a refusal at agent-key-current with nothing sent to Atum, got HTTP ${third.response.status} ${JSON.stringify(refusal)}`);
}
detail(`K2 revoked → ${fail(`merchant refused at ${refusal.check} (${refusal.reason}), nothing paid`)}`);

await merchant.close();
process.exit(0);
