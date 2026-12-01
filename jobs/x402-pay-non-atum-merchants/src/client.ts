/*
 * Copyright (c) 2026 Atum Labs, Inc.
 * SPDX-License-Identifier: MIT
 */

import "dotenv/config";
import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { ethers } from "ethers";
import {
  PaymentGatewayClient,
  createSenderSigner,
  signPaymentRequest,
  ensureSourceApproval,
  getErrorResponse,
  isGatewayTimeoutError,
  assetChainId,
  defaultGateway,
} from "@atumlabs/payment-gateway-client";
import { decode402, selectEntry, type AcceptEntry } from "./entry.js";
import {
  MIN_DEADLINE_SECONDS,
  authorizationProblems,
  buildPayment,
  paymentParams,
  preparedProblems,
  signedTransfer,
  type FulfillmentAuthorization,
  type PreparedRequest,
} from "./authorization.js";
import { merchantChain, type MerchantChain } from "./chain.js";
import { STUB_ASSET, STUB_NETWORK, startStub, type Stub } from "./stub.js";
import { banner, detail, endpointLabel, formatAmount, line, txLink } from "./display.js";

const USE_STUB_GATEWAY = (process.env.USE_STUB_GATEWAY ?? "true") !== "false";

const {
  PRIVATE_KEY,
  REQUEST_ID,
  MERCHANT_URL,
  GATEWAY_URL,
  SOURCE_RPC_URL,
  SOURCE_NETWORK = "eip155:421614",
  SOURCE_ASSET = "0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d",
  MERCHANT_NETWORK = "eip155:84532",
  MERCHANT_ASSET = "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
  MERCHANT_RPC_URL = "https://sepolia.base.org",
  MAX_AMOUNT = "100000",
} = process.env;

// The transfer must still be valid when the merchant's facilitator settles it, which happens
// after the merchant's own handler runs. Send only with at least this long left.
const SEND_MARGIN_SECONDS = 30;
const STATUS_INTERVAL_MS = 2000;

if (!USE_STUB_GATEWAY && !PRIVATE_KEY) {
  console.error("Error: PRIVATE_KEY is required in .env for real settlement (USE_STUB_GATEWAY=false).");
  process.exit(1);
}
if (!USE_STUB_GATEWAY && !MERCHANT_URL) {
  console.error("Error: MERCHANT_URL is required for real settlement: the x402 resource to buy.");
  process.exit(1);
}

const privateKey = PRIVATE_KEY || ethers.Wallet.createRandom().privateKey;
const wallet = new ethers.Wallet(privateKey);

// Names this payment. Re-running under the same id resolves onto the same payment instead of
// taking a second deposit, which is how an interrupted run is resumed:
//
//   REQUEST_ID=<the id printed below> npm run pay
//
// Don't put REQUEST_ID in .env: every later run would resolve onto the same payment.
const requestId = REQUEST_ID || `pmt_${randomBytes(10).toString("hex")}`;

/**
 * Plain http lets anyone on the path rewrite the 402's payTo and take the operator's transfer.
 * Loopback stays allowed for a local merchant.
 */
function merchantUrlProblem(url: string): string | undefined {
  if (!URL.canParse(url)) return `${url} is not a URL`;
  const { protocol, hostname } = new URL(url);
  if (protocol === "https:" || (protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(hostname))) {
    return undefined;
  }
  return "only https merchant URLs (or http on localhost) can be paid";
}

/**
 * The escrow takes the deposit through Permit2, so the source token must allow it. Reads the
 * allowance first and sends an approval only when it falls short. Skipped when SOURCE_RPC_URL
 * is unset: a stub has no chain, and a real wallet may already be approved.
 */
async function maybeApproveSource(maxSourceAmount: string): Promise<void> {
  if (!SOURCE_RPC_URL) return;
  const provider = new ethers.JsonRpcProvider(SOURCE_RPC_URL);
  const expected = BigInt(SOURCE_NETWORK.split(":")[1]);
  const actual = (await provider.getNetwork()).chainId;
  if (actual !== expected) {
    throw new Error(`SOURCE_RPC_URL is chain ${actual}, but the deposit is on ${SOURCE_NETWORK}`);
  }
  const result = await ensureSourceApproval({
    network: SOURCE_NETWORK,
    token: SOURCE_ASSET,
    owner: wallet.address,
    signer: wallet.connect(provider),
    requiredAllowance: BigInt(maxSourceAmount),
  });
  line(result.alreadySufficient ? "✅" : "✍️", result.alreadySufficient ? "Source token already approved." : `Approved source token (tx ${result.txHash}).`);
}

