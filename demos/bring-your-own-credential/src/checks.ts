/*
 * Copyright (c) 2026 Atum Labs, Inc.
 * SPDX-License-Identifier: MIT
 */

/**
 * The merchant's checks on a payment that carries the issuer's credential, run before the merchant
 * asks Atum to verify or settle anything. They run in order and stop at the first failure, so a
 * refused payment names exactly one check.
 */

import { getAddress, verifyMessage } from "ethers";
import {
  computeRequestHash,
  didForAccount,
  verifyEnvelope,
  verifyVCProof,
  type DeclarationRequest,
} from "@atumlabs/payment-gateway-client/signing";
import { verifyAgentSignature, type AgentSignature } from "./agent-signature.js";
import { walletLinkMessage, type AgentDirectory } from "./directory.js";
import { CREDENTIAL_TYPE, ISSUER_DID, issuerContexts, issuerResolver, type IssuedCredential } from "./issuer.js";

export type CheckName = "issuer-signature" | "not-expired" | "about-payer" | "bound-to-payment" | "agent-key-current";

export const CHECK_NAMES: readonly CheckName[] = [
  "issuer-signature",
  "not-expired",
  "about-payer",
  "bound-to-payment",
  "agent-key-current",
];

export interface CheckResult {
  check: CheckName;
  ok: boolean;
  /** Why the check failed, safe to send to the payer; absent when it passed. */
  reason?: string;
  /** The underlying error, for the merchant's own logs; never sent to the payer. */
  detail?: string;
}

/** A failed check: the reason for the payer, and the error behind it when there is one. */
type Failure = string | { reason: string; detail: string };

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** The parts of an x402 payment's request the checks read. */
export interface PresentedPaymentRequest {
  source: { asset_identifier: string; account: string };
  presentation?: unknown;
  [field: string]: unknown;
}

export interface CheckInput {
  paymentRequest: PresentedPaymentRequest;
  /** From the `Agent-Signature` header; undefined when it is missing or unreadable. */
  agentSignature: AgentSignature | undefined;
  now: Date;
  /** The presentation domain Atum's environment expects, e.g. `did:web:testnet.atum.network`. */
  domain: string;
  directory: AgentDirectory;
  /** The checks to run, in their usual order. Default: all of them. */
  only?: readonly CheckName[];
}

// The presentation is built just before the payment is sent, and a re-attempt builds a new one.
export const MAX_PROOF_AGE_MS = 5 * 60_000;

/** Runs the checks in order and returns each one run, stopping at the first that fails. */
export async function runChecks(input: CheckInput): Promise<CheckResult[]> {
  const { paymentRequest, agentSignature, now, domain, directory, only = CHECK_NAMES } = input;
  const { source, presentation } = paymentRequest;
  if (Number.isNaN(now.getTime())) throw new Error("runChecks: now is not a valid date");
  // Read inside the checks, so a malformed source fails a named check rather than escaping.
  const payer = (): string => didForAccount(source.asset_identifier.split("/")[0], source.account);
  let credential: IssuedCredential | undefined;
  let requestHash: string | undefined;

  // Each returns why it failed, or undefined when it passed.
  const checks: Record<CheckName, () => Promise<Failure | undefined>> = {
    "issuer-signature": async () => {
      const presented = (presentation as { verifiableCredential?: unknown } | undefined)?.verifiableCredential;
      if (!Array.isArray(presented)) return "the payment carries no presentation with credentials";
      const ours = presented.filter((vc) => Array.isArray(vc?.type) && vc.type.includes(CREDENTIAL_TYPE));
      if (ours.length !== 1) return `expected one ${CREDENTIAL_TYPE}, found ${ours.length}`;
      const vc = ours[0] as IssuedCredential;
      const issuer = typeof vc.issuer === "string" ? vc.issuer : (vc.issuer as { id?: unknown } | undefined)?.id;
      if (issuer !== ISSUER_DID) return `issued by ${String(issuer)}, not by ${ISSUER_DID}`;
      try {
        await verifyVCProof(vc as unknown as Record<string, unknown>, issuerResolver, {
          extraCredentialContexts: issuerContexts(),
        });
      } catch (err) {
        const code = (err as { reason?: unknown }).reason;
        const reason = typeof code === "string" && /^[A-Za-z]+$/.test(code)
          ? `the issuer's signature does not verify (${code})`
          : "the issuer's signature does not verify";
        return { reason, detail: messageOf(err) };
      }
      credential = vc;
      return undefined;
    },

    "not-expired": async () => {
      const issued = Date.parse(credential!.issuanceDate);
      const expires = Date.parse(credential!.expirationDate);
      if (Number.isNaN(issued) || Number.isNaN(expires)) return "the credential's dates are unreadable";
      if (issued > now.getTime()) return `not valid before ${credential!.issuanceDate}`;
      if (expires <= now.getTime()) return `expired at ${credential!.expirationDate}`;
      return undefined;
    },

    "about-payer": async () => {
      const subject = credential!.credentialSubject?.id;
      return subject === payer() ? undefined : `the credential is about ${String(subject)}, not the paying wallet ${payer()}`;
    },

    "bound-to-payment": async () => {
      // The request hash leaves out the presentation and signatures, so it names the payment itself.
      requestHash = await computeRequestHash(paymentRequest as unknown as DeclarationRequest);
      try {
        await verifyEnvelope(presentation as object, {
          challenge: requestHash,
          domain,
          holder: payer(),
          extraCredentialContexts: issuerContexts(),
          now,
          maxProofAgeMs: MAX_PROOF_AGE_MS,
        });
      } catch (err) {
        return { reason: "the presentation is not bound to this payment by the paying wallet", detail: messageOf(err) };
      }
      return undefined;
    },

    "agent-key-current": async () => {
      if (!agentSignature) return "the request carries no agent signature";
      const agentId = credential!.credentialSubject.agentId;
      if (agentSignature.agentId !== agentId) {
        return `signed as ${agentSignature.agentId}, but the credential names ${agentId}`;
      }
      const agent = directory.lookup(agentId);
      if (!agent) return `${agentId} is not in the directory`;
      const wallet = getAddress(source.account);
      if (agent.wallet !== wallet) return `${agentId} is controlled by ${agent.wallet}, not the paying wallet`;
      let linkedBy: string;
      try {
        linkedBy = verifyMessage(walletLinkMessage(agentId, agent.wallet), agent.walletLink);
      } catch {
        return `${agentId}'s wallet link is not a signature`;
      }
      if (linkedBy !== wallet) return `${agentId}'s wallet link was not signed by the paying wallet`;
      const key = agent.keys.get(agentSignature.keyId);
      if (!key) return `${agentSignature.keyId} is not a key of ${agentId}`;
      if (!verifyAgentSignature(agentSignature, key.publicKey, requestHash!)) {
        return `the agent signature does not cover this payment`;
      }
      if (key.status !== "current") return `${agentSignature.keyId} is ${key.status} for ${agentId}`;
      return undefined;
    },
  };

  const results: CheckResult[] = [];
  for (const check of CHECK_NAMES.filter((name) => only.includes(name))) {
    let failure: Failure | undefined;
    try {
      failure = await checks[check]();
    } catch (err) {
      failure = { reason: "the payment could not be checked", detail: messageOf(err) };
    }
    if (failure === undefined) {
      results.push({ check, ok: true });
      continue;
    }
    results.push(typeof failure === "string" ? { check, ok: false, reason: failure } : { check, ok: false, ...failure });
    break;
  }
  return results;
}
