/*
 * Copyright (c) 2026 Atum Labs, Inc.
 * SPDX-License-Identifier: MIT
 */

import "dotenv/config";
import { randomBytes } from "node:crypto";
import { ethers } from "ethers";
import { x402Client } from "@x402/fetch";
import {
  AtumEscrowClientScheme,
  ensureSourceApproval,
  atumGatewayTrust,
} from "@atumlabs/x402-atum-escrow/client";
import { wrapFetchWithAtumPayment } from "@atumlabs/x402-atum-escrow/fetch";
import { describeError, payPurchase } from "./purchase.js";
import { banner, line } from "./display.js";

const { PRIVATE_KEY, MERCHANT_URL = "http://localhost:4020/paid", RPC_URL, PURCHASE_ID, GATEWAY_URL } =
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

// Names the purchase this run is paying for. The client derives the payment's identity
// from it, so Atum resolves a re-attempt onto the original payment instead of taking a
// second one.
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

const wallet = new ethers.Wallet(privateKey);

// Banner stays neutral. RPC_URL only means "there is a chain to approve on"; the
// merchant may still be a stub. The receipt line is what carries stub vs real.
banner("x402 payer");

if (!PRIVATE_KEY) {
  line("🔑", `No PRIVATE_KEY set — signing this stub run with a throwaway key (${wallet.address}).`);
}

// Before signing, the client checks the escrow and roles the merchant's 402 names against
// an Atum gateway this payer trusts, and refuses a payment through any other. Which gateway
// is the payer's choice and never comes from the 402: Atum's production gateways by default,
// or GATEWAY_URL — a local devnet, or the stub merchant, which answers for its own
// placeholder corridor.
// An empty GATEWAY_URL (a blank line in .env) means unset, both here and in the SDK.
const gatewayUrl = GATEWAY_URL || undefined;
const trust = gatewayUrl ? atumGatewayTrust({ gateways: [gatewayUrl] }) : undefined;
// Printed as its origin: a gateway URL can carry a credential in its path or query.
const trustedLabel = !gatewayUrl
  ? "Atum's production gateways"
  : URL.canParse(gatewayUrl)
    ? new URL(gatewayUrl).origin
    : "(GATEWAY_URL is not a valid URL)";
console.log(`Trusting the corridors vouched for by ${trustedLabel}.`);

// One scheme instance serves every EVM source chain, and the approval step below vets each
// 402 with this same instance. Keep it the only atum-escrow registration: a second one
// with different settings could sign a payment this instance's check did not judge.
const scheme = new AtumEscrowClientScheme({ signer: wallet, ...(trust ? { trust } : {}) });
const client = new x402Client();
client.register("eip155:*", scheme);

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
  // anyway — the scheme is registered for `eip155:*` only.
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

// Optional: when RPC_URL is set, approve the source token (Permit2) before the payment that
// is sent is signed, so the escrow deposit does not revert at settlement. The token, the
// chain, and the amount the allowance must cover come from the 402, and this handler is
// awaited before that payment is built. `ensureSourceApproval` reads the current allowance
// and only sends a transaction if it falls short, so it is a no-op once approved. Leave
// RPC_URL unset against the stub merchant — there is no real chain to approve on.
//
// The handler first has the scheme build the payment and throws that copy away. Building
// it is where the scheme checks the 402 against the trust source and the spend cap, so a
// 402 it refuses stops here, before any request to RPC_URL. The payment that is sent is
// built after the approval, so its quote deadline starts once the approval is confirmed
// rather than while waiting for it. Both copies carry the same request id and Permit2
// nonce, so the discarded one could never be used alongside the real one. The discarded
// copy is still a real signature: with a remote signer, expect two signing calls per
// attempt, both over the same nonce.
//
// Worth getting right up front: a deposit that reverts on-chain is a *terminal* settlement
// failure, and a terminal failure spends that purchase identifier for good.
if (RPC_URL) {
  const provider = new ethers.JsonRpcProvider(RPC_URL);
  const signer = new ethers.Wallet(privateKey, provider);
  const owner = await wallet.getAddress();

  client.onBeforePaymentCreation(async ({ paymentRequired, selectedRequirements }) => {
    await scheme.createPaymentPayload(paymentRequired.x402Version, selectedRequirements, {
      extensions: paymentRequired.extensions,
    });

    // The 402 names the chain the payment settles on; RPC_URL names the chain this
    // signer is bound to. Nothing links the two, so a mismatch is silent — and it is
    // not harmless: the approval lands on the wrong chain, the escrow deposit reverts
    // at settlement, and a terminal failure spends this purchase identifier for good.
    // Check here, while it is still a config error rather than a lost payment.
    await assertSignerOnNetwork(provider, selectedRequirements.network);

    const result = await ensureSourceApproval({
      network: selectedRequirements.network,
      token: selectedRequirements.asset,
      owner,
      signer,
      requiredAllowance: BigInt(selectedRequirements.amount),
    });
    console.log(
      result.alreadySufficient
        ? "✅  Source token already approved."
        : `✍️  Approved source token (tx ${result.txHash}).`,
    );
  });
}

// The client is built once and reused; the purchase is named per call, so one client can
// pay for any number of distinct purchases without their identities colliding.
const pay = wrapFetchWithAtumPayment(fetch, client);

line("🎯", `Purchase ${purchaseId}`);
line("📡", `Requesting resource: ${MERCHANT_URL}`);

try {
  // Re-attempts while settlement is still in flight. Cross-chain settlement can outrun
  // the gateway's ~30s synchronous window; the re-attempt is what collects the outcome.
  const response = await payPurchase(() => pay(MERCHANT_URL, {}, { paymentIdentifier: purchaseId }));
  const body = await response.json().catch(() => response.text());

  console.log(`Status: ${response.status}`);
  console.log(JSON.stringify(body, null, 2));
  if (!response.ok) process.exit(1);
} catch (err) {
  console.error(`Purchase ${purchaseId} did not complete: ${describeError(err)}`);
  process.exit(1);
}
