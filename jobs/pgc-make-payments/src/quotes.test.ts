/*
 * Copyright (c) 2026 Atum Labs, Inc.
 * SPDX-License-Identifier: MIT
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import type { AwardedQuote, CreateQuoteRequest, CreateQuoteRequestResponse } from "@atumlabs/payment-gateway-client";
import { cheapestFirst, chooseQuote, openedBody } from "./quotes.js";

const SENT = {
  request_id: "pmt_0123",
  quote_deadline: "2026-12-11T12:00:03.000Z",
  fulfillment_deadline: "2026-12-11T12:05:00.000Z",
} as unknown as CreateQuoteRequest;

function reply(fields: Partial<CreateQuoteRequestResponse>): CreateQuoteRequestResponse {
  return { quote_request_id: "qr_1", status: "ready", idempotent_replay: true, ...fields } as CreateQuoteRequestResponse;
}

function quote(id: string, sourceAmount: string, awardedPaymentId?: string): { quote: AwardedQuote; problem?: string } {
  return {
    quote: {
      quote_id: id,
      fulfillment_quote: { source_amount: sourceAmount },
      ...(awardedPaymentId ? { awarded_payment_id: awardedPaymentId } : {}),
    },
  };
}

test("a first run awards under the body it sent", () => {
  assert.equal(openedBody(SENT, reply({ idempotent_replay: false })), SENT);
});

test("a re-run awards under the deadlines its quote request was opened with, not this run's", () => {
  const opened = reply({
    quote_deadline: "2026-12-11T11:58:03.000Z",
    fulfillment_deadline: "2026-12-11T12:03:00.000Z",
  });
  assert.deepEqual(openedBody(SENT, opened), {
    ...SENT,
    quote_deadline: "2026-12-11T11:58:03.000Z",
    fulfillment_deadline: "2026-12-11T12:03:00.000Z",
  });
});

// The fulfillment deadline is when a failed payment's deposit becomes refundable.
test("a re-opened quote request with later or missing deadlines is refused before anything is signed", () => {
  const later = reply({ quote_deadline: SENT.quote_deadline, fulfillment_deadline: "2026-12-11T13:00:00.000Z" });
  assert.throws(() => openedBody(SENT, later), /does not give deadlines this run can sign/);
  const laterQuote = reply({ quote_deadline: "2026-12-11T12:00:04.000Z", fulfillment_deadline: SENT.fulfillment_deadline });
  assert.throws(() => openedBody(SENT, laterQuote), /does not give deadlines this run can sign/);
  assert.throws(() => openedBody(SENT, reply({ quote_deadline: SENT.quote_deadline })), /does not give deadlines/);
  const unreadable = reply({ quote_deadline: "soon", fulfillment_deadline: SENT.fulfillment_deadline });
  assert.throws(() => openedBody(SENT, unreadable), /does not give deadlines/);
});

test("quotes are ordered cheapest first, ties in the gateway's order, a quote with no amount last", () => {
  const listed = [quote("a", "50010"), quote("b", "none"), quote("c", "50005"), quote("d", "50010")];
  assert.deepEqual(
    cheapestFirst(listed).map((l) => l.quote.quote_id),
    ["c", "a", "d", "b"],
  );
});

test("the cheapest quote with no problem is chosen", () => {
  const listed = [{ ...quote("a", "50005"), problem: "award deadline passed" }, quote("b", "50008"), quote("c", "50010")];
  assert.equal(chooseQuote(listed)?.quote.quote_id, "b");
  assert.equal(chooseQuote([{ ...quote("a", "50005"), problem: "above MAX_SOURCE_AMOUNT" }]), undefined);
});

// Awarding the cheaper quote on a re-run would be a second payment for the same request.
test("a quote already awarded is chosen over a cheaper one that could be awarded", () => {
  const listed = [quote("cheaper", "50005"), { ...quote("awarded", "50010", "pay_1"), awarded: true }];
  assert.equal(chooseQuote(listed)?.quote.quote_id, "awarded");
});

test("an awarded quote that fails its check is not re-sent, and no other quote takes its place", () => {
  const failing = { ...quote("awarded", "50010", "pay_1"), awarded: true, problem: "the quote's signature does not verify" };
  assert.equal(chooseQuote([quote("cheaper", "50005"), failing]), undefined);
});
