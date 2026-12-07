/*
 * Copyright (c) 2026 Atum Labs, Inc.
 * SPDX-License-Identifier: MIT
 */

/**
 * The agent: an x402 payer. To each payment it builds, it attaches the issuer's credential in a
 * presentation bound to that payment, and it signs the request with its current agent key.
 */

import { ethers, type Wallet } from "ethers";
import { x402Client } from "@x402/fetch";
import { AtumEscrowClientScheme, atumGatewayTrust, ensureSourceApproval } from "@atumlabs/x402-atum-escrow/client";
import { wrapFetchWithAtumPayment } from "@atumlabs/x402-atum-escrow/fetch";
import {
  buildEnvelopeForAccount,
  computeRequestHash,
  signDeclaration,
  signerFromEthersWallet,
  type DeclarationRequest,
} from "@atumlabs/payment-gateway-client/signing";
import { AGENT_SIGNATURE_HEADER, encodeAgentSignature, signAgentSignature } from "./agent-signature.js";
import type { PresentedPaymentRequest } from "./checks.js";
import { issuerContexts } from "./issuer.js";
import { payPurchase, type PurchaseOptions, type PurchaseOutcome } from "./purchase.js";

export interface AgentKey {
  keyId: string;
  secretKey: Uint8Array;
}

/** What the merchant's 402 asks for. */
export interface Challenge {
  network: string;
  asset: string;
  extra: { atum: { fulfillmentAmount: string; destination: { network: string; asset: string } } };
}

/** A payment as it leaves the agent. */
export interface SentPayment {
  paymentRequest: PresentedPaymentRequest;
  requestHash: string;
  keyId: string;
}

export interface AgentOptions {
  wallet: Wallet;
  agentId: string;
  key: AgentKey;
  /** The credentials the presentation carries. */
  credentials: unknown[];
  /** The presentation domain of the Atum environment that settles, e.g. `did:web:testnet.atum.network`. */
  domain: string;
  /** The Atum gateway whose corridors the agent trusts. It never comes from the 402. */
  gatewayUrl: string;
  /** Approves the source token on this chain before paying. Unset in a stub run. */
  rpcUrl?: string;
  /** The request hash the presentation is bound to. Only the tamper runs change it. */
  challengeFor?: (paymentRequest: PresentedPaymentRequest) => Promise<string>;
  onChallenge?: (challenge: Challenge) => void;
  onSend?: (sent: SentPayment) => void;
  /** The fetch the agent sends with. Defaults to the global one. */
  fetch?: typeof fetch;
}

export interface Agent {
  /** Buys `url` under `purchaseId`, re-attempting while the payment settles. */
  buy(url: string, purchaseId: string, options?: PurchaseOptions): Promise<PurchaseOutcome>;
  /** Signs from now on with another key, as after a key rotation. */
  useKey(key: AgentKey): void;
}

const decode = <T>(header: string): T => JSON.parse(Buffer.from(header, "base64").toString("utf8")) as T;

export function createAgent(options: AgentOptions): Agent {
  const { wallet, agentId, domain } = options;
  const baseFetch = options.fetch ?? fetch;
  let key = options.key;
  const signer = signerFromEthersWallet(wallet);
  const scheme = new AtumEscrowClientScheme({
    signer: wallet,
    trust: atumGatewayTrust({ gateways: [options.gatewayUrl] }),
  });
  const client = new x402Client();
  client.register("eip155:*", scheme);

  if (options.rpcUrl) {
    const provider = new ethers.JsonRpcProvider(options.rpcUrl);
    const funded = wallet.connect(provider);
    client.onBeforePaymentCreation(async ({ paymentRequired, selectedRequirements }) => {
      // Build once and discard: building is where the scheme checks the 402 against the trusted
      // gateway, so an untrusted 402 stops here before anything is sent to the chain.
      await scheme.createPaymentPayload(paymentRequired.x402Version, selectedRequirements, {
        extensions: paymentRequired.extensions,
      });
      const chainId = BigInt(selectedRequirements.network.split(":")[1]);
      const actual = (await provider.getNetwork()).chainId;
      if (actual !== chainId) {
        throw new Error(`RPC_URL is chain ${actual}, but the payment is from ${selectedRequirements.network}`);
      }
      // Without the Permit2 approval the escrow deposit reverts, a terminal failure.
      await ensureSourceApproval({
        network: selectedRequirements.network,
        token: selectedRequirements.asset,
        owner: wallet.address,
        signer: funded,
        requiredAllowance: BigInt(selectedRequirements.amount),
      });
    });
  }

  // Runs after the scheme builds the payment and before it is sent: the payload set here is the
  // one that goes out, on every attempt.
  client.onAfterPaymentCreation(async ({ paymentPayload, selectedRequirements }) => {
    const payload = paymentPayload.payload as { paymentRequest: PresentedPaymentRequest };
    // The payer signs the request itself, so Atum can tie the presentation's holder to it.
    const signed = (await signDeclaration(payload.paymentRequest as unknown as DeclarationRequest, signer, {
      chainId: Number(selectedRequirements.network.split(":")[1]),
    })) as unknown as PresentedPaymentRequest;
    const challenge = options.challengeFor
      ? await options.challengeFor(signed)
      : await computeRequestHash(signed as unknown as DeclarationRequest);
    const presentation = await buildEnvelopeForAccount(selectedRequirements.network, signed.source.account, {
      holderVCs: options.credentials,
      signer,
      challenge,
      domain,
      extraCredentialContexts: issuerContexts(),
    });
    payload.paymentRequest = { ...signed, presentation };
  });

  // The agent signature is added to the request that carries the payment, over that payment's
  // own request hash, so it cannot be moved onto another payment.
  const signingFetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const payment = request.headers.get("payment-signature");
    if (payment) {
      const { paymentRequest } = decode<{ payload: { paymentRequest: PresentedPaymentRequest } }>(payment).payload;
      const requestHash = await computeRequestHash(paymentRequest as unknown as DeclarationRequest);
      const signature = signAgentSignature(agentId, key.keyId, key.secretKey, requestHash);
      request.headers.set(AGENT_SIGNATURE_HEADER, encodeAgentSignature(signature));
      options.onSend?.({ paymentRequest, requestHash, keyId: key.keyId });
    }
    const response = await baseFetch(request);
    const required = response.headers.get("payment-required");
    if (!payment && response.status === 402 && required) {
      options.onChallenge?.(decode<{ accepts: Challenge[] }>(required).accepts[0]);
    }
    return response;
  };
  const pay = wrapFetchWithAtumPayment(signingFetch, client);

  return {
    buy: (url, purchaseId, purchaseOptions) =>
      payPurchase(() => pay(url, {}, { paymentIdentifier: purchaseId }), purchaseOptions),
    useKey(next) {
      key = next;
    },
  };
}
