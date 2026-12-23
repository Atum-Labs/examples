/*
 * Copyright (c) 2026 Atum Labs, Inc.
 * SPDX-License-Identifier: MIT
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { describeError, payPurchase, type SettleReport } from "./purchase.js";

const answer = (status: number, settle?: SettleReport): Response =>
  new Response("{}", {
    status,
    headers: settle ? { "payment-response": Buffer.from(JSON.stringify(settle)).toString("base64") } : {},
  });
const pending: SettleReport = { success: false, errorReason: "settlement_pending", extensions: { atum: { paymentId: "pay_1" } } };

test("a terminal failure stops at once and says the identifier is spent", async () => {
  let attempts = 0;
  await assert.rejects(
    payPurchase(async () => (attempts++, answer(402, { success: false, errorReason: "settlement_failed", extensions: { atum: { paymentId: "pay_1" } } })), { intervalMs: 1 }),
    /payment pay_1 failed .* new identifier/,
  );
  assert.equal(attempts, 1);
});

for (const state of ["failed", "refunded"]) {
  test(`a terminal ${state} payment asks to check the recipient before a new identifier only when refunded`, async () => {
    const err = await payPurchase(
      async () => answer(402, { success: false, errorReason: "settlement_failed", extensions: { atum: { paymentId: "pay_1", state } } }),
      { intervalMs: 1 },
    ).then(() => assert.fail("expected a terminal failure"), (e: Error) => e);
    assert.match(err.message, /new identifier/);
    assert.equal(/confirm the recipient was not paid: a late delivery may have reached them/.test(err.message), state === "refunded");
    assert.equal(/nothing was delivered/.test(err.message), state === "failed");
  });
}

test("a refusal by the facilitator stops at once and says nothing was charged", async () => {
  await assert.rejects(
    payPurchase(async () => answer(402, { success: false, errorReason: "invalid_payload", errorMessage: "bad signature" }), { intervalMs: 1 }),
    /refused and nothing was charged: invalid_payload \(bad signature\)/,
  );
});

test("pending re-attempts until settled, and gives up after maxAttempts naming the payment", async () => {
  let attempts = 0;
  const outcome = await payPurchase(async () => (++attempts < 3 ? answer(402, pending) : answer(200, { success: true })), { intervalMs: 1 });
  assert.equal(outcome.attempts, 3);
  await assert.rejects(payPurchase(async () => answer(402, pending), { maxAttempts: 2, intervalMs: 1 }), /payment pay_1 was still settling after 2 attempts/);
});

test("a response without a settlement report is returned as is (the merchant refused)", async () => {
  const outcome = await payPurchase(async () => answer(403));
  assert.equal(outcome.response.status, 403);
  assert.equal(outcome.settle, undefined);
});

test("once a payment exists, an answer without a settlement report is re-attempted", async () => {
  const answers = [answer(402, pending), answer(403), answer(429), answer(200, { success: true })];
  const outcome = await payPurchase(async () => answers.shift()!, { intervalMs: 1 });
  assert.equal(outcome.attempts, 4);
  assert.equal(outcome.settle?.success, true);
});

test("giving up on a payment that exists names it and the merchant's last answer", async () => {
  let attempts = 0;
  await assert.rejects(
    payPurchase(async () => (attempts++ === 0 ? answer(402, pending) : answer(429)), { maxAttempts: 3, intervalMs: 1 }),
    /payment pay_1 was still settling after 3 attempts \(the merchant's last answer: HTTP 429\)/,
  );
  attempts = 0;
  const dropped = () => Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET", message: "read ECONNRESET" } });
  await assert.rejects(
    payPurchase(async () => (attempts++ === 0 ? answer(402, pending) : Promise.reject(dropped())), { intervalMs: 1 }),
    (err: Error) => /^payment pay_1 is still settling, but re-attempting it failed: fetch failed: read ECONNRESET\. It is not lost: [^:]*outcome\.$/.test(describeError(err)),
  );
  assert.equal(attempts, 4);
});

test("network errors are re-attempted, up to three in a row", async () => {
  const dropped = () => Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET", message: "read ECONNRESET" } });
  let attempts = 0;
  const outcome = await payPurchase(async () => {
    if (++attempts < 3) throw dropped();
    return answer(200, { success: true });
  });
  assert.equal(outcome.attempts, 3);
  attempts = 0;
  await assert.rejects(payPurchase(async () => (attempts++, Promise.reject(dropped()))), /fetch failed/);
  assert.equal(attempts, 3);
});
