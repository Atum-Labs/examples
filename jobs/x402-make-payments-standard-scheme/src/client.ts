/*
 * Copyright (c) 2026 Atum Labs, Inc.
 * SPDX-License-Identifier: MIT
 */

import "dotenv/config";
import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { ethers } from "ethers";
import { x402Client, x402HTTPClient } from "@x402/core/client";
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
import { STUB_ASSET, STUB_NETWORK, startStub, stubOptionsFromEnv, type Stub } from "./stub.js";
import { banner, detail, endpointLabel, formatAmount, line, txLink } from "./display.js";

const USE_STUB_GATEWAY = (process.env.USE_STUB_GATEWAY ?? "true") !== "false";
const DEFAULT_SOURCE_ASSET = "0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d";

const {
  PRIVATE_KEY,
  REQUEST_ID,
  MERCHANT_URL,
  GATEWAY_URL,
  FULFILLMENT_PROXY,
  SOURCE_RPC_URL,
  SOURCE_NETWORK = "eip155:421614",
  SOURCE_ASSET = DEFAULT_SOURCE_ASSET,
  MAX_SOURCE_AMOUNT,
  MERCHANT_NETWORK = "eip155:84532",
  MERCHANT_ASSET = "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
  MERCHANT_RPC_URL = "https://sepolia.base.org",
  MAX_AMOUNT = "100000",
} = process.env;

// The transfer must still be valid when the merchant's facilitator settles it, which happens
// after the merchant's own handler runs. Send only with at least this long left.
const SEND_MARGIN_SECONDS = 30;
const STATUS_INTERVAL_MS = 2000;

/**
 * Exits on a config that can't run. Exit 1 says nothing was deposited, which a resumed run can't
 * promise: the run it resumes may already have taken a deposit.
 */
function configError(message: string): never {
  console.error(`Error: ${message}`);
  if (REQUEST_ID) {
    console.error(`The run under REQUEST_ID=${REQUEST_ID} may already have taken a deposit. Fix the config and re-run with the same REQUEST_ID; don't pay again under a new request id.`);
    process.exit(3);
  }
  process.exit(1);
}

if (!USE_STUB_GATEWAY && !PRIVATE_KEY) configError("PRIVATE_KEY is required in .env for real settlement (USE_STUB_GATEWAY=false).");
if (!USE_STUB_GATEWAY && !MERCHANT_URL) configError("MERCHANT_URL is required for real settlement: the x402 resource to buy.");
// A payment naming a proxy that can't sign transfer authorizations still takes the deposit, with
// no automatic refund, so a real run never falls back to the gateway's default proxy.
if (!USE_STUB_GATEWAY && !ethers.isAddress(FULFILLMENT_PROXY ?? "")) {
  configError("FULFILLMENT_PROXY is required for real settlement: the address of a fulfillment proxy that signs transfer authorizations.");
}
// The derived cap (the merchant's amount plus 1%) is only right for a source token with the
// merchant token's price and decimals, which the default USDC source has.
if (SOURCE_ASSET.toLowerCase() !== DEFAULT_SOURCE_ASSET.toLowerCase() && !MAX_SOURCE_AMOUNT) {
  configError("MAX_SOURCE_AMOUNT is required when SOURCE_ASSET is set: the most to deposit, in the source token's smallest units.");
}
if (MAX_SOURCE_AMOUNT && !/^[0-9]+$/.test(MAX_SOURCE_AMOUNT)) {
  configError(`MAX_SOURCE_AMOUNT ${MAX_SOURCE_AMOUNT} is not an integer of the source token's smallest units.`);
}

const privateKey = PRIVATE_KEY || ethers.Wallet.createRandom().privateKey;
// ethers' error can quote the key, so it is not printed.
const wallet = (() => {
  try {
    return new ethers.Wallet(privateKey);
  } catch {
    return configError("PRIVATE_KEY is not a valid private key.");
  }
})();

// Names this payment. Re-running under the same id resolves onto the same payment instead of
// taking a second deposit, which is how an interrupted run is resumed:
//
//   REQUEST_ID=<the id printed below> npm run pay
//
// Don't put REQUEST_ID in .env: every later run would resolve onto the same payment.
const requestId = REQUEST_ID || `pmt_${randomBytes(10).toString("hex")}`;

