/*
 * Copyright (c) 2026 Atum Labs, Inc.
 * SPDX-License-Identifier: MIT
 */

// Which offer in a merchant's 402 this payer can pay, decided before anything is signed.
//
// The merchant is paid by a transfer the settlement operator signs from its own tokens
// (EIP-3009 transferWithAuthorization), and the merchant's facilitator verifies that transfer
// exactly as it verifies any buyer's. So the offer has to be one that transfer satisfies: the
// `exact` scheme, the token on the chain the settlement operator pays from, and the token's own signing
// domain. An offer that fails here would be refused by the merchant AFTER the deposit was
// taken, so refuse it now, while nothing has moved.

import { isAddress } from "ethers";

/** One offer in a merchant's 402 (`accepts[i]`), as x402 v2 writes it. */
export interface AcceptEntry {
  scheme: string;
  network: string;
  asset: string;
  amount: string;
  payTo: string;
  maxTimeoutSeconds: number;
  extra?: Record<string, unknown>;
}

/** A merchant's 402, from its PAYMENT-REQUIRED header. */
export interface PaymentRequired {
  x402Version: number;
  accepts: AcceptEntry[];
  resource?: unknown;
  extensions?: Record<string, unknown>;
  error?: string;
}

/** The EIP-712 name and version the token signs transfers under, read from the token itself. */
export interface TokenDomain {
  name: string;
  version: string;
}

export interface EntryContext {
  /** The chain the merchant must be paid on (CAIP-2), e.g. "eip155:84532". */
  network: string;
  /** The token the merchant must ask for on that chain. */
  asset: string;
  /** The token's signing domain, from the chain (a stub run's chain serves its own). When set, the offer must name it. */
  token?: TokenDomain;
  /** The settlement operator needs this long to take the deposit and sign the transfer. */
  minTimeoutSeconds: number;
  /** The most this payer pays for one request, in the token's smallest units. */
  maxAmount: bigint;
}

// Extensions that bind a payment to who the payer is (a signed-in account, a session). The
// transfer is signed by the settlement operator, not the payer, so it cannot satisfy them.
const PAYER_BINDING = /sign-?in|siwx|siwe|identity|session/i;

/** Why `entry` cannot be paid, or an empty list when it can. */
export function entryProblems(
  entry: AcceptEntry,
  ctx: EntryContext,
  extensions: Record<string, unknown> = {},
): string[] {
  const problems: string[] = [];
  if (entry.scheme !== "exact") problems.push(`scheme is ${entry.scheme}, not exact`);
  // A fixed message: the value is the merchant's, and ethers' own error would echo all of it.
  if (typeof entry.payTo !== "string" || !isAddress(entry.payTo)) problems.push("payTo is not an EVM address");
  if (entry.network !== ctx.network) problems.push(`network is ${entry.network}, not ${ctx.network}`);
  if (String(entry.asset).toLowerCase() !== ctx.asset.toLowerCase()) {
    problems.push(`asset ${entry.asset} is not ${ctx.asset}`);
  }

  const extra = entry.extra ?? {};
  // The settlement operator signs an EIP-3009 transfer; an offer that asks for Permit2 needs a different one.
  if (extra.assetTransferMethod !== undefined && extra.assetTransferMethod !== "eip3009") {
    problems.push(`extra.assetTransferMethod is ${String(extra.assetTransferMethod)}, not eip3009`);
  }
  // The merchant's facilitator rebuilds the signing domain from extra.name and extra.version.
  // Without them, or with values that differ from the token's own, a correct signature fails
  // its verify.
  if (typeof extra.name !== "string" || typeof extra.version !== "string") {
    problems.push("extra.name and extra.version (the token's signing domain) are missing");
  } else if (ctx.token && (extra.name !== ctx.token.name || extra.version !== ctx.token.version)) {
    problems.push(
      `extra name/version ${extra.name}/${extra.version} differ from the token's ${ctx.token.name}/${ctx.token.version}`,
    );
  }
  if (extra.verifyingContract !== undefined && String(extra.verifyingContract).toLowerCase() !== String(entry.asset).toLowerCase()) {
    problems.push(`extra.verifyingContract ${String(extra.verifyingContract)} is not the asset`);
  }

  if (!(Number(entry.maxTimeoutSeconds) >= ctx.minTimeoutSeconds)) {
    problems.push(`maxTimeoutSeconds ${entry.maxTimeoutSeconds} is under the ${ctx.minTimeoutSeconds}s the payment needs`);
  }
  for (const key of Object.keys(extensions)) {
    if (PAYER_BINDING.test(key)) problems.push(`extension ${key} binds the payment to the payer`);
  }

  // The facilitator compares the transfer's value with `amount` as integers.
  const raw = String(entry.amount ?? "");
  if (!/^[0-9]+$/.test(raw)) problems.push(`amount ${JSON.stringify(raw)} is not an integer of atomic units`);
  else if (BigInt(raw) > ctx.maxAmount) problems.push(`amount ${raw} is above this payer's limit of ${ctx.maxAmount}`);
  return problems;
}

/** The first offer this payer can pay, or why none can be paid. */
export function selectEntry(
  paymentRequired: PaymentRequired,
  ctx: EntryContext,
): { entry: AcceptEntry } | { refused: string } {
  if (paymentRequired.x402Version !== 2) {
    return { refused: `the merchant speaks x402 v${paymentRequired.x402Version}; this payer pays x402 v2` };
  }
  const reasons: string[] = [];
  for (const [index, entry] of (paymentRequired.accepts ?? []).entries()) {
    const problems = entryProblems(entry, ctx, paymentRequired.extensions);
    if (problems.length === 0) return { entry };
    reasons.push(`offer ${index} (${entry.scheme} ${entry.network}): ${problems.join("; ")}`);
  }
  return { refused: `no offer in the 402 can be paid: ${reasons.join(" | ") || "it lists none"}` };
}

/** The 402's PaymentRequired: the PAYMENT-REQUIRED header, else the JSON body. */
export async function decode402(response: Response): Promise<PaymentRequired> {
  const header = response.headers.get("payment-required");
  if (header) return JSON.parse(Buffer.from(header, "base64").toString("utf8")) as PaymentRequired;
  return (await response.json()) as PaymentRequired;
}
