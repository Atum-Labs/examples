/*
 * Copyright (c) 2026 Atum Labs, Inc.
 * SPDX-License-Identifier: MIT
 */

/**
 * The tamper modes: each one breaks a single thing about an otherwise valid payment, and the
 * merchant must refuse it at exactly the check that covers that thing, before calling Atum.
 */

import { randomBytes } from "node:crypto";
import type { Wallet } from "ethers";
import nacl from "tweetnacl";
import { computeRequestHash, didForAccount, type DeclarationRequest } from "@atumlabs/payment-gateway-client/signing";
import { createAgent, type AgentKey, type AgentOptions } from "./agent.js";
import type { CheckName, PresentedPaymentRequest } from "./checks.js";
import type { AgentDirectory } from "./directory.js";
import { atSecond, issueCredential } from "./issuer.js";
import { DATASET_PATH, SOURCE_NETWORK, type Refusal, type RunningMerchant } from "./merchant.js";
import { AGENT_ID } from "./setup.js";

export const TAMPER_MODES = [
  "changed-claim",
  "wrong-issuer-key",
  "expired",
  "other-subject",
  "other-payment",
  "revoked-key",
] as const;
export type TamperMode = (typeof TAMPER_MODES)[number];

const DAY_MS = 24 * 3600_000;

interface Tamper {
  what: string;
  refusedAt: CheckName;
  /** How the agent is set up for this mode; the rest of the payment stays valid. */
  agent: (ctx: TamperContext) => Promise<Pick<AgentOptions, "credentials" | "key" | "challengeFor">>;
}

export interface TamperContext {
  wallet: Wallet;
  directory: AgentDirectory;
  /** The agent's current key, enrolled in `directory`. */
  key: AgentKey;
}

const payerOf = (wallet: Wallet): string => didForAccount(SOURCE_NETWORK, wallet.address);
const validFor = (subject: string) => issueCredential(subject, { agentId: AGENT_ID, expirationDate: atSecond(Date.now() + 90 * DAY_MS) });

export const TAMPERS: Record<TamperMode, Tamper> = {
  "changed-claim": {
    what: "the agent ID in the signed credential is changed",
    refusedAt: "issuer-signature",
    agent: async ({ wallet, key }) => {
      const vc = await validFor(payerOf(wallet));
      return { key, credentials: [{ ...vc, credentialSubject: { ...vc.credentialSubject, agentId: "agent_0000" } }] };
    },
  },
  "wrong-issuer-key": {
    what: "the credential is signed with a key the issuer does not publish",
    refusedAt: "issuer-signature",
    agent: async ({ wallet, key }) => ({
      key,
      credentials: [
        await issueCredential(
          payerOf(wallet),
          { agentId: AGENT_ID, expirationDate: atSecond(Date.now() + 90 * DAY_MS) },
          { secretKey: nacl.sign.keyPair().secretKey },
        ),
      ],
    }),
  },
  expired: {
    what: "the credential expired yesterday",
    refusedAt: "not-expired",
    agent: async ({ wallet, key }) => ({
      key,
      credentials: [
        await issueCredential(payerOf(wallet), {
          agentId: AGENT_ID,
          issuanceDate: atSecond(Date.now() - 30 * DAY_MS),
          expirationDate: atSecond(Date.now() - DAY_MS),
        }),
      ],
    }),
  },
  "other-subject": {
    what: "the credential is about another wallet",
    refusedAt: "about-payer",
    agent: async ({ key }) => ({ key, credentials: [await validFor(didForAccount(SOURCE_NETWORK, `0x${randomBytes(20).toString("hex")}`))] }),
  },
  "other-payment": {
    what: "the presentation is bound to another payment",
    refusedAt: "bound-to-payment",
    agent: async ({ wallet, key }) => ({
      key,
      credentials: [await validFor(payerOf(wallet))],
      challengeFor: (paymentRequest: PresentedPaymentRequest) =>
        computeRequestHash({ ...paymentRequest, request_id: `req_x402_${randomBytes(32).toString("hex")}` } as unknown as DeclarationRequest),
    }),
  },
  "revoked-key": {
    what: "the agent signs with a key its directory lists as revoked",
    refusedAt: "agent-key-current",
    agent: async ({ wallet, directory }) => {
      const revoked = nacl.sign.keyPair();
      const keyId = "K0";
      directory.addKey(AGENT_ID, keyId, revoked.publicKey);
      directory.revoke(AGENT_ID, keyId);
      return { key: { keyId, secretKey: revoked.secretKey }, credentials: [await validFor(payerOf(wallet))] };
    },
  },
};

export interface TamperOutcome {
  mode: TamperMode;
  status: number;
  refusal: Partial<Refusal>;
  /** Facilitator calls the merchant made for this payment: zero when its checks refused it. */
  facilitatorCalls: number;
  /** Refused with 403 at exactly the expected check, and nothing sent to Atum. */
  asExpected: boolean;
}

/** Pays the merchant once with the tampered payment and reports how it was refused. */
export async function runTamper(
  mode: TamperMode,
  ctx: TamperContext & { merchant: RunningMerchant; domain: string; gatewayUrl: string },
): Promise<TamperOutcome> {
  const tamper = TAMPERS[mode];
  const agent = createAgent({
    wallet: ctx.wallet,
    agentId: AGENT_ID,
    domain: ctx.domain,
    gatewayUrl: ctx.gatewayUrl,
    ...(await tamper.agent(ctx)),
  });
  const before = ctx.merchant.calls.verify + ctx.merchant.calls.settle;
  const { response } = await agent.buy(`${ctx.merchant.url}${DATASET_PATH}`, `tamper_${mode}_${randomBytes(6).toString("hex")}`, {
    maxAttempts: 1,
  });
  const refusal = (await response.json().catch(() => ({}))) as Partial<Refusal>;
  const facilitatorCalls = ctx.merchant.calls.verify + ctx.merchant.calls.settle - before;
  return {
    mode,
    status: response.status,
    refusal,
    facilitatorCalls,
    asExpected: response.status === 403 && refusal.check === tamper.refusedAt && facilitatorCalls === 0,
  };
}
