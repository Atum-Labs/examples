/*
 * Copyright (c) 2026 Atum Labs, Inc.
 * SPDX-License-Identifier: MIT
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { Wallet } from "ethers";
import nacl from "tweetnacl";
import { decodeAgentSignature, encodeAgentSignature, signAgentSignature, verifyAgentSignature } from "./agent-signature.js";
import { AgentDirectory } from "./directory.js";

const HASH = "0x" + "ab".repeat(32);

test("rotate keeps the agent ID, makes the new key current and revokes the old", () => {
  const directory = new AgentDirectory();
  const wallet = Wallet.createRandom();
  directory.enrol("agent_7f3c", wallet.address.toLowerCase(), "0xlink");
  directory.addKey("agent_7f3c", "K1", nacl.sign.keyPair().publicKey);
  directory.rotate("agent_7f3c", "K2", nacl.sign.keyPair().publicKey);

  const agent = directory.lookup("agent_7f3c")!;
  assert.equal(agent.wallet, wallet.address);
  assert.equal(agent.keys.get("K1")!.status, "revoked");
  assert.equal(agent.keys.get("K2")!.status, "current");

  directory.revoke("agent_7f3c", "K2");
  assert.equal(agent.keys.get("K2")!.status, "revoked");
  assert.equal(directory.lookup("agent_0000"), undefined);
});

test("the agent signature round-trips through its header and covers one request hash", () => {
  const key = nacl.sign.keyPair();
  const signature = signAgentSignature("agent_7f3c", "K1", key.secretKey, HASH);
  const decoded = decodeAgentSignature(encodeAgentSignature(signature));
  assert.deepEqual(decoded, signature);
  assert.equal(verifyAgentSignature(decoded!, key.publicKey, HASH), true);
  assert.equal(verifyAgentSignature(decoded!, key.publicKey, "0x" + "cd".repeat(32)), false);
  assert.equal(verifyAgentSignature(decoded!, nacl.sign.keyPair().publicKey, HASH), false);
});

test("an unreadable header decodes to no signature", () => {
  assert.equal(decodeAgentSignature(undefined), undefined);
  assert.equal(decodeAgentSignature("not base64 json"), undefined);
  assert.equal(decodeAgentSignature(Buffer.from(JSON.stringify({ agentId: 1 })).toString("base64")), undefined);
});