// Whether a deposit may exist under this request id. Exit 1 promises that none does, and a script
// that trusts it pays again under a new id, so it is true from the submit on (and from the start
// when resuming), and false again only when the gateway refuses a new payment and says its
// request id is still unused.
let depositPossible = Boolean(REQUEST_ID);

/**
 * Plain http lets anyone on the path rewrite the 402's payTo and take the settlement operator's transfer.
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
 * allowance first and sends an approval only when it falls short. Skipped in a stub run, which
 * never touches a chain whatever .env holds, and when SOURCE_RPC_URL is unset: a real wallet may
 * already be approved.
 */
async function maybeApproveSource(maxSourceAmount: string): Promise<void> {
  if (USE_STUB_GATEWAY || !SOURCE_RPC_URL) return;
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
  depositPossible = true;
  try {
    const submitted = await client.payments.submitPayment({ requestBody: request as never });
    if (submitted.idempotent_replay) detail(`handed back existing payment ${submitted.payment_id}: no second deposit`);
    return submitted.payment_id;
  } catch (error) {
    // A timeout does not mean nothing was created. The request id is the handle that survives
    // the gap; never recover by starting a new one.
    if (isGatewayTimeoutError(error)) throw new Error("submit timed out; the payment may still have been accepted");
    const gw = getErrorResponse(error);
    if (!gw) throw error;
    // Only a refusal that names no payment and says the request id is unused (absent means
    // undetermined) proves nothing was written; any other answer may follow a created payment.
    const status = (error as { status?: number }).status ?? 0;
    const unused = [400, 401, 403, 422].includes(status) && !gw.payment_id && gw.request_id_reusable === true;
    if (!REQUEST_ID && unused) depositPossible = false;
    throw new Error(`the gateway refused the payment: ${gw.code}: ${gw.message}`);
  }
}

interface PaymentStatus {
  status: string;
  transactions?: { deposit?: { transaction_hash: string; chain_id: string } };
  fulfillment_authorization?: FulfillmentAuthorization;
  error?: { code?: string; message?: string };
}

/**
 * Waits for the settlement operator's transfer authorization. It comes once the settlement operator has
 * taken the deposit and recorded the authorization on chain. Stops early on a status after
 * which none will come.
 */
