/*
 * Copyright (c) 2026 Atum Labs, Inc.
 * SPDX-License-Identifier: MIT
 */

import "dotenv/config";
import { randomBytes } from "node:crypto";
import { ethers } from "ethers";
import { Credential, Receipt } from "mppx";
import { Mppx } from "mppx/client";
import {
  registerClient,
  ensureSourceApproval,
  atumGatewayTrust,
  type AtumEscrowChallenge,
} from "@atumlabs/mppx-atum-escrow/client";
import { describeError, payPurchase } from "./purchase.js";
import { banner, detail, line, logArrival, settledAfter } from "./display.js";

const { PRIVATE_KEY, MERCHANT_URL = "http://localhost:4030/paid", RPC_URL, PURCHASE_ID, GATEWAY_URL } =
  process.env;

// A stub run needs a well-formed key, not a funded one: the payment is signed offline and
// never touches a chain. So rather than stop a first run to go and produce a key, generate
// a throwaway one when none is set.
//
// RPC_URL is what separates that from a real settlement — it is only set when there is a
// chain to approve on. There a generated key would mean an unfunded address, and the first
// thing to notice would be a failed transaction rather than the missing config behind it,
// so keep refusing.
if (!PRIVATE_KEY && RPC_URL) {
  console.error("Error: PRIVATE_KEY is required in .env for real settlement (RPC_URL is set).");
  process.exit(1);
}

const privateKey = PRIVATE_KEY || ethers.Wallet.createRandom().privateKey;

// Names the purchase this run is paying for. The merchant stamps it into the 402
// challenge, the client derives the payment's identity from it, and Atum resolves a
// re-attempt onto the original payment instead of taking a second one.
//
// This identifies ONE PAYMENT, not an order. An order can outlive several payments: if a
// payment fails terminally its identifier is spent for good, and charging for the same
// goods again means a new identifier. So a real merchant derives this from both — e.g.
// `${order.id}-${order.paymentAttempts}` → "books-123-2". See the README.
//
// A fresh id per run is the safe default: each run is a new payment. Set PURCHASE_ID to
// resume one that was interrupted while it was still settling:
//
//   PURCHASE_ID=<the id printed below> npm run pay
//
// Don't put PURCHASE_ID in .env: a value left set there would make every run re-attempt
// the same payment, and later runs would be served without paying.
const purchaseId = PURCHASE_ID || `order_${randomBytes(10).toString("hex")}`;

// The purchase is part of the resource, the way an invoice or job id already is in most
// merchant APIs (/invoices/4711/pdf). That is how the merchant knows which purchase to
// name in the challenge, before any payment exists.
const resourceUrl = `${MERCHANT_URL.replace(/\/$/, "")}/${encodeURIComponent(purchaseId)}`;

// The source-chain account is derived from the key. The server rejects a credential
// whose deposit signature does not recover to this account, so the two must match.
const account = new ethers.Wallet(privateKey).address;

// Banner stays neutral. RPC_URL only means "there is a chain to approve on"; the
// merchant may still be a stub. The receipt line is what carries stub vs real.
banner("MPP payer");

if (!PRIVATE_KEY) {
  line("🔑", `No PRIVATE_KEY set — signing this stub run with a throwaway key (${account}).`);
}

// Before signing, the client checks the escrow and roles the merchant's challenge names
// against an Atum gateway this payer trusts, and refuses a payment through any other. Which
// gateway is the payer's choice and never comes from the challenge: Atum's production
// gateways by default, or GATEWAY_URL — a local devnet, or the stub merchant, which answers
// for its own placeholder corridor.
// An empty GATEWAY_URL (a blank line in .env) means unset.
const gatewayUrl = GATEWAY_URL || undefined;
const trust = gatewayUrl ? atumGatewayTrust({ gateways: [gatewayUrl] }) : undefined;
// Printed as its origin: a gateway URL can carry a credential in its path or query.
const trustedLabel = !gatewayUrl
  ? "Atum's production gateways"
  : URL.canParse(gatewayUrl)
    ? new URL(gatewayUrl).origin
    : "(GATEWAY_URL is not a valid URL)";
