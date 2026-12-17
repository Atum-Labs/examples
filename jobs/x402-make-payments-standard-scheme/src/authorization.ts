/*
 * Copyright (c) 2026 Atum Labs, Inc.
 * SPDX-License-Identifier: MIT
 */

import { getAddress, verifyTypedData } from "ethers";
import { x402Client, x402HTTPClient } from "@x402/core/client";
import type { AcceptEntry, PaymentRequired } from "./entry.js";

// Requesting a transfer authorization.
//
// In an ordinary Atum payment the settlement operator pays the merchant itself. Here the
// payment asks it not to: the settlement operator takes the payer's deposit as usual, then signs a
// transfer of its own tokens to the merchant (EIP-3009 transferWithAuthorization) and returns
// it. The payer hands that transfer to the merchant as its x402 payment, and the merchant's
// facilitator submits it like any other. The merchant never learns Atum was involved.
//
// The executor names who does each step. `fulfill: "originator"` is what asks for the
// transfer authorization instead of a payout.

export const REQUEST_TRANSFER_AUTHORIZATION = Object.freeze({
  deposit: "settler",
  reserve: "settler",
  fulfill: "originator",
} as const);

/** The settlement operator needs at least this long to take the deposit and sign. */
export const MIN_DEADLINE_SECONDS = 300;
// The transfer is valid until the payment's fulfillment deadline. Until then an unused one
// keeps the deposit locked, so the deadline stays short even when a merchant allows more.
const MAX_DEADLINE_SECONDS = 600;
const QUOTE_WINDOW_SECONDS = 20;

/**
 * The most the payer authorizes from the source for `amount` delivered: the amount plus 1%.
 * The fee is a few basis points, so this bounds the spend without refusing the quote.
 */
export function maxSourceFor(amount: bigint): bigint {
  return amount + (amount + 99n) / 100n;
}

/**
 * preparePaymentRequest parameters for paying `entry` from `sourceAsset`. Without
 * `fulfillmentProxy` the payment names the gateway's default proxy; pass one to pin a proxy
 * known to sign transfer authorizations. Without `maxSourceAmount` the cap is `maxSourceFor`
 * the merchant's amount, which only holds when the source token has the merchant token's
 * price and decimals.
 */
export function paymentParams(
  entry: AcceptEntry,
  {
    depositor,
    requestId,
    sourceAsset,
    fulfillmentProxy,
    maxSourceAmount,
  }: { depositor: string; requestId: string; sourceAsset: string; fulfillmentProxy?: string; maxSourceAmount?: string },
) {
  const amount = BigInt(entry.amount);
  return {
    depositor,
    fulfillmentAmount: amount.toString(),
    maxSourceAmount: maxSourceAmount ?? maxSourceFor(amount).toString(),
    sourceAsset,
    destinationAccount: getAddress(entry.payTo),
    destinationAsset: `${entry.network}/erc20:${getAddress(entry.asset)}`,
    requestId,
    quoteDeadlineSeconds: QUOTE_WINDOW_SECONDS,
    // The transfer's validBefore is this deadline: never later than the merchant accepts.
    fulfillmentDeadlineSeconds: Math.min(Number(entry.maxTimeoutSeconds), MAX_DEADLINE_SECONDS),
    executor: { ...REQUEST_TRANSFER_AUTHORIZATION },
    ...(fulfillmentProxy ? { resolvedDefaults: { destination: { fulfillmentProxy } } } : {}),
  };
}

/** The fields of a prepared payment request that the checks below read. */
export interface PreparedRequest {
  executor?: Record<string, string>;
  fulfillment_proxy?: string;
  fulfillment_deadline?: string;
  fulfillment_amount?: string;
  destination?: { asset_identifier: string; account: string }[];
}

const sameAddress = (a: string, b: string) => getAddress(a) === getAddress(b);

/**
 * Why the prepared request should not be signed, or an empty list. Without the executor, the
 * settlement operator would pay the merchant directly and no transfer authorization would come back, so
 * the merchant would be paid while this request went unserved. With `fulfillmentProxy`, the
 * request must name that proxy.
 */
export function preparedProblems(
  prepared: PreparedRequest,
  entry: AcceptEntry,
  { fulfillmentProxy }: { fulfillmentProxy?: string } = {},
): string[] {
  const problems: string[] = [];
  const executor = prepared.executor ?? {};
  const roles = Object.keys(REQUEST_TRANSFER_AUTHORIZATION) as (keyof typeof REQUEST_TRANSFER_AUTHORIZATION)[];
  const asked =
    Object.keys(executor).length === roles.length && roles.every((r) => executor[r] === REQUEST_TRANSFER_AUTHORIZATION[r]);
  if (!asked) problems.push(`executor is ${JSON.stringify(prepared.executor)}: it does not request a transfer authorization`);
  if (!prepared.fulfillment_proxy) problems.push("no fulfillment proxy: nothing on chain could record the authorization");
  else if (fulfillmentProxy && !sameAddress(prepared.fulfillment_proxy, fulfillmentProxy)) {
    problems.push(`names fulfillment proxy ${prepared.fulfillment_proxy}, not ${fulfillmentProxy}`);
  }
  if (!Number.isFinite(Date.parse(prepared.fulfillment_deadline ?? ""))) {
    problems.push(`fulfillment_deadline ${prepared.fulfillment_deadline} is not a time`);
  }
  const [destination] = prepared.destination ?? [];
  if (!destination || !sameAddress(destination.account, entry.payTo)) {
    problems.push(`pays ${destination?.account}, not the merchant's ${entry.payTo}`);
  }
  if (prepared.fulfillment_amount !== entry.amount) {
    problems.push(`delivers ${prepared.fulfillment_amount}, not the ${entry.amount} the merchant asks for`);
  }
  return problems;
}

