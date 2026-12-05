/*
 * Copyright (c) 2026 Atum Labs, Inc.
 * SPDX-License-Identifier: MIT
 */

import { Credential } from "mppx";
import type { AtumEscrowChallenge } from "@atumlabs/mppx-atum-escrow/client";

export type ChallengeSource = AtumEscrowChallenge["request"]["source"];

/** The parts of an mppx client (`Mppx.create`) an attempt uses. */
export interface PurchaseClient {
  rawFetch(input: string, init?: RequestInit): Promise<Response>;
  createCredential(response: Response): Promise<string>;
}

/**
 * The resource for one purchase. The purchase is part of the resource, the way an invoice or
 * job id already is in most merchant APIs (/invoices/4711/pdf). That is how the merchant knows
 * which purchase to name in the challenge, before any payment exists.
 */
export function resourceUrlFor(merchantUrl: string, purchaseId: string): string {
  return `${merchantUrl.replace(/\/$/, "")}/${encodeURIComponent(purchaseId)}`;
}

/**
 * One attempt at the purchase: ask for the resource, sign a credential for the challenge
 * it answers with, and resubmit. `mppx.rawFetch` bypasses mppx's own automatic 402
 * handling so the re-attempt loop in ./purchase.ts drives the pacing.
 *
 * Every attempt signs a NEW credential, because its deadlines are absolute timestamps
 * fixed when it is signed. The purchase identifier is what stays fixed, and it comes from
 * the URL.
 *
 * `prepareSource`, when given, runs before the credential that is sent, with the source the
 * challenge names (for example, to approve the source token).
 */
export function purchaseAttempt(
  mppx: PurchaseClient,
  resourceUrl: string,
  prepareSource?: (source: ChallengeSource) => Promise<void>,
): () => Promise<Response> {
  return async () => {
    const challengeResponse = await mppx.rawFetch(resourceUrl);
    if (challengeResponse.status !== 402) return challengeResponse;
    // Building the credential is where the method checks the challenge against the trusted
    // gateway and the spend cap, so a challenge it refuses stops here, before any request
    // to RPC_URL.
    let credential = await mppx.createCredential(challengeResponse);
    if (prepareSource) {
      const { challenge } = Credential.deserialize(credential);
      await prepareSource((challenge as AtumEscrowChallenge).request.source);
      // Build it again so its quote deadline starts once the approval is confirmed rather
      // than while waiting for it. Both credentials carry the same request id and Permit2
      // nonce, so the first one could never be used alongside this one. The first is still a
      // real signature: with a remote signer, expect two signing calls per attempt.
      credential = await mppx.createCredential(challengeResponse);
    }
    return mppx.rawFetch(resourceUrl, { headers: { Authorization: credential } });
  };
}
