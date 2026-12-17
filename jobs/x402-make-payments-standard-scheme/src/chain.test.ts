/*
 * Copyright (c) 2026 Atum Labs, Inc.
 * SPDX-License-Identifier: MIT
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createPublicClient, http, type PublicClient } from "viem";
import { Wallet, TypedDataEncoder, getAddress, hexlify, randomBytes } from "ethers";
import { stockVerifier } from "./chain.js";
import { buildPayment, type FulfillmentAuthorization } from "./authorization.js";
import { STUB_OFFER } from "./stub.js";

// Over a real http transport, so viem maps the RPC's answers as it does against a node. A raw custom
// transport would skip that mapping, and with it the line between a revert and a failing RPC.

/**
 * An RPC that fails every call, or only calls to `method`. The others answer as for a deployed
 * token and a payer with no code.
 */
async function failingRpc(method?: string): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c: Buffer) => (raw += c.toString()));
    req.on("end", () => {
      type Call = { id: number; method: string; params: unknown[] };
      const body = JSON.parse(raw) as Call | Call[];
      const answer = (call: Call) =>
        method && call.method !== method
          ? { jsonrpc: "2.0", id: call.id, result: call.method === "eth_getCode" && getAddress(call.params[0] as string) === getAddress(STUB_OFFER.asset) ? "0x6080" : "0x" }
          : { jsonrpc: "2.0", id: call.id, error: { code: -32603, message: "upstream unavailable" } };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(Array.isArray(body) ? body.map(answer) : answer(body)));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function signedPayment() {
  const operator = Wallet.createRandom();
  const domain = { name: "USDC", version: "2", chainId: 84532, verifyingContract: getAddress(STUB_OFFER.asset) };
  const types = {
    TransferWithAuthorization: [
      { name: "from", type: "address" },
      { name: "to", type: "address" },
      { name: "value", type: "uint256" },
      { name: "validAfter", type: "uint256" },
      { name: "validBefore", type: "uint256" },
      { name: "nonce", type: "bytes32" },
    ],
  };
  const message = {
    from: operator.address,
    to: getAddress(STUB_OFFER.payTo),
    value: STUB_OFFER.amount,
    validAfter: "0",
    validBefore: String(Math.floor(Date.now() / 1000) + 300),
    nonce: hexlify(randomBytes(32)),
  };
  const fa: FulfillmentAuthorization = {
    scheme: "EIP-3009",
    authorization: {
      message: TypedDataEncoder.hash(domain, types, message),
      message_prehash: JSON.stringify({ domain, types, primaryType: "TransferWithAuthorization", message }),
      signature: await operator.signTypedData(domain, types, message),
    },
  };
  const { payload } = await buildPayment({ x402Version: 2, resource: { url: "http://stub/paid" }, accepts: [STUB_OFFER] }, STUB_OFFER, fa);
  return payload;
}

test("the verify throws when the RPC fails, instead of answering that the merchant would refuse", async () => {
  const rpc = await failingRpc();
  try {
    const client = createPublicClient({ transport: http(rpc.url, { retryCount: 0 }) }) as PublicClient;
    const verify = stockVerifier(client, STUB_OFFER.network);
    await assert.rejects(verify(await signedPayment(), STUB_OFFER), /the RPC could not answer the verify/);
  } finally {
    await rpc.close();
  }
});

test("the verify throws when only the contract reads fail", async () => {
  const rpc = await failingRpc("eth_call");
  try {
    const client = createPublicClient({ transport: http(rpc.url, { retryCount: 0 }) }) as PublicClient;
    const verify = stockVerifier(client, STUB_OFFER.network);
    await assert.rejects(verify(await signedPayment(), STUB_OFFER), /the RPC could not answer the verify/);
  } finally {
    await rpc.close();
  }
});
