/*
 * Copyright (c) 2026 Atum Labs, Inc.
 * SPDX-License-Identifier: MIT
 */

/** What `npm start` and `npm run tamper` share: the run's settings and the merchant they pay. */

import { Wallet } from "ethers";
import nacl from "tweetnacl";
import type { AgentKey } from "./agent.js";
import { AgentDirectory, walletLinkMessage } from "./directory.js";
import {
  STUB_CORRIDOR,
  corridorFromGateway,
  httpFacilitator,
  startMerchant,
  stubFacilitator,
  type MerchantOptions,
  type RunningMerchant,
} from "./merchant.js";

export const AGENT_ID = "agent_7f3c";

const DEFAULT_GATEWAY_URL = "https://payment-gw.production-testnet.atum.xyz";
const DEFAULT_DOMAIN = "did:web:testnet.atum.network";
const DEFAULT_RPC_URL = "https://rpc.moderato.tempo.xyz";
const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

export interface Settings {
  /** A real run settles through Atum; a stub run settles in-process and moves nothing. */
  real: boolean;
  wallet: Wallet;
  /** The gateway the agent trusts and the merchant settles through. In a stub run, the merchant itself. */
  gatewayUrl?: string;
  rpcUrl?: string;
  domain: string;
  destAddress: string;
  stubPendingAttempts: number;
}

/** Reads the run's settings. An empty variable counts as unset. */
export function settingsFromEnv(env: NodeJS.ProcessEnv = process.env): Settings {
  const real = Boolean(env.PRIVATE_KEY);
  if (env.RUN_REAL_E2E === "1" && !real) throw new Error("RUN_REAL_E2E=1 needs PRIVATE_KEY: a real run pays from that wallet");
  if (real && !ADDRESS_RE.test(env.DEST_ADDRESS ?? "")) {
    throw new Error("a real run needs DEST_ADDRESS: the merchant's receiving address on the destination chain");
  }
  const stubPendingAttempts = Number(env.STUB_PENDING_ATTEMPTS || 0);
  if (!Number.isInteger(stubPendingAttempts) || stubPendingAttempts < 0) {
    throw new Error("STUB_PENDING_ATTEMPTS must be a whole number, 0 or more");
  }
  return {
    real,
    // A stub run signs offline, so a throwaway key does.
    wallet: real ? new Wallet(env.PRIVATE_KEY!) : new Wallet(Wallet.createRandom().privateKey),
    gatewayUrl: real ? env.GATEWAY_URL || DEFAULT_GATEWAY_URL : undefined,
    rpcUrl: real ? env.RPC_URL || DEFAULT_RPC_URL : undefined,
    domain: env.PRESENTATION_DOMAIN || DEFAULT_DOMAIN,
    destAddress: real ? env.DEST_ADDRESS! : "0x000000000000000000000000000000000000dEaD",
    stubPendingAttempts,
  };
}

/** Starts the merchant: settling through Atum in a real run, in-process in a stub run. */
export async function startMerchantFor(
  settings: Settings,
  directory: AgentDirectory,
  onChecked?: MerchantOptions["onChecked"],
): Promise<RunningMerchant> {
  const base = {
    destAddress: settings.destAddress,
    directory,
    domain: settings.domain,
    onChecked,
  };
  if (!settings.real) {
    return startMerchant({
      ...base,
      contracts: STUB_CORRIDOR,
      facilitator: stubFacilitator({ pendingAttempts: settings.stubPendingAttempts }),
      serveStubDefaults: true,
    });
  }
  return startMerchant({
    ...base,
    contracts: await corridorFromGateway(settings.gatewayUrl!),
    facilitator: httpFacilitator(`${settings.gatewayUrl}/x402/v1`),
  });
}

/** Enrols the agent: the wallet signs that the agent ID is its own, and `keyId` becomes its current key. */
export async function enrolAgent(directory: AgentDirectory, wallet: Wallet, keyId: string): Promise<AgentKey> {
  const key = nacl.sign.keyPair();
  directory.enrol(AGENT_ID, wallet.address, await wallet.signMessage(walletLinkMessage(AGENT_ID, wallet.address)));
  directory.addKey(AGENT_ID, keyId, key.publicKey);
  return { keyId, secretKey: key.secretKey };
}

/** Where the agent's 402 lookup and trust check go: the merchant itself in a stub run. */
export const trustedGateway = (settings: Settings, merchant: RunningMerchant): string => settings.gatewayUrl ?? merchant.url;
