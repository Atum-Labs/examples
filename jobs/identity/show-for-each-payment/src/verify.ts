/*
 * Copyright (c) 2026 Atum Labs, Inc.
 * SPDX-License-Identifier: MIT
 */

import type { PaymentRequest } from "@atumlabs/payment-gateway-client";
import {
  computeRequestHash,
  verifyDeclaration,
  type SignedDeclaration,
} from "@atumlabs/payment-gateway-client/signing";
import { checkCredentials, checkEnvironment, type Check, type CredentialCheckId, type CredentialExpectations } from "./checks.js";

// The checks the stub gateway runs on a payment's presentation, in the order a reader should
// meet them. They mirror what the real gateway checks on POST /v1/payments: the ones about the
// payment are here, the ones about the credentials are shared with show-for-session.

export type CheckId =
  | "attached"
  | "document-signed"
  | "holder-signed-payment"
  | "holder-pays"
  | "this-payment"
  | "this-environment"
  | CredentialCheckId;

export interface Expectations extends CredentialExpectations {
  /** The environment this gateway serves; a presentation must name exactly this. */
  domain: string;
}

interface Presentation {
  holder?: string;
  verifiableCredential?: unknown[];
  proof?: { challenge?: string; domain?: string };
}

/** Runs every check that applies and reports each one; a missing presentation stops at the first. */
export async function checkPresentation(body: Record<string, unknown>, expect: Expectations): Promise<Check<CheckId>[]> {
  const { presentation: raw, ...document } = body;
  const presentation = raw as Presentation | undefined;

  if (!presentation || typeof presentation !== "object") {
    return [{ id: "attached", label: "A presentation travels with the payment", passed: false, detail: "none attached" }];
  }

  const checks: Check<CheckId>[] = [{ id: "attached", label: "A presentation travels with the payment", passed: true }];
  const holder = (presentation.holder ?? "").toLowerCase();

  // The holder is only meaningful if it is the account that signed the payment document.
  let signer: string | undefined;
  try {
    const verified = await verifyDeclaration(document as unknown as SignedDeclaration);
    signer = verified.signer.did.toLowerCase();
    checks.push({ id: "document-signed", label: "The payment document is signed", passed: true, detail: signer });
  } catch (error) {
    checks.push({
      id: "document-signed",
      label: "The payment document is signed",
      passed: false,
      detail: (error as Error).message,
    });
  }

  checks.push({
    id: "holder-signed-payment",
    label: "The presentation's holder is the account that signed the payment",
    passed: signer !== undefined && holder === signer,
    detail: signer !== undefined && holder !== signer ? `holder ${holder}, payment signed by ${signer}` : undefined,
  });

  // The gateway's default: the holder is the wallet the funds come from. A business paying from
  // its customer's wallet is a different case, with a credential about that wallet.
  const source = (document as unknown as PaymentRequest).source;
  const sourceAccount = source?.account?.toLowerCase() ?? "";
  checks.push({
    id: "holder-pays",
    label: "That account is the wallet the funds come from",
    passed: holder.endsWith(`:${sourceAccount}`) && sourceAccount !== "",
    detail: holder.endsWith(`:${sourceAccount}`) ? undefined : `funds come from ${source?.account ?? "(none)"}`,
  });

  const requestHash = await computeRequestHash(document as unknown as PaymentRequest);
  checks.push({
    id: "this-payment",
    label: "It names this payment",
    passed: presentation.proof?.challenge === requestHash,
    detail:
      presentation.proof?.challenge === requestHash
        ? undefined
        : `names ${short(presentation.proof?.challenge)}, this payment is ${short(requestHash)}`,
  });

  checks.push(checkEnvironment(presentation.proof?.domain, expect.domain));
  checks.push(...checkCredentials(presentation.verifiableCredential ?? [], holder, expect));
  return checks;
}

function short(value: string | undefined): string {
  return value ? `${value.slice(0, 10)}…` : "(nothing)";
}
