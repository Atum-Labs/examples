/*
 * Copyright (c) 2026 Atum Labs, Inc.
 * SPDX-License-Identifier: MIT
 */

import { createSenderSigner, signPaymentRequest, assetChainId } from "@atumlabs/payment-gateway-client";
import { announceRequest, openGateway, paymentCallError, reportOutcome, run, settings } from "./setup.js";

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

    let submitted;
    try {
      submitted = await client.payments.submitPayment({ requestBody: paymentRequest });
    } catch (error) {
      throw paymentCallError(error, "submit");
    }

    await reportOutcome(gateway, submitted);
  } finally {
    await gateway.close();
  }
}

run(main);
