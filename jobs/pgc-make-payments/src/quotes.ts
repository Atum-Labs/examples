/*
 * Copyright (c) 2026 Atum Labs, Inc.
 * SPDX-License-Identifier: MIT
 */

import type { AwardedQuote, CreateQuoteRequest, CreateQuoteRequestResponse } from "@atumlabs/payment-gateway-client";

// What the quote flow decides on its own: which quote request body an award signs, and which
// quote it awards.

const UNITS = /^[1-9][0-9]*$/;

/**
 * The body the quote request was opened with. A re-run under the same request id gets back the
 * quote request it opened, and the award must sign that one's deadlines, not the ones this run
 * stamped: the gateway checks the deposit against the body it stored.
 *
 * @throws when a re-opened quote request names no deadlines, or later ones than this run would sign
 */
export function openedBody(sent: CreateQuoteRequest, opened: CreateQuoteRequestResponse): CreateQuoteRequest {
  if (!opened.idempotent_replay) return sent;
  const { quote_deadline: quoteDeadline, fulfillment_deadline: fulfillmentDeadline } = opened;
  // The deposit is refundable only after its fulfillment deadline: never sign a later one than this run would.
  if (
    !quoteDeadline ||
    !fulfillmentDeadline ||
    !(Date.parse(quoteDeadline) <= Date.parse(sent.quote_deadline)) ||
    !(Date.parse(fulfillmentDeadline) <= Date.parse(sent.fulfillment_deadline))
  ) {
    throw new Error(`quote request ${opened.quote_request_id} does not give deadlines this run can sign`);
  }
  return { ...sent, quote_deadline: quoteDeadline, fulfillment_deadline: fulfillmentDeadline };
}

/** The quote's source amount, in the source token's smallest units; undefined when it names none. */
export function sourceAmountOf(quote: AwardedQuote): bigint | undefined {
  const amount = String(quote.fulfillment_quote.source_amount);
  return UNITS.test(amount) ? BigInt(amount) : undefined;
}

/** Cheapest first; equal prices keep the gateway's order, and a quote with no amount goes last. */
export function cheapestFirst<T extends { quote: AwardedQuote }>(listed: T[]): T[] {
  return listed.slice().sort((a, b) => {
    const [x, y] = [sourceAmountOf(a.quote), sourceAmountOf(b.quote)];
    if (x === undefined || y === undefined) return x === y ? 0 : x === undefined ? 1 : -1;
    return x < y ? -1 : x > y ? 1 : 0;
  });
}

/**
 * The quote to award: the one already `awarded`, if any, and only when it has no `problem`, since
 * awarding another would be a second payment; otherwise the first with no `problem`. Pass the
 * quotes cheapest first.
 */
export function chooseQuote<T extends { problem?: string; awarded?: boolean }>(listed: T[]): T | undefined {
  const awarded = listed.find((l) => l.awarded);
  if (awarded) return awarded.problem ? undefined : awarded;
  return listed.find((l) => !l.problem);
}