console.log(`Trusting the corridors vouched for by ${trustedLabel}.`);

// Register `atum-escrow` on the mppx client. The private key is bound to the
// challenge's source chain automatically, so one registration pays any supported source.
// Keep it the only method: attemptPurchase approves the source of whatever challenge the
// credential answers, and only `atum-escrow` checks that source against the trusted gateway.
const method = registerClient({ signer: { privateKey }, account, ...(trust ? { trust } : {}) });
const mppx = Mppx.create({ methods: [method] });

/**
 * Refuse to approve on a different chain than the one the payment names.
 *
 * The corridor is configurable on both sides (the merchant's SOURCE_NETWORK, this
 * client's RPC_URL), and the two are set independently — so "I repointed the corridor
 * but not the RPC" is the natural mistake, and on-chain revert is otherwise the first
 * thing that notices.
 */
async function assertSignerOnNetwork(provider: ethers.Provider, caip2: string): Promise<void> {
  // Networks are CAIP-2 `namespace:reference`. `eip155` is the namespace for every EVM
  // chain (named after EIP-155, which introduced chain ids), and the reference is the
  // chain id itself — so "eip155:84532" is Base Sepolia.
  const [namespace, reference] = caip2.split(":");
  // Only EVM sources are checkable here: a chain id and an ethers provider are
  // EVM-specific, and a non-EVM source (e.g. `solana:…`) never reaches this client
  // anyway — the signer registered above is an EVM key.
  if (namespace !== "eip155" || !reference) return;
  const expected = BigInt(reference);
  const actual = (await provider.getNetwork()).chainId;
  if (actual !== expected) {
    throw new Error(
      `RPC_URL is chain ${actual}, but this payment settles on ${caip2} (chain ${expected}). ` +
        `Point RPC_URL at that chain: approving on the wrong one lets the escrow deposit ` +
        `revert at settlement, which is a terminal failure that spends this purchase id.`,
    );
  }
}

// Optional: when RPC_URL is set, approve the source token (Permit2) before paying so the
// escrow deposit does not revert at settlement. The token, the chain, and the amount the
// allowance must cover come from the 402 challenge. Leave RPC_URL unset against the
// default stub merchant — there is no real chain to approve on.
//
// This runs from attemptPurchase below rather than from an mppx event handler: mppx
// discards errors thrown by its handlers, so a handler could not stop a purchase on a
// chain mismatch or a failed approval.
type ChallengeSource = AtumEscrowChallenge["request"]["source"];
let prepareSource: ((source: ChallengeSource) => Promise<void>) | undefined;
if (RPC_URL) {
  const provider = new ethers.JsonRpcProvider(RPC_URL);
  const signer = new ethers.Wallet(privateKey, provider);
  prepareSource = async (source) => {
    // The challenge names the chain the payment settles on; RPC_URL names the chain
    // this signer is bound to. Nothing links the two, so a mismatch is silent — and it
    // is not harmless: the approval lands on the wrong chain, the escrow deposit
    // reverts at settlement, and a terminal failure spends this purchase identifier for
    // good. Check here, while it is still a config error rather than a lost payment.
    await assertSignerOnNetwork(provider, source.network);

    const result = await ensureSourceApproval({
      network: source.network,
      token: source.asset,
      owner: account,
      signer,
      requiredAllowance: BigInt(source.amount),
    });
    console.log(
      result.alreadySufficient
        ? "✅  Source token already approved."
        : `✍️  Approved source token (tx ${result.txHash}).`,
    );
  };
}

function logUnavailable(reason: string): void {
  console.log(`   Destination  settlement details unavailable (${reason})`);
}

