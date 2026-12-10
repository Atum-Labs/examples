/*
 * Copyright (c) 2026 Atum Labs, Inc.
 * SPDX-License-Identifier: MIT
 */

/** Builds offline payments for the tests: a payment request, the agent's presentation and signature. */

import { randomUUID } from "node:crypto";
import { Wallet } from "ethers";
import nacl from "tweetnacl";
import {
  buildEnvelopeForAccount,
  computeRequestHash,
  didForAccount,
  signDeclaration,
  signerFromEthersWallet,
  type DeclarationRequest,
} from "@atumlabs/payment-gateway-client/signing";
import { signAgentSignature, type AgentSignature } from "./agent-signature.js";
import type { PresentedPaymentRequest } from "./checks.js";
import { AgentDirectory, walletLinkMessage } from "./directory.js";
import { atSecond, issueCredential, issuerContexts, type IssuedCredential } from "./issuer.js";
import { AGENT_ID } from "./setup.js";

export { AGENT_ID };

export const DOMAIN = "did:web:testnet.atum.network";
export const SOURCE_CHAIN = "eip155:42431";
const DAY_MS = 24 * 3600_000;

export function paymentRequestFor(account: string, requestId = `req_x402_${randomUUID()}`): PresentedPaymentRequest {
  const now = Date.now();
  return {
    version: "1.0",
    request_id: requestId,
    source: { asset_identifier: `${SOURCE_CHAIN}/erc20:0x20c0000000000000000000000000000000000000`, account },
    destination: [
      {
        asset_identifier: "eip155:84532/erc20:0x036CbD53842c5426634e7929541eC2318f3dCF7e",
        account: "0x742D35cC6634c0532925a3b844Bc9e7595F41360",
      },
    ],
    fulfillment_amount: "50000",
    quote_deadline: atSecond(now + 3_000),
    fulfillment_deadline: atSecond(now + 120_000),
    escrow_contract_address: "0x1111111111111111111111111111111111111111",
    fulfillment_verifier: { account: "0x2222222222222222222222222222222222222222", endpoint: "https://verifier.example" },
  };
}

/** A fresh wallet. createRandom alone gives an HD wallet, which the SDK signer does not accept by type. */
export const randomWallet = (): Wallet => new Wallet(Wallet.createRandom().privateKey);

export const holderOf = (wallet: Wallet): string => didForAccount(SOURCE_CHAIN, wallet.address);

export function validCredential(wallet: Wallet): Promise<IssuedCredential> {
  return issueCredential(holderOf(wallet), { agentId: AGENT_ID, expirationDate: atSecond(Date.now() + 90 * DAY_MS) });
}

/** An agent enrolled in a fresh directory, with key K1 current. */
export async function enrolledAgent(wallet: Wallet) {
  const directory = new AgentDirectory();
  const key = nacl.sign.keyPair();
  directory.enrol(AGENT_ID, wallet.address, await wallet.signMessage(walletLinkMessage(AGENT_ID, wallet.address)));
  directory.addKey(AGENT_ID, "K1", key.publicKey);
  return { directory, keyId: "K1", key };
}

export interface PresentOptions {
  /** The request hash the presentation is bound to. Defaults to the payment's own. */
  challenge?: string;
  /** The request hash the agent signs. Defaults to the payment's own. */
  agentSigned?: string;
  /** The payment's request_id, as a re-attempt of a purchase reuses it. Defaults to a fresh one. */
  requestId?: string;
}

/** Signs the payment request, attaches a presentation of `credentials`, and signs as the agent: what the agent sends. */
export async function presentPayment(
  wallet: Wallet,
  credentials: unknown[],
  agent: { keyId: string; key: nacl.SignKeyPair },
  options: PresentOptions = {},
): Promise<{ paymentRequest: PresentedPaymentRequest; agentSignature: AgentSignature; requestHash: string }> {
  const signed = (await signDeclaration(paymentRequestFor(wallet.address, options.requestId) as unknown as DeclarationRequest, signerFromEthersWallet(wallet), {
    chainId: Number(SOURCE_CHAIN.split(":")[1]),
  })) as unknown as PresentedPaymentRequest;
  const requestHash = await computeRequestHash(signed as unknown as DeclarationRequest);
  const presentation = await buildEnvelopeForAccount(SOURCE_CHAIN, wallet.address, {
    holderVCs: credentials,
    signer: signerFromEthersWallet(wallet),
    challenge: options.challenge ?? requestHash,
    domain: DOMAIN,
    extraCredentialContexts: issuerContexts(),
  });
  return {
    paymentRequest: { ...signed, presentation },
    agentSignature: signAgentSignature(AGENT_ID, agent.keyId, agent.key.secretKey, options.agentSigned ?? requestHash),
    requestHash,
  };
}
