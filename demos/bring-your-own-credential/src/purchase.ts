/*
 * Copyright (c) 2026 Atum Labs, Inc.
 * SPDX-License-Identifier: MIT
 */

// Re-attempting a purchase until it reaches a terminal outcome.
//
// Cross-chain settlement can take longer than the Atum gateway holds a connection open (~30s).
// The facilitator then answers `settlement_pending` with the payment id, and the payer's
// re-attempt collects the result. The same purchase identifier derives the same `request_id`,
// so the gateway resolves the re-attempt onto the same payment: re-attempting cannot charge
// twice. Each attempt is a fresh 402 and a freshly signed payment, so the agent also attaches a
// new presentation bound to that attempt's payment.

const SETTLEMENT_PENDING = "settlement_pending";
const SETTLEMENT_FAILED = "settlement_failed";

const DEFAULT_MAX_ATTEMPTS = 20;
const DEFAULT_INTERVAL_MS = 5000;
// A dropped connection is re-attempted at once; a merchant that stays unreachable fails after
// this many network errors in a row.
const MAX_CONSECUTIVE_NETWORK_ERRORS = 3;

/** The settlement report an attempt carries on its `PAYMENT-RESPONSE` header. */
export interface SettleReport {
  success?: boolean;
  errorReason?: string;
  errorMessage?: string;
  /** On success, the payout transaction on the destination chain. */
  transaction?: string;
  network?: string;
  extensions?: { atum?: { paymentId?: string; state?: string; statusUrl?: string } };
}

export interface PurchaseOptions {
  /** Total attempts, including the first. Default: 20. */
  maxAttempts?: number;
  /** Delay between attempts, in milliseconds. Default: 5000. */
  intervalMs?: number;
}

export interface PurchaseOutcome {
  /** The last response: the settled one, or one that presented no payment (a refusal). */
  response: Response;
  /** Absent when the merchant answered without settling anything. */
  settle?: SettleReport;
  attempts: number;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Node's fetch reports every network failure as `TypeError("fetch failed")` with the cause attached. */
function isNetworkError(err: unknown): err is TypeError {
  return err instanceof TypeError && err.message === "fetch failed";
}

function describeCause(cause: unknown): string {
  const { code, message } = (cause ?? {}) as { code?: unknown; message?: unknown };
  const text = typeof message === "string" ? message : "";
  if (typeof code !== "string" || text.includes(code)) return text || String(cause);
  return text ? `${text} (${code})` : code;
}

/** An error's message with its cause, so a bare "fetch failed" says which failure it was. */
export function describeError(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  return err.cause === undefined ? err.message : `${err.message}: ${describeCause(err.cause)}`;
}

function settleReportOf(response: Response): SettleReport | undefined {
  const header = response.headers.get("payment-response");
  if (!header) return undefined;
  return JSON.parse(Buffer.from(header, "base64").toString("utf8")) as SettleReport;
}

/**
 * Drives one purchase to a terminal outcome, re-attempting while it is still settling.
 *
 * @throws if the payment failed terminally, was refused by the facilitator, or never settled in time;
 *   once a payment exists, every error names it
 */
export async function payPurchase(attempt: () => Promise<Response>, options: PurchaseOptions = {}): Promise<PurchaseOutcome> {
  const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
  let paymentId: string | undefined;
  let networkErrors = 0;
  // The merchant's answer to the last attempt, when it carried no settlement report.
  let unsettledStatus: number | undefined;
  const wait = `re-attempting in ${Math.round(intervalMs / 1000)}s`;

  for (let i = 1; i <= maxAttempts; i++) {
    let response: Response;
    try {
      response = await attempt();
    } catch (err) {
      if (!isNetworkError(err) || ++networkErrors >= MAX_CONSECUTIVE_NETWORK_ERRORS || i === maxAttempts) {
        if (paymentId === undefined) throw err;
        throw new Error(
          `payment ${paymentId} is still settling, but re-attempting it failed: ${describeError(err)}. ` +
            `It is not lost: a re-attempt under the same purchase identifier collects its outcome.`,
        );
      }
      console.log(`     ⏳  network error: ${describeCause(err.cause)}, re-attempting now`);
      continue;
    }
    networkErrors = 0;
    const settle = settleReportOf(response);
    if (!settle) {
      // No PAYMENT-RESPONSE and no payment yet: nothing was settled (the merchant refused, or no payment was built).
      if (paymentId === undefined) return { response, attempts: i };
      // The payment already reached Atum; a refused re-attempt (a rate limit, a facilitator outage) does not undo it.
      unsettledStatus = response.status;
      if (i === maxAttempts) break;
      console.log(`     ⏳  merchant answered HTTP ${response.status} (payment ${paymentId} is settling), ${wait}`);
      await sleep(intervalMs);
      continue;
    }
    unsettledStatus = undefined;

    paymentId = settle.extensions?.atum?.paymentId ?? paymentId;
    if (settle.success) return { response, settle, attempts: i };

    if (settle.errorReason !== SETTLEMENT_PENDING) {
      // A refunded payment may have been delivered late as well, so only a failed one says nothing was.
      const refunded = settle.extensions?.atum?.state === "refunded";
      throw new Error(
        settle.errorReason === SETTLEMENT_FAILED
          ? (refunded
              ? `payment ${paymentId} refunded: the deposit was returned; a new purchase needs a new identifier. ` +
                `Before you pay again under a new identifier, confirm the recipient was not paid: a late delivery may have reached them`
              : `payment ${paymentId} failed and nothing was delivered; a new purchase needs a new identifier`) +
            (settle.errorMessage ? `. Cause: ${settle.errorMessage}` : "")
          : `the payment was refused and nothing was charged: ${settle.errorReason ?? "(no reason given)"}` +
            (settle.errorMessage ? ` (${settle.errorMessage})` : ""),
      );
    }
    if (i === maxAttempts) break;
    console.log(`     ⏳  still settling (payment ${paymentId}), ${wait}`);
    await sleep(intervalMs);
  }

  throw new Error(
    `payment ${paymentId} was still settling after ${maxAttempts} attempts` +
      (unsettledStatus !== undefined ? ` (the merchant's last answer: HTTP ${unsettledStatus})` : "") +
      `. It is not lost: a re-attempt under the same purchase identifier collects its outcome.`,
  );
}
