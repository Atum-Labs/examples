/*
 * Copyright (c) 2026 Atum Labs, Inc.
 * SPDX-License-Identifier: MIT
 */

/**
 * A stand-in for an agent directory: it maps an agent ID to the wallet that controls it and to the
 * agent's signing keys, current or revoked. A key change keeps the agent ID, so a business that
 * knows the agent by its ID still recognises it after the key rotates. The directory only stores
 * what it is told; the merchant verifies the wallet's link and the key itself.
 */

import { getAddress } from "ethers";

export type KeyStatus = "current" | "revoked";

export interface AgentKey {
  publicKey: Uint8Array;
  status: KeyStatus;
}

export interface AgentRecord {
  agentId: string;
  /** Checksummed address of the wallet that controls the agent. */
  wallet: string;
  /** The wallet's EIP-191 signature over {@link walletLinkMessage}. */
  walletLink: string;
  keys: Map<string, AgentKey>;
}

/** What the wallet signs to say the agent ID is its own. */
export function walletLinkMessage(agentId: string, wallet: string): string {
  return `${agentId} is controlled by ${getAddress(wallet)}`;
}

export class AgentDirectory {
  private readonly agents = new Map<string, AgentRecord>();

  enrol(agentId: string, wallet: string, walletLink: string): void {
    if (this.agents.has(agentId)) throw new Error(`${agentId} is already enrolled`);
    this.agents.set(agentId, { agentId, wallet: getAddress(wallet), walletLink, keys: new Map() });
  }

  addKey(agentId: string, keyId: string, publicKey: Uint8Array): void {
    const agent = this.record(agentId);
    if (agent.keys.has(keyId)) throw new Error(`${agentId} already has a key ${keyId}`);
    agent.keys.set(keyId, { publicKey, status: "current" });
  }

  /** Adds `newKeyId` as the agent's current key and revokes every other key. */
  rotate(agentId: string, newKeyId: string, publicKey: Uint8Array): void {
    const agent = this.record(agentId);
    for (const key of agent.keys.values()) key.status = "revoked";
    this.addKey(agentId, newKeyId, publicKey);
  }

  revoke(agentId: string, keyId: string): void {
    const key = this.record(agentId).keys.get(keyId);
    if (!key) throw new Error(`${agentId} has no key ${keyId}`);
    key.status = "revoked";
  }

  lookup(agentId: string): AgentRecord | undefined {
    return this.agents.get(agentId);
  }

  private record(agentId: string): AgentRecord {
    const agent = this.agents.get(agentId);
    if (!agent) throw new Error(`${agentId} is not enrolled`);
    return agent;
  }
}
