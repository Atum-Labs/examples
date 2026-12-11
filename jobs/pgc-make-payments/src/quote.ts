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
} from "@atumlabs/payment-gateway-client";
import { verifyFulfillmentQuote } from "@atumlabs/payment-gateway-client/signing";
import { assetName, detail, formatAmount, line } from "./display.js";
import { cheapestFirst, chooseQuote, openedBody, sourceAmountOf } from "./quotes.js";
import { announceRequest, openGateway, paymentCallError, reportOutcome, run, settings, signedByWallet } from "./setup.js";

// Ask settlers for quotes, see every one, award the cheapest that checks out, then collect the
// payment exactly as `npm run pay` does. No payment is authorized until a quote is chosen.

const {
  useStubGateway,
  requestId,
  resumeWith,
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
// from the request id `npm run pay` would send. A re-run under REQUEST_ID re-sends this same award.
const awardRequestId = `award-${requestId}`;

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

/**
 * Why a quote cannot be awarded (`problem`), or what was checked when it can (`checked`), and
 * whether an earlier run under this REQUEST_ID awarded it (`awarded`).
 */
async function check(
  quote: AwardedQuote,
  now: number,
  resumed: boolean,
): Promise<{ problem?: string; checked?: string; awarded: boolean }> {
  // Only a re-run finds an award: a new quote request has none. Re-sending that award hands back its
  // payment, so it is checked like any other quote, except for the award deadline it already met.
  const awarded = resumed && Boolean(quote.awarded_payment_id);
  const amount = sourceAmountOf(quote);
  if (amount === undefined) return { awarded, problem: "no source amount" };
  // The gateway lists no quote above the cap, and the SDK signs none: checked here too, so such a
  // quote is skipped rather than failing the award.
  if (amount > BigInt(maxSourceAmount)) return { awarded, problem: "above MAX_SOURCE_AMOUNT" };
  if (!awarded && !(Date.parse(String(quote.fulfillment_quote.award_deadline)) > now)) {
    return { awarded, problem: "award deadline passed" };
  }
  // The stub gateway's quotes come from no settler, so they carry no signature to check.
  if (useStubGateway) return { awarded, checked: "stub quote, signature not checked" };
  // The settler's signature over the quote, and the quote id as its hash. Which settlers to accept
  // is the payer's call: compare `signerDID` with an allowlist here, before anything is awarded.
  const verified = await verifyFulfillmentQuote(quote);
  return verified.valid
    ? { awarded, checked: `✓ signed by ${verified.signerDID}` }
    : { awarded, problem: verified.reason };
}

async function main(): Promise<void> {
  const gateway = await openGateway("Payment Gateway client · quote");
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
      await Promise.all(bids.quotes.map(async (quote) => ({ quote, ...(await check(quote, now, resumed)) }))),
    );
    const count = `${bids.quotes.length} ${bids.quotes.length === 1 ? "quote" : "quotes"}`;
    line("💬", `${count} (${quoteRequestId}${bids.open ? ", bidding not closed yet" : ""})`);
    for (const { quote, problem, checked, awarded } of listed) {
      const award = awarded ? `awarded, payment ${quote.awarded_payment_id}  ·  ` : "";
      detail(`${describe(quote)}  ·  ${award}${problem ? `✗ ${problem}` : checked}`);
    }

    const chosen = chooseQuote(listed)?.quote;
    if (!chosen) {
      const awarded = listed.find((l) => l.awarded);
      throw new Error(
        awarded
          ? `${quoteRequestId} is awarded (payment ${awarded.quote.awarded_payment_id}) to a quote that fails the ` +
              `check above, so this run signed no deposit.`
          : resumed
            ? `no quote of ${quoteRequestId} is awarded or can be awarded, so this run signed no deposit. ` +
                `If an earlier run's award timed out, re-run under ${resumeWith} to collect it; ` +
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
      throw paymentCallError(error, "award", awardRequestId);
    }

    await reportOutcome(gateway, awarded.response);
  } finally {
    await gateway.close();
  }
}

run(main);