/** Submits the signed request and returns its payment id. */
async function submit(client: PaymentGatewayClient, request: unknown): Promise<string> {
  try {
    const submitted = await client.payments.submitPayment({ requestBody: request as never });
    if (submitted.idempotent_replay) detail(`handed back existing payment ${submitted.payment_id}: no second deposit`);
    return submitted.payment_id;
  } catch (error) {
    // A timeout does not mean nothing was created. The request id is the handle that survives
    // the gap; never recover by starting a new one.
    if (isGatewayTimeoutError(error)) {
      throw new Error(`submit timed out; the payment may still have been accepted. Re-run with REQUEST_ID=${requestId}.`);
    }
    const gw = getErrorResponse(error);
    throw new Error(gw ? `the gateway refused the payment: ${gw.code}: ${gw.message}` : (error as Error).message);
  }
}

interface PaymentStatus {
  status: string;
  transactions?: { deposit?: { transaction_hash: string; chain_id: string } };
  fulfillment_authorization?: FulfillmentAuthorization;
  error?: { code?: string; message?: string };
}

/**
 * Waits for the settlement operator's transfer authorization. It comes once the operator has
 * taken the deposit and recorded the authorization on chain. Stops early on a status after
 * which none will come.
 */
async function waitForAuthorization(client: PaymentGatewayClient, paymentId: string, until: number): Promise<PaymentStatus> {
  let depositShown = false;
  let last: PaymentStatus | undefined;
  while (Date.now() < until) {
    last = (await client.payments.getPaymentStatus({ paymentId })) as unknown as PaymentStatus;
    const deposit = last.transactions?.deposit;
    if (deposit && !depositShown) {
      depositShown = true;
      line("🏦", `Deposit taken on ${endpointLabel(deposit.chain_id, SOURCE_ASSET)}`);
      if (!USE_STUB_GATEWAY) detail(txLink(deposit.chain_id, deposit.transaction_hash));
    }
    if (last.fulfillment_authorization) return last;
    if (["failed", "refunding", "refund_available", "refunded"].includes(last.status)) return last;
    await sleep(STATUS_INTERVAL_MS);
  }
  return last ?? { status: "unknown" };
}

/** Sends the transfer to the merchant as its x402 payment, after the last checks. Returns the exit code. */
async function payMerchant(
  chain: MerchantChain,
  url: string,
  entry: AcceptEntry,
  paymentRequired: Awaited<ReturnType<typeof decode402>>,
  fa: FulfillmentAuthorization,
  deadlineSeconds: number,
): Promise<number> {
  const { message } = signedTransfer(fa);
  const problems = authorizationProblems(fa, {
    entry,
    nowSeconds: await chain.now(),
    marginSeconds: SEND_MARGIN_SECONDS,
    deadlineSeconds,
  });
  if (problems.length) {
    line("✋", `Not sending the transfer authorization: ${problems.join("; ")}`);
    return holdMessage(message.validBefore);
  }
  const { headers, payload } = await buildPayment(paymentRequired, entry, fa);
  // The merchant's facilitator runs this same verify. Running it first means a transfer it
  // would refuse is held rather than sent.
  const verified = await chain.verify(payload, entry);
  if (!verified.isValid) {
    line("✋", `Not sending: the merchant's verify would refuse it (${verified.invalidReason})`);
    return holdMessage(message.validBefore);
  }

  line("📨", "Sending the transfer authorization to the merchant as the x402 payment");
  let response: Response | undefined;
  try {
    response = await fetch(url, { headers, redirect: "manual" });
  } catch (err) {
    line("⚠️", `The merchant did not answer: ${(err as Error).message}`);
  }
  const settleHeader = response?.headers.get("payment-response");
  const settle = settleHeader ? JSON.parse(Buffer.from(settleHeader, "base64").toString("utf8")) : undefined;
  if (response && settle?.success) {
    line("✅", `Merchant paid in ${endpointLabel(entry.network, entry.asset)}`);
    if (!USE_STUB_GATEWAY && settle.transaction) detail(txLink(entry.network, settle.transaction));
    console.log(`Status: ${response.status}`);
    console.log(JSON.stringify(await response.json().catch(() => response.text()), null, 2));
    return 0;
  }
  // No clear answer. The merchant may still have submitted the transfer, so the chain says
  // whether it was used. Never resend blind.
  const used = await chain.authorizationUsed(entry.asset, message.from, message.nonce).catch(() => undefined);
  if (used === true) {
    line("✅", `The transfer was used, so the merchant was paid, but it answered ${response?.status ?? "nothing"}.`);
    return 3;
  }
  line("⚠️", `The merchant refused or did not answer (${response?.status ?? "no response"}), and the transfer is unused.`);
  return holdMessage(message.validBefore);
}

