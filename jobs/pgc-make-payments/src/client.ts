/*
 * Copyright (c) 2026 Atum Labs, Inc.
 * SPDX-License-Identifier: MIT
 */

import { createSenderSigner, signPaymentRequest, assetChainId } from "@atumlabs/payment-gateway-client";
import { line } from "./display.js";
import { announceRequest, openGateway, paymentCallError, reportOutcome, run, settings, signedByWallet } from "./setup.js";

const {
  requestId,
  privateKey,
  depositor,
  destinationAccount,
  sourceAsset,
  destinationAsset,
  fulfillmentAmount,
  maxSourceAmount,
} = settings;

async function main(): Promise<void> {
  const gateway = await openGateway("Payment Gateway client");
  const { client } = gateway;

  try {
    announceRequest(gateway, "payment");

    // Corridor contract addresses come from GET /v1/defaults. Supplying them here
    // would let them drift from the gateway; the SDK fetches what we omit.
    const paymentRequest = await client.preparePaymentRequest({
      depositor,
      fulfillmentAmount,
      maxSourceAmount,
      sourceAsset,
      destinationAccount,
      destinationAsset,
      requestId,
    });

    const signer = createSenderSigner(assetChainId(sourceAsset), {
      provider: "raw",
      privateKey,
      pinnedAddress: depositor,
    });
    await signPaymentRequest(paymentRequest, signer);

    // In session mode the wallet also signs the request itself, last, so the proof covers the
    // request exactly as it is submitted. Its signer becomes part of the payment's identity at
    // the gateway, beside the request id, so resume a payment in the mode it was started in.
    const requestBody = gateway.session ? await signedByWallet(paymentRequest) : paymentRequest;
    if (gateway.session) line("🔏", `Payment request signed by ${depositor}, the session's wallet`);

    let submitted;
    try {
      submitted = await client.payments.submitPayment({ requestBody });
    } catch (error) {
      throw paymentCallError(error, "submit");
    }

    await reportOutcome(gateway, submitted);
  } finally {
    await gateway.close();
  }
}

run(main);
