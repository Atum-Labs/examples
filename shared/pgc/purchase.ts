/*
 * Copyright (c) 2026 Atum Labs, Inc.
 * SPDX-License-Identifier: MIT
 */

// Shared by pgc-make-payments and pgc-make-payments-with-quote, so both pay the same way and one
// request id is one payment whichever app made it. Each app is a standalone package and keeps its
// own copy: edit shared/pgc/purchase.ts at the repo root and run `npm run sync:shared`. CI fails if a
// copy drifts.

import {
  isTerminalStatus,
  waitForStatus,
  type PaymentStatus,
  type StatusSnapshot,
} from "@atumlabs/payment-gateway-client";

// Collecting a submitted payment until it reaches a terminal outcome.
//
// x402 and MPP collect by re-attempting the purchase: there is a 402 to fetch
// again, and the merchant must not hold the payer's HTTP request open. PGC has
// no 402 and no merchant — the client talks to the gateway directly — so the
// collection mechanism is the one the SDK ships: waitForStatus (the same helper
// behind `send-payment --wait`). The payout is reported as soon as it is on chain
// (`finalizing`), through `onPayout`, and the wait continues to `completed`, the payout
// final: on a chain slow to finalize, that is minutes later. If the budget runs out first,
// the outcome is `finalizing` — paid on chain, not yet final — never "unpaid".
//
// Re-submitting the same request_id also returns the current state, but it
// rebuilds and re-sends the payment to do so. Status lookup is the cheaper
// follow-up; this module uses that. A timed-out wait is not a failure — the
// payment continues — and the printed request_id is what you re-run under.

export interface CollectOptions<T extends PaymentSnapshot> {
  /** How long to keep checking, in milliseconds. Default: 120_000. */
  budgetMs?: number;
  /** Gap between checks, in milliseconds. Default: SDK's 2s. */
  intervalMs?: number;
  /** Called with each answer that names the payout: `finalizing` or `completed`. */
  onPayout?: (snapshot: T) => void;
}

const DEFAULT_BUDGET_MS = 120_000;

/** What the gateway answers about a payment: its status, and the payment it names. */
export type PaymentSnapshot = StatusSnapshot & { payment_id?: string };

export interface PaymentOutcome<T extends PaymentSnapshot> {
  /** `completed`, or `finalizing` when the wait ended with the payout on chain but not final. */
  status: "completed" | "finalizing";
  snapshot: T;
}

/**
 * Drive one submitted payment to `completed`, reporting the payout as soon as it is on chain.
 *
 * @param fetchStatus - reads the payment's current status
 * @returns the completed snapshot, or the `finalizing` one when the budget ran out first
 * @throws if the payment failed terminally, is waiting on its refund, or had no payout on
 *   chain when the budget ran out
 */
export async function collectPayment<T extends PaymentSnapshot>(
  fetchStatus: () => Promise<T>,
  options: CollectOptions<T> = {},
): Promise<PaymentOutcome<T>> {
  const observed = async (): Promise<T> => {
    const snapshot = await fetchStatus();
    if (snapshot.status === "finalizing" || snapshot.status === "completed") options.onPayout?.(snapshot);
    return snapshot;
  };

  // The payment exists by now: a failed first read must not read as a failed payment.
  const first = await observed().catch((error: unknown) => {
    throw new Error(
      `the payment's status could not be read (${(error as Error).message}). It is not lost: ` +
        `re-run this payment under the same request id to collect its outcome.`,
      { cause: error },
    );
  });
  if (isTerminalStatus(first.status) || first.status === "refund_available") {
    return settleOrThrow(first);
  }

  console.log(first.status === "finalizing" ? `  ⏳  waiting for the payout to be final` : `  ⏳  still settling — waiting`);
  const outcome = await waitForStatus({
    fetchStatus: observed,
    waitFor: "completed",
    budgetMs: options.budgetMs ?? DEFAULT_BUDGET_MS,
    intervalMs: options.intervalMs,
    onError: (error) =>
      console.warn(`  ⏳  status check failed, still waiting: ${(error as Error).message}`),
  });

  if (outcome.timedOut || !outcome.snapshot) {
    const last = outcome.snapshot ?? first;
    // Paid on chain, not yet final: the payout is real, so it is not reported as unpaid.
    if (last.status === "finalizing") return { status: "finalizing", snapshot: last };
    throw new Error(
      `payment ${last.payment_id ?? "(unidentified)"} was still settling when the wait budget ran ` +
        `out. It is not lost: re-run this payment under the same request id to collect its outcome.`,
    );
  }

  return settleOrThrow(outcome.snapshot);
}

/** A refunded payment may have been delivered late as well, so only a failed one says nothing was. */
export function endedUndelivered(payment: string, status: string): string {
  return status === "refunded"
    ? `payment ${payment} refunded: the deposit was returned`
    : `payment ${payment} ${status} and nothing was delivered`;
}

/** What a refunded payer checks before paying again under a new id; empty for any other status. */
export function beforeNewId(status: string): string {
  return status === "refunded"
    ? ` Before you pay again under a new request id, confirm the recipient was not paid: a late delivery may have reached them.`
    : "";
}

function settleOrThrow<T extends PaymentSnapshot>(snapshot: T): PaymentOutcome<T> {
  const payment = snapshot.payment_id ?? "(unidentified)";
  // Typed as the SDK's status union, so a status a later SDK adds fails to compile here
  // until it is handled. A value the gateway sends that this SDK does not know still lands
  // in the default branch at runtime.
  const status = snapshot.status as PaymentStatus | undefined;
  switch (status) {
    case "completed":
      return { status, snapshot };
    // Not delivered in time: the refund waits on the payer, so waiting longer does not help.
    // Do not pay again before the refund lands: the deposit stays in escrow until then.
    case "refund_available":
      throw new Error(
        `payment ${payment} is refund_available: it was not delivered in time, and it ends ` +
          `refunded, never completed, even if a late delivery reaches the recipient. Do not pay ` +
          `again until the refund has landed: the deposit stays in escrow until then. To return ` +
          `the funds, read its refund_signature with ` +
          `\`npx payment-status ${payment}\` and submit it to the source chain's escrow`,
      );
    case "failed":
    case "refunded":
      throw new Error(
        `${endedUndelivered(payment, status)}. That request id now resolves ` +
          `to this payment for good, so re-attempting under it cannot recover — ` +
          `but the same corridor can still be paid: start another payment under a NEW ` +
          `request id (re-running without REQUEST_ID generates one).${beforeNewId(status)}`,
      );
    case "pending":
    case "finalizing":
    case "refunding":
    case undefined:
      throw new Error(
        `payment ${payment} is not final yet (${status ?? "no status"}). It is not lost: ` +
          `re-run this payment under the same request id to collect its outcome.`,
      );
    default: {
      const unknown: never = status;
      throw new Error(`payment ${payment} ended in an unexpected status: ${String(unknown)}`);
    }
  }
}