async function waitForAuthorization(client: PaymentGatewayClient, paymentId: string, until: number): Promise<PaymentStatus> {
  let depositShown = false;
  let checkFailed = false;
  let last: PaymentStatus | undefined;
  while (Date.now() < until) {
    try {
      last = (await client.payments.getPaymentStatus({ paymentId })) as unknown as PaymentStatus;
    } catch (err) {
      // A failed check says nothing about the payment: keep asking until the deadline.
      if (!checkFailed) line("⚠️", `A status check failed (${(err as Error).message}); still waiting`);
      checkFailed = true;
      await sleep(STATUS_INTERVAL_MS);
      continue;
    }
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
  // On a resumed run the merchant may already have used this transfer. Then it was paid, and the
  // verify below would refuse the transfer as a used nonce, so ask the chain first.
  if (await chain.authorizationUsed(entry.asset, message.from, message.nonce)) {
    line("✅", "The transfer authorization was already used: the merchant was paid.");
    detail("Its resource came with the response to the run that sent it; this run can't fetch it again.");
    return 3;
  }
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
  let body: string | undefined;
  try {
    response = await fetch(url, { headers, redirect: "manual" });
    body = await response.text();
  } catch (err) {
    line("⚠️", `${response ? "The merchant's response was cut off" : "The merchant did not answer"}: ${(err as Error).message}`);
  }
  const settle = response && settleResponse(response);
  if (response && settle?.success) {
    line("✅", `Merchant paid in ${endpointLabel(entry.network, entry.asset)}`);
    if (!USE_STUB_GATEWAY && settle.transaction) detail(txLink(entry.network, settle.transaction));
    return deliverResource(response.status, body);
  }
  // No clear answer. The merchant may still have submitted the transfer, so the chain says
  // whether it was used. Never resend blind.
  let used: boolean;
  try {
    used = await chain.authorizationUsed(entry.asset, message.from, message.nonce);
  } catch (err) {
    line("⚠️", `The merchant answered ${response?.status ?? "nothing"}, and reading whether the transfer was used failed (${(err as Error).message}).`);
    detail(`The merchant may have been paid. Re-run with REQUEST_ID=${requestId} to check; don't pay again under a new request id.`);
    return 3;
  }
  if (used && response?.ok) {
    line("✅", `The transfer was used, so the merchant was paid in ${endpointLabel(entry.network, entry.asset)}; its payment response didn't decode.`);
    return deliverResource(response.status, body);
  }
  if (used) {
    line("✅", `The transfer was used, so the merchant was paid, but it answered ${response?.status ?? "nothing"}.`);
    return 3;
  }
  line("⚠️", `The merchant refused or did not answer (${response?.status ?? "no response"}), and the transfer is unused.`);
  return holdMessage(message.validBefore);
}

/** The merchant's settlement answer, or undefined when it sent none or one that doesn't decode. */
function settleResponse(response: Response) {
  try {
    return new x402HTTPClient(new x402Client()).getPaymentSettleResponse((name) => response.headers.get(name));
  } catch {
    return undefined;
  }
}

/**
 * Prints the resource as the merchant sent it (pretty-printed when it is JSON) and returns the exit
 * code. Exit 0 promises the resource, so a body that never arrived (undefined) gets 3: the merchant
 * was paid, and paying again would pay twice.
 */
function deliverResource(status: number, body: string | undefined): number {
  console.log(`Status: ${status}`);
  if (body === undefined) {
    line("⚠️", "The response was cut off before the resource arrived.");
    detail(`The merchant was paid, so don't pay again under a new request id. REQUEST_ID=${requestId} names this payment.`);
    return 3;
  }
  try {
    console.log(JSON.stringify(JSON.parse(body), null, 2));
  } catch {
    console.log(body);
  }
  return 0;
}

/** What to do about a payment that ended, or is still waiting, without a transfer authorization. */
function noAuthorizationAdvice(status: string): string {
  switch (status) {
    case "refund_available":
      return "No settlement operator delivered in time. The deposit can be refunded: the payment's status carries the refund signature. Don't pay again until the refund has landed.";
    case "failed":
    case "refunded":
      return `The payment is final. Re-running with REQUEST_ID=${requestId} lands on this same payment, so buying again needs a new request id.`;
    default:
      return `Check it later under REQUEST_ID=${requestId}; don't pay again while it is pending.`;
  }
}

function holdMessage(validBefore: string): number {
  detail(
    `The transfer authorization expires at ${new Date(Number(validBefore) * 1000).toISOString()}. After that the payment ` +
      `ends refund_available and the deposit can be refunded to ${wallet.address}. Don't pay again before then.`,
  );
  return 3;
}

async function main(): Promise<number> {
  banner("x402 payer · standard scheme", USE_STUB_GATEWAY ? "stub  ·  no funds" : "real settlement");
  if (!PRIVATE_KEY) line("🔑", `No PRIVATE_KEY set — signing this stub run with a throwaway key (${wallet.address}).`);

  let stub: Stub | undefined;
  try {
    stub = USE_STUB_GATEWAY ? await startStub(stubOptionsFromEnv(process.env)) : undefined;
    const url = stub?.merchantUrl ?? (MERCHANT_URL as string);
    const network = stub ? STUB_NETWORK : MERCHANT_NETWORK;
    const asset = stub ? STUB_ASSET : MERCHANT_ASSET;
    const chain = stub?.chain ?? merchantChain(MERCHANT_RPC_URL, network);
    // The stub answers a submit at once, so a short budget there lets a test reach a timed-out submit.
    const client = new PaymentGatewayClient({ BASE: stub?.url ?? (GATEWAY_URL || defaultGateway), ...(stub && { syncWaitTimeoutMs: 2_000 }) });

    const urlProblem = merchantUrlProblem(url);
    if (urlProblem) throw new Error(urlProblem);

    // 1. Ask the merchant what it wants. It answers like any x402 merchant.
    line("📡", `Requesting resource: ${url}`);
    const first = await fetch(url, { redirect: "manual" });
    if (first.status !== 402) throw new Error(`expected 402 Payment Required, got ${first.status}`);
    const paymentRequired = await decode402(first);

    // 2. Pick an offer the settlement operator's transfer can pay, before anything is signed.
    const selected = selectEntry(paymentRequired, {
      network,
      asset,
      token: await chain.tokenDomain(asset),
      minTimeoutSeconds: MIN_DEADLINE_SECONDS,
      maxAmount: BigInt(MAX_AMOUNT),
    });
    if ("refused" in selected) {
      line("✋", selected.refused);
      if (depositPossible) {
        detail(
          `Nothing was signed in this run, but the run under REQUEST_ID=${requestId} may already have taken a deposit. ` +
            "Fix the cause and re-run with the same REQUEST_ID; don't pay again under a new request id.",
        );
        return 3;
      }
      detail("Nothing was signed or deposited.");
      return 1;
    }
    const { entry } = selected;
    line("🧾", `The merchant asks for ${formatAmount(entry.amount)} ${endpointLabel(entry.network, entry.asset)}`);

    // 3. Prepare a payment that requests a transfer authorization, check it, sign, submit.
    const sourceAsset = `${SOURCE_NETWORK}/erc20:${SOURCE_ASSET}`;
    // A real run always has one (checked at start); a stub run without one uses the stub's default.
    const fulfillmentProxy = FULFILLMENT_PROXY || undefined;
    const params = paymentParams(entry, { depositor: wallet.address, requestId, sourceAsset, fulfillmentProxy, maxSourceAmount: MAX_SOURCE_AMOUNT || undefined });
    await maybeApproveSource(params.maxSourceAmount);
    line("🎯", `Request ${requestId}: pay from ${endpointLabel(SOURCE_NETWORK, SOURCE_ASSET)}, at most ${formatAmount(params.maxSourceAmount)}`);
    const prepared = await client.preparePaymentRequest(params);
    const problems = preparedProblems(prepared as unknown as PreparedRequest, entry, { fulfillmentProxy });
    if (problems.length) throw new Error(`refusing to sign: ${problems.join("; ")}`);
    detail(`Fulfillment proxy: ${(prepared as unknown as PreparedRequest).fulfillment_proxy}`);
    const signer = createSenderSigner(assetChainId(sourceAsset), { provider: "raw", privateKey, pinnedAddress: wallet.address });
    await signPaymentRequest(prepared, signer);
    const paymentId = await submit(client, prepared);
    line("✍️", `Payment ${paymentId} submitted, requesting a transfer authorization`);

    // 4. Wait for the settlement operator's transfer authorization.
    // On a REQUEST_ID resume this is the deadline of this run's fresh prepare, later than the
    // payment's own, so the validBefore bound in payMerchant is looser than it looks. The
    // settlement operator signs validBefore at the payment's own deadline, so an honest one stays inside it.
    const deadline = Date.parse((prepared as unknown as PreparedRequest).fulfillment_deadline as string);
    const status = await waitForAuthorization(client, paymentId, deadline);
    if (status.status === "failed" && status.fulfillment_authorization) {
      line("⚠️", `The payment failed${status.error?.message ? ` (${status.error.message})` : ""}, but a transfer authorization was issued that the merchant may still use; it was not sent.`);
      detail(`Don't pay again: the wallet admin checks it. Its status is under REQUEST_ID=${requestId}.`);
      return 3;
    }
    if (!status.fulfillment_authorization) {
      line("⚠️", `No transfer authorization: the payment is ${status.status}${status.error?.message ? ` (${status.error.message})` : ""}.`);
      detail(noAuthorizationAdvice(status.status));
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
    if (depositPossible) {
      console.error(`A deposit may have been taken. Re-run with REQUEST_ID=${requestId} to check it; don't pay again under a new request id.`);
      process.exit(3);
    }
    process.exit(1);
  },
);
