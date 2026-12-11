/*
 * Copyright (c) 2026 Atum Labs, Inc.
 * SPDX-License-Identifier: MIT
 */

import {
  assetChainId,
  createSenderSigner,
  type AwardedQuote,
  type CreateQuoteRequestResponse,
  type PaymentGatewayClient,
} from "@atumlabs/payment-gateway-client";
import { verifyFulfillmentQuote } from "@atumlabs/payment-gateway-client/signing";
import { assetName, detail, formatAmount, line } from "./display.js";
import { cheapestFirst, chooseQuote, openedBody, sourceAmountOf } from "./quotes.js";
import { announceRequest, openGateway, paymentCallError, reportOutcome, run, settings, signedByWallet } from "./setup.js";

// Ask settlers for quotes, see every one, award the cheapest that checks out, then collect the
// payment exactly as `npm run pay` does. Nothing is signed until a quote is chosen.

const {
  useStubGateway,
  requestId,
  privateKey,
  depositor,
  destinationAccount,
  sourceAsset,
  sourceToken,
  destinationAsset,
  fulfillmentAmount,
  maxSourceAmount,
} = settings;

// The award's idempotency key. Awards share one namespace with POST /v1/payments, so it differs
// from the quote request's id. A re-run under REQUEST_ID re-sends this same award.
const awardRequestId = `award-${requestId}`;

/** The quotes once bidding is over. A re-run reads them again, to see which one is awarded. */
async function quotesOf(client: PaymentGatewayClient, opened: CreateQuoteRequestResponse): Promise<AwardedQuote[]> {
  if (opened.status !== "collecting" && !opened.idempotent_replay) {
    return "quotes" in opened ? (opened.quotes ?? []) : [];
  }
  if (opened.status === "collecting" && opened.quote_deadline) {
    // Settlers bid until the quote deadline; read the quotes then.
    const wait = Math.max(0, Date.parse(opened.quote_deadline) - Date.now());
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
  const batch = await client.quoteRequests.getQuoteRequestStatus({ quoteRequestId: opened.quote_request_id });
  return batch.quotes ?? [];
}

function describe(quote: AwardedQuote): string {
  const amount = sourceAmountOf(quote);
  const price = amount === undefined ? "(no amount)" : `${formatAmount(amount.toString())} ${assetName(sourceToken)}`;
  return `${price} from settler ${String(quote.fulfillment_quote.settler_address)}`;
}

/** Why a quote cannot be awarded (`problem`), or what was checked when it can (`checked`). */
async function check(quote: AwardedQuote, now: number): Promise<{ problem?: string; checked?: string }> {
  // Only the payer's key can award its quote request, so this is the quote a run already chose;
  // re-sending its award hands back that payment.
  if (quote.awarded_payment_id) return { checked: `awarded, payment ${quote.awarded_payment_id}` };
  const amount = sourceAmountOf(quote);
  if (amount === undefined) return { problem: "no source amount" };
  // The gateway lists no quote above the cap, and the SDK signs none: checked here too, so such a
  // quote is skipped rather than failing the award.
  if (amount > BigInt(maxSourceAmount)) return { problem: "above MAX_SOURCE_AMOUNT" };
  if (!(Date.parse(String(quote.fulfillment_quote.award_deadline)) > now)) return { problem: "award deadline passed" };
  // The stub gateway's quotes come from no settler, so they carry no signature to check.
  if (useStubGateway) return { checked: "stub quote, signature not checked" };
  // The settler's signature over the quote, and the quote id as its hash. Which settlers to accept
  // is the payer's call: compare `signerDID` with an allowlist before awarding.
  const verified = await verifyFulfillmentQuote(quote);
  return verified.valid ? { checked: `✓ signed by ${verified.signerDID}` } : { problem: verified.reason };
}

async function main(): Promise<void> {
  const gateway = await openGateway("Payment Gateway client · quote");
  const { client } = gateway;

  try {
    announceRequest(gateway, "quotes");

    // The same corridor and cap a payment names, and no signature: nothing is authorized until the award.
    const sent = await client.prepareQuoteRequest({
      depositor,
      fulfillmentAmount,
      maxSourceAmount,
      sourceAsset,
      destinationAccount,
      destinationAsset,
      requestId,
    });

    // In session mode the wallet signs the quote request, as `npm run pay` signs its payment
    // request: the gateway ties the session to the quote request through its signer. The award
    // commits the request's terms, which the proof does not change, so it signs `sent`.
    const requestBody = gateway.session ? await signedByWallet(sent) : sent;
    if (gateway.session) line("🔏", `Quote request signed by ${depositor}, the session's wallet`);

    let opened;
    try {
      opened = await client.quoteRequests.createQuoteRequest({ requestBody, wait: true });
    } catch (error) {
      throw paymentCallError(error, "quote request");
    }
    const quoteRequestId = opened.quote_request_id;
    const quoteRequest = openedBody(sent, opened);
    const quotes = await quotesOf(client, opened);
    if (quotes.length === 0) {
      throw new Error(`no settler quoted (${quoteRequestId}). Try again, or raise MAX_SOURCE_AMOUNT.`);
    }

    // Every quote is shown, cheapest first, with why it can or cannot be awarded.
    const now = Date.now();
    const listed = cheapestFirst(
      await Promise.all(quotes.map(async (quote) => ({ quote, ...(await check(quote, now)) }))),
    );
    line("💬", `${quotes.length} ${quotes.length === 1 ? "quote" : "quotes"} (${quoteRequestId})`);
    for (const { quote, problem, checked } of listed) {
      detail(`${describe(quote)}  ·  ${problem ? `✗ ${problem}` : checked}`);
    }

    const chosen = chooseQuote(listed)?.quote;
    if (!chosen) {
      throw new Error(`no quote of ${quoteRequestId} can be awarded, so nothing was signed. A new run asks for new quotes.`);
    }
    line("🏆", `Awarding ${describe(chosen)}`);

    // Signs the deposit for exactly the quote's source amount, and the reserve naming its settler.
    const depositorSigner = createSenderSigner(assetChainId(sourceAsset), {
      provider: "raw",
      privateKey,
      pinnedAddress: depositor,
    });
    let awarded;
    try {
      awarded = await client.awardQuote({
        requestId: awardRequestId,
        quoteRequestId,
        quoteRequest,
        quote: chosen,
        depositorSigner,
      });
    } catch (error) {
      throw paymentCallError(error, "award");
    }

    await reportOutcome(gateway, awarded.response);
  } finally {
    await gateway.close();
  }
}

run(main);
