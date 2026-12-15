/*
 * Copyright (c) 2026 Atum Labs, Inc.
 * SPDX-License-Identifier: MIT
 */

import {
  assetChainId,
  createSenderSigner,
  type AwardedQuote,
  type CreateQuoteRequest,
  type CreateQuoteRequestResponse,
  type PaymentGatewayClient,
  type PaymentResponse,
} from "@atumlabs/payment-gateway-client";
import { verifyFulfillmentQuote } from "@atumlabs/payment-gateway-client/signing";
import { assetName, detail, formatAmount, line } from "./display.js";
import { cheapestFirst, chooseQuote, openedBody, sourceAmountOf } from "./quotes.js";
import {
  announceRequest,
  openGateway,
  paymentCallError,
  reportOutcome,
  resumeCommand,
  run,
  settings,
  signedByWallet,
} from "./setup.js";

// Ask settlers for quotes, see every one, award the cheapest that checks out, then collect the
// payment exactly as pgc-make-payments' `npm run pay` does. No payment is authorized until a
// quote is chosen.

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

// The gateway closes bidding on its own clock, so the list can still be open just after the deadline.
const CLOSING_READS = 10;
const CLOSING_PAUSE_MS = 500;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface Bids {
  quotes: AwardedQuote[];
  /** Bidding had not closed after the last read, so the list may be missing quotes. */
  open?: boolean;
  /** The gateway's reason for an empty list, when it gives one. */
  why?: string;
}

/** What the gateway says about a quote request with no quotes: its error, or the settlers' declines. */
function whyNone(answer: object): string | undefined {
  const { error, decline_summary: declines } = answer as {
    error?: { code?: string };
    decline_summary?: { reason: string; count: number }[];
  };
  if (error?.code) return error.code;
  return declines?.length ? `declined: ${declines.map((d) => `${d.reason} ×${d.count}`).join(", ")}` : undefined;
}

/** The quotes once bidding is over. A re-run reads them again, to see which one is awarded. */
async function bidsOf(
  client: PaymentGatewayClient,
  opened: CreateQuoteRequestResponse,
  sent: CreateQuoteRequest,
): Promise<Bids> {
  if (opened.status !== "collecting" && !opened.idempotent_replay) {
    return { quotes: "quotes" in opened ? (opened.quotes ?? []) : [], why: whyNone(opened) };
  }
  if (opened.status === "collecting") {
    // Settlers bid until the quote deadline: wait for it, never past the one this run asked for.
    const deadline = Math.min(Date.parse(opened.quote_deadline ?? sent.quote_deadline), Date.parse(sent.quote_deadline));
    await sleep(Math.max(0, deadline - Date.now()) || 0);
  }
  const read = () => client.quoteRequests.getQuoteRequestStatus({ quoteRequestId: opened.quote_request_id });
  let batch = await read();
  for (let reads = 1; batch.status === "collecting" && reads < CLOSING_READS; reads++) {
    await sleep(CLOSING_PAUSE_MS);
    batch = await read();
  }
  return { quotes: batch.quotes ?? [], open: batch.status === "collecting", why: whyNone(batch) };
}

function describe(quote: AwardedQuote): string {
  const amount = sourceAmountOf(quote);
  const price = amount === undefined ? "(no amount)" : `${formatAmount(amount.toString())} ${assetName(sourceToken)}`;
  return `${price} from settler ${String(quote.fulfillment_quote.settler_address)}`;
}

