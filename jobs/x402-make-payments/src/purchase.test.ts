/*
 * Copyright (c) 2026 Atum Labs, Inc.
 * SPDX-License-Identifier: MIT
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { describeError, payPurchase } from "./purchase.js";

// Exercises the actual re-attempt loop client.ts uses (not a re-typed copy) against a real
// HTTP server whose connection drops before it answers. A pooled keep-alive connection can
// be closed by the server just as the payer reuses it, which fetch reports as a bare
// "fetch failed". Destroying the socket reproduces that.

async function withServer(
  handler: http.RequestListener,
  fn: (url: string) => Promise<void>,
): Promise<void> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await fn(`http://localhost:${port}/paid`);
  } finally {
    server.close();
  }
}

function settled(res: http.ServerResponse): void {
  const report = { success: true, extensions: { atum: { paymentId: "pay_1" } } };
  res.writeHead(200, {
    "payment-response": Buffer.from(JSON.stringify(report)).toString("base64"),
  });
  res.end(JSON.stringify({ ok: true }));
}

test("re-attempts at once when the connection drops, then returns the response that settled", async () => {
  let attempts = 0;

  await withServer(
    (req, res) => {
      attempts++;
      if (attempts === 1) {
        req.socket.destroy();
        return;
      }
      settled(res);
    },
    async (url) => {
      const startedAt = Date.now();
      const res = await payPurchase(() => fetch(url), { intervalMs: 60_000 });

      assert.equal(res.status, 200);
      assert.equal(attempts, 2, "expected one dropped connection then a settled attempt");
      assert.ok(Date.now() - startedAt < 60_000, "a dropped connection is re-attempted without the interval");
    },
  );
});

for (const state of ["failed", "refunded"]) {
  test(`a terminal ${state} payment asks to check the recipient before a new identifier only when refunded`, async () => {
    const report = { success: false, errorReason: "settlement_failed", extensions: { atum: { paymentId: "pay_1", state } } };
    await withServer(
      (_req, res) => {
        res.writeHead(402, { "payment-response": Buffer.from(JSON.stringify(report)).toString("base64") });
        res.end("{}");
      },
      async (url) => {
        const err = await payPurchase(() => fetch(url), { intervalMs: 1 }).then(
          () => assert.fail("expected a terminal failure"),
          (e: Error) => e,
        );
        assert.match(err.message, /NEW identifier/);
        assert.equal(/confirm the recipient was not paid: a late delivery may have reached them/.test(err.message), state === "refunded");
        assert.equal(/nothing was delivered/.test(err.message), state === "failed");
      },
    );
  });
}

test("gives up after three network errors in a row, naming the cause", async () => {
  let attempts = 0;

  await withServer(
    (req) => {
      attempts++;
      req.socket.destroy();
    },
    async (url) => {
      await assert.rejects(
        () => payPurchase(() => fetch(url), { intervalMs: 10 }),
        (err) => {
          assert.match(describeError(err), /^fetch failed: \S/);
          return true;
        },
      );
      assert.equal(attempts, 3, "an unreachable merchant must fail fast, not for the whole budget");
    },
  );
});

test("does not re-attempt an error that is not a network failure", async () => {
  let attempts = 0;
  const refusal = new Error("the challenge names an escrow the trusted gateway does not vouch for");

  await assert.rejects(
    () =>
      payPurchase(
        async () => {
          attempts++;
          throw refusal;
        },
        { intervalMs: 10 },
      ),
    refusal,
  );
  assert.equal(attempts, 1, "a refusal is final; re-attempting cannot change it");
  assert.equal(describeError(refusal), refusal.message);
});

test("does not re-attempt a URL fetch cannot parse", async () => {
  let attempts = 0;

  await assert.rejects(
    () =>
      payPurchase(
        () => {
          attempts++;
          return fetch("not-a-url/paid");
        },
        { intervalMs: 10 },
      ),
    /Failed to parse URL/,
  );
  assert.equal(attempts, 1, "a malformed MERCHANT_URL is a configuration error, not a network error");
});

// The gateway's facilitator answers a settled payment with the payout's hash and chain in the
// standard x402 members and no fulfillmentConfirmation.
function settledAs(report: Record<string, unknown>): Response {
  return new Response(JSON.stringify({ ok: true }), {
    headers: { "payment-response": Buffer.from(JSON.stringify(report)).toString("base64") },
  });
}

async function printedBy(t: { mock: { method: typeof import("node:test").mock.method } }, report: Record<string, unknown>) {
  const log = t.mock.method(console, "log", () => {});
  await payPurchase(async () => settledAs(report), { intervalMs: 10 });
  return log.mock.calls.map((call) => String(call.arguments[0]));
}

test("names the payout from the settle answer's transaction and network, and flags a finalizing one", async (t) => {
  const payout = `0x${"22".repeat(32)}`;
  const lines = await printedBy(t, {
    success: true,
    transaction: payout,
    network: "eip155:42431",
    extensions: { atum: { paymentId: "0xab", state: "finalizing" } },
  });
  assert.deepEqual(lines, [
    "  ✅  Payment settled. — payment 0xab",
    "   Destination  Tempo (Moderato) pathUSD — arrived",
    `   destination payout: https://explore.testnet.tempo.xyz/tx/${payout}`,
    "    payout on chain, not yet final (finalizing)",
  ]);
});

test("a settle answer naming no payout says so", async (t) => {
  const lines = await printedBy(t, { success: true, transaction: "", extensions: { atum: { paymentId: "0xab", state: "completed" } } });
  assert.deepEqual(lines, ["  ✅  Payment settled. — payment 0xab", "   Destination  settlement details unavailable (no payout named)"]);
});
