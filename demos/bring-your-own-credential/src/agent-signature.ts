/*
 * Copyright (c) 2026 Atum Labs, Inc.
 * SPDX-License-Identifier: MIT
 */

/**
 * The agent's own signature, sent in the `Agent-Signature` header. It covers the request hash of
 * the payment it travels with, so it cannot be moved onto another payment.
 */

import nacl from "tweetnacl";

export const AGENT_SIGNATURE_HEADER = "Agent-Signature";

export interface AgentSignature {
  agentId: string;
  keyId: string;
  /** Base64 Ed25519 signature over {@link agentSignedMessage}. */
  signature: string;
}

export function agentSignedMessage(requestHash: string): Uint8Array {
  return new TextEncoder().encode(`agent-signature:v1:${requestHash}`);
}

export function signAgentSignature(
  agentId: string,
  keyId: string,
  secretKey: Uint8Array,
  requestHash: string,
): AgentSignature {
  const signature = nacl.sign.detached(agentSignedMessage(requestHash), secretKey);
  return { agentId, keyId, signature: Buffer.from(signature).toString("base64") };
}

export function verifyAgentSignature(signature: AgentSignature, publicKey: Uint8Array, requestHash: string): boolean {
  const bytes = Buffer.from(signature.signature, "base64");
  if (bytes.length !== nacl.sign.signatureLength) return false;
  return nacl.sign.detached.verify(agentSignedMessage(requestHash), bytes, publicKey);
}

export function encodeAgentSignature(signature: AgentSignature): string {
  return Buffer.from(JSON.stringify(signature)).toString("base64");
}

/** Returns the header's signature, or undefined when it is missing or not one. */
export function decodeAgentSignature(header: string | undefined): AgentSignature | undefined {
  if (!header) return undefined;
  try {
    const value = JSON.parse(Buffer.from(header, "base64").toString("utf8")) as Record<string, unknown>;
    const { agentId, keyId, signature } = value;
    if (typeof agentId !== "string" || typeof keyId !== "string" || typeof signature !== "string") return undefined;
    return { agentId, keyId, signature };
  } catch {
    return undefined;
  }
}
