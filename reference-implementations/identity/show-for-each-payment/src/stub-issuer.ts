/*
 * Copyright (c) 2026 Atum Labs, Inc.
 * SPDX-License-Identifier: MIT
 */

// Stand-in issuers for a stub run. In a real integration you do not mint a Known to Atum
// credential: Atum issues it to your wallet during onboarding, and you load the JSON it gave you.
//
// The credentials are shaped like the ones Atum issues but carry no issuer signature. The stub
// services check the issuer by name against their trust list; the real services also verify the
// issuer's signature against the issuer's published key.

/** The issuer the stub services trust, standing in for Atum. */
export const STUB_ATUM_ISSUER = "did:web:atum.stub.invalid";

/** An issuer the stub services have never heard of. */
export const STUB_UNTRUSTED_ISSUER = "did:web:someone-else.stub.invalid";

const DAY_MS = 24 * 60 * 60 * 1000;

export interface IssueOptions {
  /** Who signs the credential. Defaults to the trusted stand-in for Atum. */
  issuer?: string;
  /** When the credential stops being valid. Defaults to a day from now. */
  expiresAt?: Date;
  /** The credential's own type. Defaults to Known to Atum; set it to issue some other kind. */
  type?: string;
}

/**
 * A Known to Atum credential saying the wallet `address` on `chainId` is a payment provider.
 * The subject is the wallet itself, so the address is the durable part and this is a fact about it.
 */
export function issueKnownToAtum(
  chainId: string,
  address: string,
  options: IssueOptions = {},
): Record<string, unknown> {
  const issuer = options.issuer ?? STUB_ATUM_ISSUER;
  const expiresAt = options.expiresAt ?? new Date(Date.now() + DAY_MS);
  const issuedAt = new Date(Math.min(Date.now(), expiresAt.getTime() - DAY_MS));
  return {
    "@context": [
      "https://www.w3.org/2018/credentials/v1",
      "https://schemas.atum.xyz/credentials/known-to-atum/v1",
    ],
    id: `urn:uuid:${crypto.randomUUID()}`,
    type: ["VerifiableCredential", options.type ?? "KnownToAtumVerifiableCredential"],
    issuer,
    issuanceDate: issuedAt.toISOString(),
    expirationDate: expiresAt.toISOString(),
    credentialSubject: { id: `did:pkh:${chainId}:${address.toLowerCase()}`, role: "psp" },
    proof: {
      type: "EcdsaSecp256k1RecoverySignature2020",
      created: issuedAt.toISOString(),
      verificationMethod: `${issuer}#issuer-key-1`,
      proofPurpose: "assertionMethod",
    },
  };
}
