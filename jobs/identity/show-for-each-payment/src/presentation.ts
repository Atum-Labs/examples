/*
 * Copyright (c) 2026 Atum Labs, Inc.
 * SPDX-License-Identifier: MIT
 */

import type { ethers } from "ethers";
import type { PaymentRequest } from "@atumlabs/payment-gateway-client";
import {
  buildEnvelopeForAccount,
  computeRequestHash,
  signDeclaration,
  signerFromEthersWallet,
  type SignedDeclaration,
  type SignedPaymentRequestEnvelope,
} from "@atumlabs/payment-gateway-client/signing";

// A payment carries up to three signatures, and only the presentation says who is paying:
//
//   sender_auth   (signPaymentRequest)  lets the escrow take the funds
//   proof         (signDeclaration)     attests the payment document
//   presentation  (buildEnvelope)       carries credentials about the account that signed both
//
// The gateway checks that the presentation names this payment (its content hash) and this
// environment, and that its holder is the account that signed the document. Sign all three
// with the same wallet.

export interface PresentOptions {
  /** The payment request, already authorized with signPaymentRequest. */
  request: PaymentRequest;
  /** The wallet that signed the request. It signs the document and the presentation too. */
  wallet: ethers.Wallet | ethers.HDNodeWallet;
  /** The CAIP-2 chain the payment is funded on, e.g. `eip155:84532`. The holder is an account there. */
  chainId: string;
  /** Credentials about that wallet, e.g. the Known to Atum credential Atum issued to it. */
  credentials: unknown[];
  /**
   * The environment the gateway expects, e.g. `did:web:devnet.atum.network`. It is compared
   * exactly, and it is not derived from the gateway URL.
   */
  domain: string;
}

/** A payment request with its document proof and the presentation that travels with it. */
export type PresentedPayment = SignedDeclaration & { presentation?: SignedPaymentRequestEnvelope };

/** Signs the payment document, then the presentation that names it. */
export async function presentCredentials(options: PresentOptions): Promise<PresentedPayment> {
  const { request, wallet, chainId, credentials, domain } = options;
  const signer = signerFromEthersWallet(wallet);

  const document = await signDeclaration(request, signer, { chainId: evmChainNumber(chainId) });

  // The request's content hash. Signatures are not part of it, so it is the same value the
  // gateway recomputes from what it receives.
  const challenge = await computeRequestHash(document);

  const presentation = await buildEnvelopeForAccount(chainId, wallet.address.toLowerCase(), {
    holderVCs: credentials,
    signer,
    challenge,
    domain,
  });

  return { ...document, presentation };
}

function evmChainNumber(chainId: string): number {
  const [namespace, reference] = chainId.split(":");
  if (namespace !== "eip155" || !/^[0-9]+$/.test(reference ?? "")) {
    throw new Error(`presentations are signed with an EVM key; ${chainId} is not an eip155 chain`);
  }
  return Number(reference);
}