/** Why a quote cannot be awarded (`problem`), or what was checked when it can (`checked`). */
async function check(quote: AwardedQuote, now: number): Promise<{ problem?: string; checked?: string }> {
  const amount = sourceAmountOf(quote);
  if (amount === undefined) return { problem: "no source amount" };
  // The gateway lists no quote above the cap, and the SDK signs none: checked here too, so such a
  // quote is skipped rather than failing the award.
  if (amount > BigInt(maxSourceAmount)) return { problem: "above MAX_SOURCE_AMOUNT" };
  if (!(Date.parse(String(quote.fulfillment_quote.award_deadline)) > now)) return { problem: "award deadline passed" };
  // The stub gateway's quotes come from no settler, so they carry no signature to check.
  if (useStubGateway) return { checked: "stub quote, signature not checked" };
  // The settler's signature over the quote, and the quote id as its hash. Which settlers to accept
  // is the payer's call: compare `signerDID` with an allowlist here, before anything is awarded.
  const verified = await verifyFulfillmentQuote(quote);
  return verified.valid ? { checked: `✓ signed by ${verified.signerDID}` } : { problem: verified.reason };
}

async function main(): Promise<void> {
  const gateway = await openGateway("quote");
  const { client } = gateway;

  try {
    announceRequest(gateway, "quotes");

    // The same corridor and cap a payment names. Opening it authorizes no payment.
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
    const resumed = Boolean(opened.idempotent_replay);
    const quoteRequest = openedBody(sent, opened);
    const bids = await bidsOf(client, opened, sent);
    if (bids.quotes.length === 0) {
      throw new Error(
        `no settler quoted (${quoteRequestId}${bids.why ? `: ${bids.why}` : ""}). Try again, or raise MAX_SOURCE_AMOUNT.`,
      );
    }

    // Every quote is shown, cheapest first, with why it can or cannot be awarded.
    const now = Date.now();
    const listed = cheapestFirst(
      await Promise.all(bids.quotes.map(async (quote) => ({ quote, ...(await check(quote, now)) }))),
    );
    const count = `${bids.quotes.length} ${bids.quotes.length === 1 ? "quote" : "quotes"}`;
    line("💬", `${count} (${quoteRequestId}${bids.open ? ", bidding not closed yet" : ""})`);
    for (const { quote, problem, checked } of listed) {
      const status = quote.awarded_payment_id
        ? `awarded, payment ${quote.awarded_payment_id}`
        : problem
          ? `✗ ${problem}`
          : checked;
      detail(`${describe(quote)}  ·  ${status}`);
    }

    // A re-run finds the quote an earlier run awarded. Its payment exists, so the run follows it:
    // awarding another quote would be a second payment, and nothing needs signing again.
    const awarded = bids.quotes.find((quote) => quote.awarded_payment_id);
    if (awarded) {
      line("🏆", `Already awarded: ${describe(awarded)}`);
      // Handed over as pending: the wait reads its status, as it does after a submit.
      const existing = { payment_id: String(awarded.awarded_payment_id), status: "pending", idempotent_replay: true };
      await reportOutcome(gateway, existing as PaymentResponse);
      return;
    }

    const chosen = chooseQuote(listed)?.quote;
    if (!chosen) {
      throw new Error(
        resumed
          ? `no quote of ${quoteRequestId} is awarded or can be awarded, so this run signed no deposit. ` +
              `If an earlier run's award timed out, re-run under ${resumeCommand()} to collect it; ` +
              `a run without REQUEST_ID asks for new quotes.`
          : `no quote of ${quoteRequestId} can be awarded, so no deposit was signed. A new run asks for new quotes.`,
      );
    }
    line("🏆", `Awarding ${describe(chosen)}`);

    // Signs the deposit for exactly the quote's source amount, and the reserve naming its settler.
    const depositorSigner = createSenderSigner(assetChainId(sourceAsset), {
      provider: "raw",
      privateKey,
      pinnedAddress: depositor,
    });
    // The award's idempotency key is the request id itself, the one pgc-make-payments submits under, so
    // one id is one payment whichever script makes it: both sign the same deposit nonce, so at most
    // one deposit can land, and with the same session setting the gateway refuses the other script.
    let result;
    try {
      result = await client.awardQuote({
        requestId,
        quoteRequestId,
        quoteRequest,
        quote: chosen,
        depositorSigner,
      });
    } catch (error) {
      throw paymentCallError(error, "award");
    }

    await reportOutcome(gateway, result.response);
  } finally {
    await gateway.close();
  }
}

run(main);
