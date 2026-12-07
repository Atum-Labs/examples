/*
 * Copyright (c) 2026 Atum Labs, Inc.
 * SPDX-License-Identifier: MIT
 */

/**
 * The third-party issuer: it vouches that a wallet belongs to a verified cardholder and names the
 * agent acting for it. A real issuer signs with a key it publishes in its DID document; this one
 * generates a key per run, keeps it in memory, and hands the merchant that public key directly.
 */

import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import bs58 from "bs58";
import jsonld from "jsonld";
import nacl from "tweetnacl";
import type { IssuerKeyResolver } from "@atumlabs/payment-gateway-client/signing";

export const ISSUER_DID = "did:web:card-network.example";
// Only a name: nothing fetches it. The merchant and Atum read the context from their own copy.
export const ISSUER_CONTEXT_URL = "https://card-network.example/credentials/v1";
export const CREDENTIAL_TYPE = "VerifiedCardholderCredential";

const ISSUER_KEY_ID = `${ISSUER_DID}#key-1`;
const W3C_CREDENTIALS_V1_URL = "https://www.w3.org/2018/credentials/v1";
const ED25519_2020_V1_URL = "https://w3id.org/security/suites/ed25519-2020/v1";

const readContext = (path: string): Record<string, unknown> =>
  JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8")) as Record<string, unknown>;

const ISSUER_CONTEXT = readContext("../context.jsonld");
const CONTEXTS: Record<string, Record<string, unknown>> = {
  [W3C_CREDENTIALS_V1_URL]: readContext("../contexts/credentials-v1.jsonld"),
  [ED25519_2020_V1_URL]: readContext("../contexts/ed25519-2020-v1.jsonld"),
  [ISSUER_CONTEXT_URL]: ISSUER_CONTEXT,
};

const issuerKey = nacl.sign.keyPair();

export interface CredentialClaims {
  agentId: string;
  /** Whole seconds, e.g. `2027-03-01T00:00:00Z`. */
  expirationDate: string;
  /** Whole seconds. Defaults to a minute before now. */
  issuanceDate?: string;
}

export interface IssueOptions {
  /** Sign with another key than the issuer's. Only the tamper runs use it. */
  secretKey?: Uint8Array;
}

export interface IssuedCredential {
  "@context": string[];
  id: string;
  type: string[];
  issuer: string;
  issuanceDate: string;
  expirationDate: string;
  credentialSubject: { id: string; cardholderVerified: boolean; agentId: string };
  proof: Record<string, unknown>;
}

/** The issuer's context, to pass as `extraCredentialContexts` wherever its credential is signed into or checked. */
export function issuerContexts(): Record<string, unknown> {
  return { [ISSUER_CONTEXT_URL]: structuredClone(ISSUER_CONTEXT) };
}

/** The issuer's published keys, as the merchant resolves them. */
export const issuerResolver: IssuerKeyResolver = {
  async resolve(did) {
    if (did !== ISSUER_DID) throw new Error(`no DID document for ${did}`);
    return [
      {
        id: ISSUER_KEY_ID,
        type: "JsonWebKey2020",
        publicKeyJwk: { kty: "OKP", crv: "Ed25519", x: Buffer.from(issuerKey.publicKey).toString("base64url") },
      },
    ];
  },
};

export const atSecond = (ms: number): string => new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(".000Z", "Z");

/** Issues a credential about `subject` (a did:pkh), signed with the issuer's key. */
export async function issueCredential(
  subject: string,
  claims: CredentialClaims,
  options: IssueOptions = {},
): Promise<IssuedCredential> {
  const now = Date.now();
  const body = {
    "@context": [W3C_CREDENTIALS_V1_URL, ISSUER_CONTEXT_URL],
    id: `urn:uuid:${randomUUID()}`,
    type: ["VerifiableCredential", CREDENTIAL_TYPE],
    issuer: ISSUER_DID,
    issuanceDate: claims.issuanceDate ?? atSecond(now - 60_000),
    expirationDate: claims.expirationDate,
    credentialSubject: { id: subject, cardholderVerified: true, agentId: claims.agentId },
  };
  const proofOptions = {
    "@context": ED25519_2020_V1_URL,
    type: "Ed25519Signature2020",
    created: atSecond(now - 60_000),
    verificationMethod: ISSUER_KEY_ID,
    proofPurpose: "assertionMethod",
  };
  // Ed25519Signature2020: sign sha256(canonical proof options) ‖ sha256(canonical credential).
  const signingInput = Buffer.concat([sha256(await canonicalize(proofOptions)), sha256(await canonicalize(body))]);
  const signature = nacl.sign.detached(signingInput, options.secretKey ?? issuerKey.secretKey);
  return { ...body, proof: { ...proofOptions, proofValue: `z${bs58.encode(signature)}` } };
}

function sha256(text: string): Buffer {
  return createHash("sha256").update(text).digest();
}

async function canonicalize(doc: object): Promise<string> {
  return jsonld.canonize(doc, {
    algorithm: "URDNA2015",
    format: "application/n-quads",
    // Refuse a claim the contexts do not define, rather than silently leaving it unsigned.
    safe: true,
    documentLoader: async (url: string) => {
      const document = CONTEXTS[url];
      if (!document) throw new Error(`context ${url} is not bundled with the issuer`);
      return { contextUrl: undefined, document, documentUrl: url };
    },
  } as jsonld.Options.Normalize);
}
