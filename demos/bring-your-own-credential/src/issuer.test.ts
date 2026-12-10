/*
 * Copyright (c) 2026 Atum Labs, Inc.
 * SPDX-License-Identifier: MIT
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import nacl from "tweetnacl";
import { verifyVCProof, VPVCProofError } from "@atumlabs/payment-gateway-client/signing";
import { ISSUER_CONTEXT_URL, issueCredential, issuerContexts, issuerResolver } from "./issuer.js";

const SUBJECT = "did:pkh:eip155:42431:0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const claims = { agentId: "agent_7f3c", expirationDate: "2027-03-01T00:00:00Z" };
const options = { extraCredentialContexts: issuerContexts() };

async function refusal(vc: object): Promise<string> {
  try {
    await verifyVCProof(vc as Record<string, unknown>, issuerResolver, options);
  } catch (err) {
    assert.ok(err instanceof VPVCProofError, `not a refused proof: ${(err as Error).message}`);
    return err.reason;
  }
  return "accepted";
}

test("the issuer's credential verifies with the SDK checker", async () => {
  const vc = await issueCredential(SUBJECT, claims);
  await verifyVCProof(vc as unknown as Record<string, unknown>, issuerResolver, options);
  assert.equal(vc.proof.type, "Ed25519Signature2020");
  assert.match(vc.issuanceDate, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  assert.deepEqual(Object.keys(vc).sort(), [
    "@context",
    "credentialSubject",
    "expirationDate",
    "id",
    "issuanceDate",
    "issuer",
    "proof",
    "type",
  ]);
});

test("a changed claim breaks the issuer's signature", async () => {
  const vc = await issueCredential(SUBJECT, claims);
  const changed = { ...vc, credentialSubject: { ...vc.credentialSubject, agentId: "agent_0000" } };
  assert.equal(await refusal(changed), "signatureInvalid");
});

test("a credential signed with another key is refused", async () => {
  const vc = await issueCredential(SUBJECT, claims, { secretKey: nacl.sign.keyPair().secretKey });
  assert.equal(await refusal(vc), "signatureInvalid");
});

test("the issuer signs and the checker reads the same context file", async () => {
  const file = JSON.parse(readFileSync(new URL("../context.jsonld", import.meta.url), "utf8"));
  assert.deepEqual(issuerContexts(), { [ISSUER_CONTEXT_URL]: file });
  const vc = await issueCredential(SUBJECT, claims);
  assert.deepEqual(vc["@context"], ["https://www.w3.org/2018/credentials/v1", ISSUER_CONTEXT_URL]);
});
