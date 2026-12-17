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
  {
    validBefore = NOW + 300,
    message = {},
    domain: domainOver = {},
    signer = operator,
  }: { validBefore?: number; message?: Record<string, string>; domain?: Record<string, string | number>; signer?: BaseWallet } = {},
): Promise<FulfillmentAuthorization> {
  const domain = { name: "USDC", version: "2", chainId: 84532, verifyingContract: getAddress(entry.asset), ...domainOver };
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

test("an offer whose payTo is not an address is refused with a fixed message", () => {
  const payTo = `not-an-address ${"x".repeat(500)}`;
  const problems = entryProblems({ ...STUB_OFFER, payTo }, CTX).join();
  assert.match(problems, /payTo is not an EVM address/);
  assert.doesNotMatch(problems, /not-an-address/);
});

test("an offer without extra.name and extra.version is refused before anything is signed", () => {
  const { extra: _extra, ...bare } = STUB_OFFER;
  assert.match(entryProblems(bare, CTX).join(), /signing domain/);
});

test("an offer whose signing domain differs from the token's is refused", () => {
  const offer = { ...STUB_OFFER, extra: { name: "USD Coin", version: "2" } };
  assert.match(entryProblems(offer, CTX).join(), /differ from the token's USDC\/2/);
});

test("offers the settlement operator's transfer cannot satisfy are refused, each with its reason", () => {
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

test("the amount limit, an empty amount, and a version that differs from the token's", () => {
  assert.deepEqual(entryProblems({ ...STUB_OFFER, amount: "100000" }, CTX), []);
  assert.match(entryProblems({ ...STUB_OFFER, amount: "100001" }, CTX).join(), /above this payer's limit/);
  assert.match(entryProblems({ ...STUB_OFFER, amount: "" }, CTX).join(), /not an integer of atomic units/);
  assert.match(entryProblems({ ...STUB_OFFER, extra: { name: "USDC", version: "1" } }, CTX).join(), /differ from the token's USDC\/2/);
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
  const capped = paymentParams(STUB_OFFER, { depositor: operator.address, requestId: "r1", sourceAsset: SOURCE, maxSourceAmount: "10000000000000000" });
  assert.equal(capped.maxSourceAmount, "10000000000000000");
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

test("a prepared request that would have the settlement operator pay the merchant directly is not signed", async () => {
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

// Each changes one field and is signed correctly, so only the check for that field can hold it.
for (const [name, over, expected] of [
  ["token", { domain: { verifyingContract: "0x000000000000000000000000000000000000dEaD" } }, /^token 0x0+dEaD, not/],
  ["chain", { domain: { chainId: 8453 } }, /^chain 8453, not eip155:84532/],
  ["name", { domain: { name: "USD Coin" } }, /^signed under USD Coin\/2/],
  ["version", { domain: { version: "1" } }, /^signed under USDC\/1/],
  ["validAfter", { message: { validAfter: String(NOW + 10) } }, /^not valid until/],
] as const) {
  test(`a transfer authorization with another ${name} is held`, async () => {
    const fa = await authorizationFor(STUB_OFFER, over);
    const problems = authorizationProblems(fa, { entry: STUB_OFFER, nowSeconds: NOW, marginSeconds: 30 });
    assert.equal(problems.length, 1, problems.join("\n"));
    assert.match(problems[0], expected);
  });
}

test("a transfer authorization of another scheme is held", async () => {
  const fa = { ...(await authorizationFor(STUB_OFFER)), scheme: "Permit2" };
  assert.deepEqual(authorizationProblems(fa, { entry: STUB_OFFER, nowSeconds: NOW, marginSeconds: 30 }), ["scheme is Permit2, not EIP-3009"]);
});

test("a time that doesn't parse holds the transfer instead of passing it", async () => {
  const fa = await authorizationFor(STUB_OFFER);
  const problems = authorizationProblems(fa, { entry: STUB_OFFER, nowSeconds: Number.NaN, marginSeconds: 30 });
  assert.ok(problems.some((p) => /left before it expires/.test(p)), problems.join("\n"));
  assert.ok(problems.some((p) => /not valid until/.test(p)), problems.join("\n"));
  const prehash = JSON.parse(fa.authorization.message_prehash);
  prehash.message.validBefore = "soon";
  const garbled = { ...fa, authorization: { ...fa.authorization, message_prehash: JSON.stringify(prehash) } };
  assert.match(authorizationProblems(garbled, { entry: STUB_OFFER, nowSeconds: NOW, marginSeconds: 30 }).join(), /NaNs left before it expires/);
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

test("the x402 payment carries the settlement operator's transfer and the merchant's offer verbatim", async () => {
  const fa = await authorizationFor(STUB_OFFER);
  const paymentRequired = { x402Version: 2, resource: { url: "http://stub/paid" }, accepts: [STUB_OFFER] };
  const { headers, payload } = await buildPayment(paymentRequired, STUB_OFFER, fa);
  assert.ok(headers["PAYMENT-SIGNATURE"], JSON.stringify(headers));
  const sent = payload as unknown as { accepted: AcceptEntry; payload: { signature: string; authorization: { from: string } } };
  assert.deepEqual(sent.accepted, STUB_OFFER);
  assert.equal(sent.payload.signature, fa.authorization.signature);
  assert.equal(sent.payload.authorization.from, operator.address);
});