/** The transfer authorization as the gateway returns it on the payment's status. */
export interface FulfillmentAuthorization {
  scheme: string;
  authorization: { message: string; message_prehash: string; signature: string };
  evidence?: { transaction_id: string; log_index: number };
}

/** The EIP-712 TransferWithAuthorization the settlement operator signed. */
export interface SignedTransfer {
  domain: { name: string; version: string; chainId: number | string; verifyingContract: string };
  types: Record<string, { name: string; type: string }[]>;
  primaryType: string;
  message: { from: string; to: string; value: string; validAfter: string; validBefore: string; nonce: string };
}

export function signedTransfer(fa: FulfillmentAuthorization): SignedTransfer {
  return JSON.parse(fa.authorization.message_prehash) as SignedTransfer;
}

/**
 * Why the transfer authorization should not be sent to the merchant, or an empty list.
 *
 * The merchant's facilitator re-checks recipient, amount and signature, and a real run also
 * runs that same verify before sending (see chain.ts). These checks repeat the parts that
 * need no chain, so a stub run makes them too, and add the one the facilitator cannot know:
 * enough time left. It needs validBefore a few seconds ahead at verify AND at settle, which
 * runs after the merchant's handler, so `marginSeconds` covers the handler and inclusion.
 * With `deadlineSeconds` (the payment's fulfillment deadline), a transfer still valid after it
 * is refused: after the deadline the deposit can be refunded, and the transfer would pay too.
 */
export function authorizationProblems(
  fa: FulfillmentAuthorization,
  {
    entry,
    nowSeconds,
    marginSeconds,
    deadlineSeconds,
  }: { entry: AcceptEntry; nowSeconds: number; marginSeconds: number; deadlineSeconds?: number },
): string[] {
  const problems: string[] = [];
  if (fa.scheme !== "EIP-3009") return [`scheme is ${fa.scheme}, not EIP-3009`];
  const { domain, types, message } = signedTransfer(fa);
  if (!sameAddress(message.to, entry.payTo)) problems.push(`pays ${message.to}, not ${entry.payTo}`);
  if (message.value !== entry.amount) problems.push(`value ${message.value}, not ${entry.amount}`);
  if (!sameAddress(domain.verifyingContract, entry.asset)) problems.push(`token ${domain.verifyingContract}, not ${entry.asset}`);
  if (`eip155:${BigInt(domain.chainId)}` !== entry.network) problems.push(`chain ${domain.chainId}, not ${entry.network}`);
  if (domain.name !== entry.extra?.name || domain.version !== entry.extra?.version) {
    problems.push(`signed under ${domain.name}/${domain.version}, the merchant names ${String(entry.extra?.name)}/${String(entry.extra?.version)}`);
  }
  const { TransferWithAuthorization } = types;
  let signer: string | undefined;
  try {
    signer = verifyTypedData(domain, { TransferWithAuthorization }, message, fa.authorization.signature);
  } catch {
    // A malformed signature recovers to no one.
  }
  if (!signer || !sameAddress(signer, message.from)) problems.push(`the signature is not from ${message.from}`);
  // Written so a time that doesn't parse (NaN) is held: every comparison with NaN is false.
  const left = Number(message.validBefore) - nowSeconds;
  if (!Number.isFinite(left) || !(left >= marginSeconds)) problems.push(`${left}s left before it expires; sending needs ${marginSeconds}s`);
  if (!(Number(message.validAfter) <= nowSeconds)) problems.push(`not valid until ${message.validAfter}`);
  if (deadlineSeconds !== undefined && !Number.isFinite(deadlineSeconds)) {
    problems.push("the payment has no readable fulfillment deadline to bound it by");
  } else if (deadlineSeconds !== undefined && Number(message.validBefore) > deadlineSeconds) {
    problems.push(`valid until ${message.validBefore}, after the fulfillment deadline ${deadlineSeconds}`);
  }
  return problems;
}

/**
 * The x402 payment for `entry`, carrying the settlement operator's transfer, built by the stock x402
 * client so `accepted`, `resource` and `extensions` come out as a stock merchant expects.
 * `accepted` must be the merchant's offer exactly as sent: the merchant compares it field
 * for field.
 */
export async function buildPayment(paymentRequired: PaymentRequired, entry: AcceptEntry, fa: FulfillmentAuthorization) {
  const { message } = signedTransfer(fa);
  const client = new x402Client((_version, accepts) => accepts.find((a) => a === entry) ?? accepts[0]);
  client.register(entry.network as `${string}:${string}`, {
    scheme: "exact",
    async createPaymentPayload(x402Version, requirements) {
      if (requirements !== entry) throw new Error("the x402 client selected another offer than the checked one");
      return { x402Version, payload: { signature: fa.authorization.signature, authorization: message } };
    },
  });
  const payload = await client.createPaymentPayload(paymentRequired as Parameters<typeof client.createPaymentPayload>[0]);
  const headers = new x402HTTPClient(client).encodePaymentSignatureHeader(payload);
  return { headers, payload };
}
