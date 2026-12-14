/*
 * Copyright (c) 2026 Atum Labs, Inc.
 * SPDX-License-Identifier: MIT
 */

// Shared by pgc-make-payments and pgc-make-payments-with-quote, so both pay the same way and one
// request id is one payment whichever app made it. Each app is a standalone package and keeps its
// own copy: edit shared/pgc/stub-gateway.ts at the repo root and run `npm run sync:shared`. CI fails if a
// copy drifts.

import { createHash } from "node:crypto";
import { createServer, type Server, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

// In-process Payment Gateway stand-in for a stub run. It speaks the endpoints
// prepare → submit → status and quote request → award → status actually hit,
// and nothing else.
//
// It does not verify signatures — that is the SDK's job. It only proves the
// example completes the handshake end to end without a hosted gateway, funds,
// or keys. Contract addresses are placeholders; a real prepare reads them from
// GET /v1/defaults on the live gateway instead. Its quotes are not signed by a
// settler, so they do not pass a quote signature check.

const STUB_PAYMENT_ID = "pay_stub_0000000000000000";

// Two settlers, quoting 2 and 1 bps over the fulfillment amount: the cheaper quote is not the first.
const STUB_SETTLERS = ["0x00000000000000000000000000000000000000a1", "0x00000000000000000000000000000000000000a2"];
const STUB_MARKUPS_BPS = [2n, 1n];

const STUB_DEFAULTS = {
  quote_selector: "0x0000000000000000000000000000000000000004",
  escrow_contract: "0x0000000000000000000000000000000000000001",
  fulfillment_proxy: "0x0000000000000000000000000000000000000003",
  fulfillment_verifier: {
    account: "0x0000000000000000000000000000000000000005",
    endpoint: "http://127.0.0.1/veri-fill",
  },
};

/** How a stub payment ends: delivered, failed, refunded, or waiting on its refund. */
export type StubOutcome = "completed" | "failed" | "refunded" | "refund_available";

export const STUB_OUTCOMES: readonly StubOutcome[] = ["completed", "failed", "refunded", "refund_available"];

export interface StubGatewayOptions {
  /** First N status checks report `pending`, then terminal (`settleAs`). Default: 0. */
  pendingAttempts?: number;
  /**
   * Then N status checks report `finalizing`, the payout on chain but not yet final, before
   * the payment ends as `settleAs`. Applies to a payment that completes. Default: 0.
   */
  finalizingChecks?: number;
  /** The status this payment ends in, once pendingAttempts and finalizingChecks are exhausted. Default: "completed". */
  settleAs?: StubOutcome;
  /** The source amount of each quote, in order; empty for none. Default: 2 and 1 bps over the fulfillment amount. */
  quoteSourceAmounts?: string[];
  /**
   * A new quote request answers `collecting` with no quotes yet, and its first status read is still
   * `collecting` with only the first quote; later reads list them all. Default: false.
   */
  quotesCollecting?: boolean;
  /** How long each quote stays awardable, in ms from when it is made; negative for already lapsed. Default: 30000. */
  quoteAwardDeadlineMs?: number;
  /**
   * Answer every POST /v1/payments with this error instead, after recording it: e.g. a 500 whose
   * body names the payment that exists. Default: none.
   */
  failSubmitsWith?: { status: number; body: Record<string, unknown> };
  /** The first N GET /v1/payments/{id}/status answer a 503 instead. Default: 0. */
  failedStatusReads?: number;
}

export interface StubGateway {
  url: string;
  /** The request_id on each POST /v1/payments, in order. */
  submitted: () => string[];
  /** The body of each POST /v1/payments, in order: what a real gateway would have been asked to settle. */
  submittedRequests: () => Record<string, unknown>[];
  /** The body of each POST /v1/payments/quote-requests, in order. */
  quoteRequestBodies: () => Record<string, unknown>[];
  /** The body of each POST /v1/payments/awards, in order. */
  awards: () => Record<string, unknown>[];
  /** Every call, in order, with the Authorization header it carried, if any. */
  calls: () => StubCall[];
  close: () => Promise<void>;
}

export interface StubCall {
  /** Method and path, e.g. `POST /v1/payments`. */
  call: string;
  authorization: string | undefined;
  /** The DPoP proof the call carried, if any. */
  dpop: string | undefined;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

// What a completed payment lists under `transactions`: the payer's deposit on the source
// chain and the payout on the destination chain.
const STUB_TRANSACTIONS = {
  deposit: { transaction_hash: `0x${"11".repeat(32)}`, chain_id: "eip155:84532" },
  fulfillment: { transaction_hash: `0x${"22".repeat(32)}`, chain_id: "eip155:42431" },
};

// completed carries its transactions; failed carries an error instead — mirrors the real
// gateway, where a failed payment never reaches fulfillment. A refunded payment or one waiting
// on its refund was not delivered either, so it lists only the deposit.
function terminalBody(replay: boolean, status: StubOutcome) {
  if (status === "refunded" || status === "refund_available") {
    return {
      payment_id: STUB_PAYMENT_ID,
      status,
      idempotent_replay: replay,
      quote_id: "quote_stub",
      transactions: { deposit: STUB_TRANSACTIONS.deposit },
    };
  }
  if (status === "failed") {
    return {
      payment_id: STUB_PAYMENT_ID,
      status: "failed",
      idempotent_replay: replay,
      quote_id: "quote_stub",
      error: { code: "SETTLEMENT_FAILED", message: "stub: settlement forced to fail (settleAs)" },
    };
  }
  return {
    payment_id: STUB_PAYMENT_ID,
    status: "completed",
    idempotent_replay: replay,
    quote_id: "quote_stub",
    transactions: STUB_TRANSACTIONS,
  };
}

function economicsOf(body: Record<string, unknown>): string {
  return JSON.stringify([body.fulfillment_amount, body.max_source_amount]);
}

// An award is the same award when it names the same quote of the same quote request.
function awardTermsOf(body: Record<string, unknown>): string {
  return JSON.stringify([body.quote_request_id, body.quote_id]);
}

interface StubQuoteRequest {
  id: string;
  requestId: string;
  statusReads: number;
  body: Record<string, unknown>;
  quotes: { quote_id: string; fulfillment_quote: Record<string, unknown>; awarded_payment_id: string | null }[];
}

// What a settler quotes for this quote request. The quote embeds the request it prices, as a
// settler's does, so the client can check the quote is for its own request.
function stubQuotes(body: Record<string, unknown>, options: StubGatewayOptions): StubQuoteRequest["quotes"] {
  const fulfillment = BigInt(String(body.fulfillment_amount));
  const amounts = options.quoteSourceAmounts ?? STUB_MARKUPS_BPS.map((bps) => String(fulfillment + (fulfillment * bps + 9999n) / 10000n));
  const source = body.source as { asset_identifier: string; account: string };
  const [destination] = body.destination as { asset_identifier: string; account: string }[];
  return amounts.map((sourceAmount, i) => ({
    quote_id: `0x${createHash("sha256").update(`stub quote ${i} ${String(body.request_id)}`).digest("hex")}`,
    awarded_payment_id: null,
    fulfillment_quote: {
      version: "1.0",
      source_amount: sourceAmount,
      award_deadline: new Date(Date.now() + (options.quoteAwardDeadlineMs ?? 30_000)).toISOString(),
      source: { id: source.asset_identifier, account: source.account },
      destination: { id: destination.asset_identifier, account: destination.account },
      settler_address: STUB_SETTLERS[i % STUB_SETTLERS.length],
      payment_request_json: JSON.stringify(body),
    },
  }));
}

/**
 * Start a loopback gateway the client can prepare, submit, and poll against.
 */
export function startStubGateway(options: StubGatewayOptions = {}): Promise<StubGateway> {
  const pendingAttempts = options.pendingAttempts ?? 0;
  const settleAs = options.settleAs ?? "completed";
  const finalizingChecks = settleAs === "completed" ? (options.finalizingChecks ?? 0) : 0;
  // The payout on chain, not yet final: it lists both transactions, as completed does.
  const finalizing = (replay?: boolean) => ({
    payment_id: STUB_PAYMENT_ID,
    status: "finalizing",
    ...(replay === undefined ? {} : { idempotent_replay: replay }),
    transactions: STUB_TRANSACTIONS,
  });
  const submitted: string[] = [];
  const submittedRequests: Record<string, unknown>[] = [];
  const quoteRequestBodies: Record<string, unknown>[] = [];
  const awards: Record<string, unknown>[] = [];
  const calls: StubCall[] = [];
  const payments = new Map<string, { requestId: string; terms: string; statusChecks: number }>();
  const quoteRequests = new Map<string, StubQuoteRequest>();
  let statusReadsFailed = 0;

  // Creates the payment a request id names, or answers with the one it already names. Submit and
  // award share it: an award creates a payment exactly as a submit does.
  const pay = (res: ServerResponse, requestId: string, terms: string): void => {
    const existing = [...payments.values()].find((p) => p.requestId === requestId);
    // As the gateway does: a request id names one payment's terms for good.
    if (existing && existing.terms !== terms) {
      send(res, 409, {
        code: "IDEMPOTENCY_TERMS_MISMATCH",
        message: `request_id ${requestId} was first used with different terms`,
      });
      return;
    }
    if (existing) {
      send(
        res,
        200,
        pendingAttempts > 0 && existing.statusChecks < pendingAttempts
          ? { payment_id: STUB_PAYMENT_ID, status: "pending", idempotent_replay: true }
          : existing.statusChecks < pendingAttempts + finalizingChecks
            ? finalizing(true)
            : terminalBody(true, settleAs),
      );
      return;
    }

    payments.set(STUB_PAYMENT_ID, { requestId, terms, statusChecks: 0 });
    send(
      res,
      200,
      pendingAttempts > 0
        ? { payment_id: STUB_PAYMENT_ID, status: "pending", idempotent_replay: false }
        : finalizingChecks > 0
          ? finalizing(false)
          : terminalBody(false, settleAs),
    );
  };

  // The status a closed quote request has, as the gateway derives it: awarded, else ready while any
  // quote is awardable or there are none, else expired. An empty one says why.
  const batchStatus = (batch: StubQuoteRequest) => {
    const now = Date.now();
    const status = batch.quotes.some((q) => q.awarded_payment_id)
      ? "awarded"
      : batch.quotes.length === 0 || batch.quotes.some((q) => Date.parse(String(q.fulfillment_quote.award_deadline)) > now)
        ? "ready"
        : "expired";
    return {
      quote_request_id: batch.id,
      status,
      quotes: batch.quotes,
      ...(batch.quotes.length === 0
        ? { error: { code: "NO_SETTLER_FOR_CORRIDOR", message: "no settler serves this source and destination pair" } }
        : {}),
    };
  };

  const server: Server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const method = req.method ?? "GET";
      calls.push({
        call: `${method} ${url.pathname}`,
        authorization: req.headers.authorization,
        dpop: typeof req.headers.dpop === "string" ? req.headers.dpop : undefined,
      });

      if (method === "GET" && url.pathname === "/v1/defaults") {
        const chainId = url.searchParams.get("chain_id") ?? "eip155:84532";
        send(res, 200, { chain_id: chainId, ...STUB_DEFAULTS });
        return;
      }

      if (method === "POST" && url.pathname === "/v1/payments") {
        const raw = await readBody(req);
        const body = raw === "" ? {} : (JSON.parse(raw) as Record<string, unknown> & { request_id?: string });
        const requestId = body.request_id ?? "(unnamed)";
        submitted.push(requestId);
        submittedRequests.push(body);
        if (options.failSubmitsWith) {
          send(res, options.failSubmitsWith.status, options.failSubmitsWith.body);
          return;
        }
        pay(res, requestId, economicsOf(body));
        return;
      }

      if (method === "POST" && url.pathname === "/v1/payments/quote-requests") {
        const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
        quoteRequestBodies.push(body);
        const requestId = String(body.request_id);
        const existing = [...quoteRequests.values()].find((b) => b.requestId === requestId);
        if (existing && economicsOf(existing.body) !== economicsOf(body)) {
          send(res, 409, {
            code: "IDEMPOTENCY_TERMS_MISMATCH",
            message: `request_id ${requestId} was first used with different terms`,
          });
          return;
        }
        // As the gateway does: the same request id answers with the batch it opened, deadlines included.
        const batch = existing ?? {
          id: `qr_stub_${String(quoteRequests.size).padStart(16, "0")}`,
          requestId,
          body,
          statusReads: 0,
          quotes: stubQuotes(body, options),
        };
        quoteRequests.set(batch.id, batch);
        const { quote_deadline, fulfillment_deadline } = batch.body;
        const collecting = !existing && options.quotesCollecting === true;
        // As the gateway does: this answer lists each quote's id and body only; which quote is
        // awarded shows on the status read.
        const { quotes, ...status } = batchStatus(batch);
        send(res, 200, {
          ...status,
          quotes: collecting ? [] : quotes.map(({ quote_id, fulfillment_quote }) => ({ quote_id, fulfillment_quote })),
          ...(collecting ? { status: "collecting" } : {}),
          idempotent_replay: Boolean(existing),
          quote_deadline,
          fulfillment_deadline,
        });
        return;
      }

      const batchMatch = url.pathname.match(/^\/v1\/payments\/quote-requests\/([^/]+)$/);
      if (method === "GET" && batchMatch) {
        const batch = quoteRequests.get(decodeURIComponent(batchMatch[1]));
        if (!batch) {
          send(res, 404, { code: "NOT_FOUND", message: `no quote request ${batchMatch[1]}` });
          return;
        }
        batch.statusReads += 1;
        const stillCollecting = options.quotesCollecting === true && batch.statusReads === 1;
        send(res, 200, {
          ...batchStatus(batch),
          ...(stillCollecting ? { status: "collecting", quotes: batch.quotes.slice(0, 1), error: undefined } : {}),
        });
        return;
      }

      if (method === "POST" && url.pathname === "/v1/payments/awards") {
        const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
        awards.push(body);
        const batch = quoteRequests.get(String(body.quote_request_id));
        const quote = batch?.quotes.find((q) => q.quote_id === body.quote_id);
        if (!batch || !quote) {
          send(res, 404, { code: "NOT_FOUND", message: "no such quote request or quote" });
          return;
        }
        const replay = [...payments.values()].some((p) => p.requestId === body.request_id);
        if (!replay && batch.quotes.some((q) => q.awarded_payment_id)) {
          send(res, 409, {
            code: "QUOTE_REQUEST_ALREADY_AWARDED",
            message: `quote request ${batch.id} is already awarded`,
          });
          return;
        }
        if (!replay) quote.awarded_payment_id = STUB_PAYMENT_ID;
        pay(res, String(body.request_id), awardTermsOf(body));
        return;
      }

      const statusMatch = url.pathname.match(/^\/v1\/payments\/([^/]+)\/status$/);
      if (method === "GET" && statusMatch) {
        const paymentId = decodeURIComponent(statusMatch[1]);
        if (statusReadsFailed < (options.failedStatusReads ?? 0)) {
          statusReadsFailed += 1;
          send(res, 503, { code: "SERVICE_UNAVAILABLE", message: "stub: status read forced to fail" });
          return;
        }
        const payment = payments.get(paymentId);
        if (!payment) {
          send(res, 404, { code: "NOT_FOUND", message: `no payment ${paymentId}` });
          return;
        }
        payment.statusChecks += 1;
        if (payment.statusChecks <= pendingAttempts) {
          send(res, 200, { payment_id: paymentId, status: "pending" });
          return;
        }
        if (payment.statusChecks <= pendingAttempts + finalizingChecks) {
          send(res, 200, finalizing());
          return;
        }
        const { idempotent_replay: _replay, quote_id: _quote, ...status } = terminalBody(false, settleAs);
        send(res, 200, status);
        return;
      }

      send(res, 404, {
        code: "NOT_FOUND",
        message: `stub gateway serves no ${method} ${url.pathname}`,
      });
    })().catch((err: unknown) => {
      send(res, 500, { code: "INTERNAL_ERROR", message: (err as Error).message });
    });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${port}`,
        submitted: () => submitted.slice(),
        submittedRequests: () => submittedRequests.map((request) => ({ ...request })),
        quoteRequestBodies: () => quoteRequestBodies.map((body) => ({ ...body })),
        awards: () => awards.map((award) => ({ ...award })),
        calls: () => calls.map((call) => ({ ...call })),
        close: () =>
          new Promise<void>((closeResolve, closeReject) => {
            server.closeAllConnections();
            server.close((err) => (err ? closeReject(err) : closeResolve()));
          }),
      });
    });
  });
}