// The payout the receipt names: `reference` is its transaction and `destinationChainId` the
// chain it is on. The source deposit is not on the receipt; the merchant logs it.
function payoutFromReceipt(header: string | null): {
  stub: boolean;
  chainId?: string;
  hash?: string;
  state?: string;
} | undefined {
  if (!header) {
    logUnavailable("no receipt");
    return undefined;
  }
  try {
    const receipt = Receipt.deserialize(header) as {
      reference?: string;
      paymentId?: string;
      state?: string;
      destinationChainId?: string;
    };
    if (!receipt.destinationChainId && !receipt.reference) {
      logUnavailable("no payout on the receipt");
      return undefined;
    }
    return {
      // The example merchant's stub names its payments pay_stub_…; a gateway payment id never
      // starts that way, and the stub's hashes are placeholders not worth linking to.
      stub: receipt.paymentId?.startsWith("pay_stub_") ?? false,
      chainId: receipt.destinationChainId,
      hash: receipt.reference,
      state: receipt.state,
    };
  } catch {
    logUnavailable("unreadable receipt");
    return undefined;
  }
}

/**
 * One attempt at the purchase: ask for the resource, sign a credential for the challenge
 * it answers with, and resubmit. `mppx.rawFetch` bypasses mppx's own automatic 402
 * handling so the re-attempt loop in ./purchase.ts drives the pacing.
 *
 * Every attempt signs a NEW credential, because its deadlines are absolute timestamps
 * fixed when it is signed. The purchase identifier is what stays fixed, and it comes from
 * the URL.
 */
async function attemptPurchase(): Promise<Response> {
  const challengeResponse = await mppx.rawFetch(resourceUrl);
  if (challengeResponse.status !== 402) return challengeResponse;
  // Building the credential is where the method checks the challenge against the trusted
  // gateway and the spend cap, so a challenge it refuses stops here, before any request
  // to RPC_URL.
  let credential = await mppx.createCredential(challengeResponse);
  if (prepareSource) {
    const { challenge } = Credential.deserialize(credential);
    await prepareSource((challenge as AtumEscrowChallenge).request.source);
    // Build it again so its quote deadline starts once the approval is confirmed rather
    // than while waiting for it. Both credentials carry the same request id and Permit2
    // nonce, so the first one could never be used alongside this one. The first is still a
    // real signature: with a remote signer, expect two signing calls per attempt.
    credential = await mppx.createCredential(challengeResponse);
  }
  return mppx.rawFetch(resourceUrl, { headers: { Authorization: credential } });
}

line("🎯", `Purchase ${purchaseId}`);
line("📡", `Requesting resource: ${resourceUrl}`);

try {
  // Re-attempts while settlement is still in flight. Cross-chain settlement can outrun
  // the gateway's ~30s synchronous window; the re-attempt is what collects the outcome.
  const response = await payPurchase(attemptPurchase);
  const receipt = response.headers.get("payment-receipt");
  const body = await response.json().catch(() => response.text());

  if (response.ok) {
    const payout = payoutFromReceipt(receipt);
    if (payout) {
      console.log(settledAfter(1));
      logArrival({ destNetwork: payout.chainId, destHash: payout.hash, stub: payout.stub });
      // The merchant served on a payout that is on chain but not yet final; it normally becomes
      // completed, and if a reorganization drops it instead, the deposit is refunded.
      if (payout.state === "finalizing") detail("payout on chain, not yet final (finalizing)");
    }
  } else {
    logUnavailable(`HTTP ${response.status}`);
    // The purchase id is what makes another attempt safe: it resolves onto any payment
    // already made instead of charging again.
    console.log(`To re-attempt this purchase, re-run with PURCHASE_ID=${purchaseId}`);
  }
  console.log(`Status: ${response.status}`);
  if (receipt) console.log("Payment-Receipt header: present");
  console.log(JSON.stringify(body, null, 2));
  if (!response.ok) process.exit(1);
} catch (err) {
  console.error(`Purchase ${purchaseId} did not complete: ${describeError(err)}`);
  process.exit(1);
}
