/*
 * Copyright (c) 2026 Atum Labs, Inc.
 * SPDX-License-Identifier: MIT
 */

import "dotenv/config";
import express from "express";
import { paymentMiddleware, x402ResourceServer } from "@x402/express";
import { HTTPFacilitatorClient } from "@x402/core/server";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import { banner, detail, formatAmount, line } from "./display.js";

// A standard x402 merchant on Base Sepolia, to pay on testnet. It is the stock @x402/express
// middleware and a public facilitator, with nothing from Atum: the point is that the payer
// can pay a merchant that has never heard of Atum. Any other x402 merchant that takes
// `exact` USDC on Base Sepolia works the same way.

const {
  PAY_TO,
  PORT = "4040",
  FACILITATOR_URL = "https://x402.org/facilitator",
  PRICE = "10000",
} = process.env;

if (!PAY_TO || !/^0x[0-9a-fA-F]{40}$/.test(PAY_TO)) {
  console.error("Error: PAY_TO is required: the address this merchant is paid at (0x-prefixed 20-byte address).");
  process.exit(1);
}

const NETWORK = "eip155:84532";
const USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";

const server = new x402ResourceServer(new HTTPFacilitatorClient({ url: FACILITATOR_URL })).register(NETWORK, new ExactEvmScheme());

const app = express();
app.use(
  paymentMiddleware(
    {
      "GET /paid": {
        accepts: {
          scheme: "exact",
          network: NETWORK,
          payTo: PAY_TO,
          // extra names the token's signing domain (Base Sepolia USDC signs as "USDC", version
          // "2"). Payers whose transfer someone else signs, like this one, need it in the 402.
          price: { amount: PRICE, asset: USDC, extra: { name: "USDC", version: "2" } },
          maxTimeoutSeconds: 600,
        },
        description: "Example premium resource",
      },
    },
    server,
  ),
);
app.get("/paid", (_req, res) => {
  res.json({ status: "fulfilled", message: "Payment received. Report delivered.", report: { id: "rpt_acme_q3_2026", pages: 14 } });
});

app.listen(Number(PORT), () => {
  banner("standard x402 merchant", "Base Sepolia");
  line("🏪", `GET http://localhost:${PORT}/paid for ${formatAmount(PRICE)} USDC, paid to ${PAY_TO}`);
  detail(`Facilitator: ${FACILITATOR_URL}`);
});