function holdMessage(validBefore: string): number {
  detail(
    `The transfer authorization expires at ${new Date(Number(validBefore) * 1000).toISOString()}. After that the payment ` +
      `ends refund_available and the deposit can be refunded to ${wallet.address}. Don't pay again before then.`,
  );
  return 3;
}

async function main(): Promise<number> {
  banner("x402 payer · non-Atum merchants", USE_STUB_GATEWAY ? "stub  ·  no funds" : "real settlement");
  if (!PRIVATE_KEY) line("🔑", `No PRIVATE_KEY set — signing this stub run with a throwaway key (${wallet.address}).`);

  let stub: Stub | undefined;
  try {
    stub = USE_STUB_GATEWAY
      ? await startStub({
          pendingChecks: Number(process.env.STUB_PENDING_CHECKS ?? 1),
          neverAuthorize: process.env.STUB_NEVER_AUTHORIZE === "true",
        })
      : undefined;
    const url = stub?.merchantUrl ?? (MERCHANT_URL as string);
    const network = stub ? STUB_NETWORK : MERCHANT_NETWORK;
    const asset = stub ? STUB_ASSET : MERCHANT_ASSET;
    const chain = stub?.chain ?? merchantChain(MERCHANT_RPC_URL, network);
    const client = new PaymentGatewayClient({ BASE: stub?.url ?? (GATEWAY_URL || defaultGateway) });

    const urlProblem = merchantUrlProblem(url);
    if (urlProblem) throw new Error(urlProblem);

    // 1. Ask the merchant what it wants. It answers like any x402 merchant.
    line("📡", `Requesting resource: ${url}`);
    const first = await fetch(url, { redirect: "manual" });
    if (first.status !== 402) throw new Error(`expected 402 Payment Required, got ${first.status}`);
    const paymentRequired = await decode402(first);

    // 2. Pick an offer the operator's transfer can pay, before anything is signed.
    const selected = selectEntry(paymentRequired, {
      network,
      asset,
      token: await chain.tokenDomain(asset),
      minTimeoutSeconds: MIN_DEADLINE_SECONDS,
      maxAmount: BigInt(MAX_AMOUNT),
    });
    if ("refused" in selected) {
      line("✋", selected.refused);
      detail("Nothing was signed or deposited.");
      return 1;
    }
    const { entry } = selected;
    line("🧾", `The merchant asks for ${formatAmount(entry.amount)} ${endpointLabel(entry.network, entry.asset)}`);

    // 3. Prepare a payment that requests a transfer authorization, check it, sign, submit.
    const sourceAsset = `${SOURCE_NETWORK}/erc20:${SOURCE_ASSET}`;
    const params = paymentParams(entry, { depositor: wallet.address, requestId, sourceAsset });
    await maybeApproveSource(params.maxSourceAmount);
    line("🎯", `Request ${requestId}: pay from ${endpointLabel(SOURCE_NETWORK, SOURCE_ASSET)}, at most ${formatAmount(params.maxSourceAmount)}`);
    const prepared = await client.preparePaymentRequest(params);
    const problems = preparedProblems(prepared as unknown as PreparedRequest, entry);
    if (problems.length) throw new Error(`refusing to sign: ${problems.join("; ")}`);
    const signer = createSenderSigner(assetChainId(sourceAsset), { provider: "raw", privateKey, pinnedAddress: wallet.address });
    await signPaymentRequest(prepared, signer);
    const paymentId = await submit(client, prepared);
    line("✍️", `Payment ${paymentId} submitted, requesting a transfer authorization`);

    // 4. Wait for the operator's transfer authorization.
    const deadline = Date.parse((prepared as unknown as PreparedRequest).fulfillment_deadline as string);
    const status = await waitForAuthorization(client, paymentId, deadline);
    if (!status.fulfillment_authorization) {
      line("⚠️", `No transfer authorization: the payment is ${status.status}${status.error?.message ? ` (${status.error.message})` : ""}.`);
      detail(
        status.status === "refund_available"
          ? "No operator delivered. The deposit can be refunded: the payment's status carries the refund signature."
          : `Check it later under REQUEST_ID=${requestId}; don't pay again while it is pending.`,
      );
      return 3;
    }
    line("🔏", "The settlement operator signed a transfer authorization to the merchant");

    // 5. Hand the transfer to the merchant as the x402 payment.
    return await payMerchant(chain, url, entry, paymentRequired, status.fulfillment_authorization, deadline / 1000);
  } finally {
    await stub?.close();
  }
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(`Request ${requestId} did not complete: ${(err as Error).message}`);
    process.exit(1);
  },
);
