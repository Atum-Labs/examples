/*
 * Copyright (c) 2026 Atum Labs, Inc.
 * SPDX-License-Identifier: MIT
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { Wallet, TypedDataEncoder, getAddress, hexlify, randomBytes, type BaseWallet } from "ethers";
import { PaymentGatewayClient } from "@atumlabs/payment-gateway-client";
import { entryProblems, selectEntry, type AcceptEntry } from "./entry.js";
import {
  REQUEST_TRANSFER_AUTHORIZATION,
  authorizationProblems,
  buildPayment,
  maxSourceFor,
  paymentParams,
  preparedProblems,
  type FulfillmentAuthorization,
  type PreparedRequest,
} from "./authorization.js";
import { STUB_OFFER } from "./stub.js";

const CTX = {
  network: "eip155:84532",
  asset: STUB_OFFER.asset,
  token: { name: "USDC", version: "2" },
  minTimeoutSeconds: 300,
  maxAmount: 100000n,
};
const NOW = 1_800_000_000;
const SOURCE = "eip155:421614/erc20:0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d";
const operator = Wallet.createRandom();

const TYPES = {
  TransferWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
};

async function authorizationFor(
  entry: AcceptEntry,
  { validBefore = NOW + 300, message = {}, signer = operator }: { validBefore?: number; message?: Record<string, string>; signer?: BaseWallet } = {},
): Promise<FulfillmentAuthorization> {
  const domain = { name: "USDC", version: "2", chainId: 84532, verifyingContract: getAddress(entry.asset) };
  const full = {
    from: operator.address,
    to: getAddress(entry.payTo),
    value: entry.amount,
    validAfter: "0",
    validBefore: String(validBefore),
    nonce: hexlify(randomBytes(32)),
    ...message,
  };
  return {
    scheme: "EIP-3009",
    authorization: {
      message: TypedDataEncoder.hash(domain, TYPES, full),
      message_prehash: JSON.stringify({ domain, types: TYPES, primaryType: "TransferWithAuthorization", message: full }),
      signature: await signer.signTypedData(domain, TYPES, full),
    },
  };
}

test("an exact USDC offer that names its signing domain can be paid", () => {
  assert.deepEqual(entryProblems(STUB_OFFER, CTX), []);
});

test("an offer without extra.name and extra.version is refused before anything is signed", () => {
  const { extra: _extra, ...bare } = STUB_OFFER;
  assert.match(entryProblems(bare, CTX).join(), /signing domain/);
});

test("an offer whose signing domain differs from the token's is refused", () => {
  const offer = { ...STUB_OFFER, extra: { name: "USD Coin", version: "2" } };
  assert.match(entryProblems(offer, CTX).join(), /differ from the token's USDC\/2/);
});

test("offers the operator's transfer cannot satisfy are refused, each with its reason", () => {
  const problems = entryProblems(
    {
      ...STUB_OFFER,
      scheme: "upto",
      network: "eip155:8453",
      amount: "1000000",
      maxTimeoutSeconds: 60,
      extra: { name: "USDC", version: "2", assetTransferMethod: "permit2" },
    },
    CTX,
    { "sign-in-with-x": {} },
  );
  for (const expected of [/scheme is upto/, /network is eip155:8453/, /permit2/, /maxTimeoutSeconds 60/, /sign-in-with-x/, /above this payer's limit/]) {
    assert.ok(problems.some((p) => expected.test(p)), `expected ${expected} in:\n${problems.join("\n")}`);
  }
});

test("an offer whose extra.verifyingContract is not its asset is refused", () => {
  const offer = { ...STUB_OFFER, extra: { ...STUB_OFFER.extra, verifyingContract: "0x000000000000000000000000000000000000dEaD" } };
  assert.match(entryProblems(offer, CTX).join(), /verifyingContract .* is not the asset/);
});

test("selectEntry skips an unpayable offer and takes the next one", () => {
  const solana = { ...STUB_OFFER, network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp" };
  const picked = selectEntry({ x402Version: 2, accepts: [solana, STUB_OFFER] }, CTX);
  assert.deepEqual(picked, { entry: STUB_OFFER });
});

test("selectEntry refuses x402 v1", () => {
  assert.deepEqual(selectEntry({ x402Version: 1, accepts: [STUB_OFFER] }, CTX), {
    refused: "the merchant speaks x402 v1; this payer pays x402 v2",
  });
});

test("the payment requests a transfer authorization, pays the merchant's payTo, and caps the spend", () => {
  const params = paymentParams(STUB_OFFER, { depositor: operator.address, requestId: "r1", sourceAsset: SOURCE });
  assert.deepEqual(params.executor, REQUEST_TRANSFER_AUTHORIZATION);
  assert.equal(params.destinationAccount, getAddress(STUB_OFFER.payTo));
  assert.equal(params.destinationAsset, `eip155:84532/erc20:${getAddress(STUB_OFFER.asset)}`);
  assert.equal(params.maxSourceAmount, "10100");
  assert.equal(params.fulfillmentDeadlineSeconds, 600);
  assert.equal(maxSourceFor(1n), 2n);
  assert.equal("resolvedDefaults" in params, false);
});

test("a pinned fulfillment proxy is named in the payment and required of the prepared request", async () => {
  const pinned = "0x0000000000000000000000000000000000000007";
  const params = paymentParams(STUB_OFFER, { depositor: operator.address, requestId: "r1", sourceAsset: SOURCE, fulfillmentProxy: pinned });
  assert.deepEqual(params.resolvedDefaults, { destination: { fulfillmentProxy: pinned } });
  const prepared = await prepare();
  assert.match(preparedProblems(prepared, STUB_OFFER, { fulfillmentProxy: pinned }).join(), /not 0x0+7/);
  assert.deepEqual(preparedProblems(prepared, STUB_OFFER, { fulfillmentProxy: DEFAULTS.fulfillmentProxy }), []);
});

const DEFAULTS = {
  escrowContract: "0x0000000000000000000000000000000000000001",
  quoteSelector: "0x0000000000000000000000000000000000000004",
  fulfillmentVerifierAccount: "0x0000000000000000000000000000000000000005",
  fulfillmentVerifierEndpoint: "http://127.0.0.1/veri-fill",
  fulfillmentProxy: "0x0000000000000000000000000000000000000003",
  depositRequestHashVersions: [1],
};

async function prepare(over: Record<string, unknown> = {}) {
  const params = { ...paymentParams(STUB_OFFER, { depositor: operator.address, requestId: "r1", sourceAsset: SOURCE }), ...over };
  return (await new PaymentGatewayClient({ BASE: "http://127.0.0.1:9" }).preparePaymentRequest({
    ...params,
    resolvedDefaults: { source: DEFAULTS, destination: { fulfillmentProxy: DEFAULTS.fulfillmentProxy } },
  })) as unknown as PreparedRequest;
}

test("the request the SDK prepares passes the pre-sign check", async () => {
  assert.deepEqual(preparedProblems(await prepare(), STUB_OFFER), []);
});

test("a prepared request that would have the operator pay the merchant directly is not signed", async () => {
  const prepared = await prepare({ executor: undefined });
  assert.match(preparedProblems(prepared, STUB_OFFER).join(), /does not request a transfer authorization/);
});

test("a prepared request paying someone other than the merchant is not signed", async () => {
  const prepared = await prepare({ destinationAccount: "0x000000000000000000000000000000000000dEaD" });
  assert.match(preparedProblems(prepared, STUB_OFFER).join(), /not the merchant's/);
});

test("a transfer authorization for the offer, with time left, can be sent", async () => {
  const fa = await authorizationFor(STUB_OFFER);
  assert.deepEqual(authorizationProblems(fa, { entry: STUB_OFFER, nowSeconds: NOW, marginSeconds: 30 }), []);
});

test("a transfer authorization inside the margin is held", async () => {
  const fa = await authorizationFor(STUB_OFFER, { validBefore: NOW + 29 });
  assert.match(authorizationProblems(fa, { entry: STUB_OFFER, nowSeconds: NOW, marginSeconds: 30 }).join(), /29s left/);
});

test("a transfer authorization paying the wrong account or amount is held", async () => {
  const fa = await authorizationFor(STUB_OFFER, { message: { to: "0x000000000000000000000000000000000000dEaD", value: "9999" } });
  const problems = authorizationProblems(fa, { entry: STUB_OFFER, nowSeconds: NOW, marginSeconds: 30 });
  assert.equal(problems.length, 2, problems.join("\n"));
});

test("a transfer authorization signed by someone other than its from is held", async () => {
  const fa = await authorizationFor(STUB_OFFER, { signer: Wallet.createRandom() });
  assert.match(authorizationProblems(fa, { entry: STUB_OFFER, nowSeconds: NOW, marginSeconds: 30 }).join(), /signature is not from/);
});

test("a transfer authorization valid past the fulfillment deadline is held, and one valid until it is sent", async () => {
  const fa = await authorizationFor(STUB_OFFER, { validBefore: NOW + 301 });
  const ctx = { entry: STUB_OFFER, nowSeconds: NOW, marginSeconds: 30 };
  assert.match(authorizationProblems(fa, { ...ctx, deadlineSeconds: NOW + 300 }).join(), /after the fulfillment deadline/);
  assert.deepEqual(authorizationProblems(fa, { ...ctx, deadlineSeconds: NOW + 301 }), []);
  assert.match(authorizationProblems(fa, { ...ctx, deadlineSeconds: Number.NaN }).join(), /no readable fulfillment deadline/);
});

test("the x402 payment carries the operator's transfer and the merchant's offer verbatim", async () => {
  const fa = await authorizationFor(STUB_OFFER);
  const paymentRequired = { x402Version: 2, resource: { url: "http://stub/paid" }, accepts: [STUB_OFFER] };
  const { headers, payload } = await buildPayment(paymentRequired, STUB_OFFER, fa);
  assert.ok(headers["PAYMENT-SIGNATURE"], JSON.stringify(headers));
  const sent = payload as unknown as { accepted: AcceptEntry; payload: { signature: string; authorization: { from: string } } };
  assert.deepEqual(sent.accepted, STUB_OFFER);
  assert.equal(sent.payload.signature, fa.authorization.signature);
  assert.equal(sent.payload.authorization.from, operator.address);
});
