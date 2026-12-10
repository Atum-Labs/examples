/*
 * Copyright (c) 2026 Atum Labs, Inc.
 * SPDX-License-Identifier: MIT
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import nacl from "tweetnacl";
import { CHECK_NAMES, runChecks, type CheckName, type CheckResult } from "./checks.js";
import { AgentDirectory, walletLinkMessage } from "./directory.js";
import { atSecond, issueCredential } from "./issuer.js";
import {
  AGENT_ID,
  DOMAIN,
  enrolledAgent,
  holderOf,
  paymentRequestFor,
  presentPayment,
  randomWallet,
  validCredential,
} from "./testing.js";

const wallet = randomWallet();

/** Each check that ran, as `name ✔` or `name ✘`. */
const verdicts = (results: CheckResult[]): string[] => results.map((r) => `${r.check} ${r.ok ? "✔" : "✘"}`);

/** Passed up to `failed`, failed there, and nothing ran after it. */
function failsAt(failed: CheckName): string[] {
  const index = CHECK_NAMES.indexOf(failed);
  return [...CHECK_NAMES.slice(0, index).map((c) => `${c} ✔`), `${failed} ✘`];
}

test("a valid payment passes every check", async () => {
  const agent = await enrolledAgent(wallet);
  const sent = await presentPayment(wallet, [await validCredential(wallet)], agent);
  const results = await runChecks({ ...sent, now: new Date(), domain: DOMAIN, directory: agent.directory });
  assert.deepEqual(verdicts(results), CHECK_NAMES.map((c) => `${c} ✔`));
});

test("only the checks asked for run, in their usual order", async () => {
  const agent = await enrolledAgent(wallet);
  agent.directory.revoke(AGENT_ID, "K1");
  const sent = await presentPayment(wallet, [await validCredential(wallet)], agent);
  const results = await runChecks({ ...sent, now: new Date(), domain: DOMAIN, directory: agent.directory, only: ["bound-to-payment"] });
  assert.deepEqual(verdicts(results), ["bound-to-payment ✔"]);

  const other = await presentPayment(wallet, [await validCredential(wallet)], agent);
  const unbound = await presentPayment(wallet, [await validCredential(wallet)], agent, { challenge: other.requestHash });
  const refused = await runChecks({ ...unbound, now: new Date(), domain: DOMAIN, directory: agent.directory, only: ["bound-to-payment"] });
  assert.deepEqual(verdicts(refused), ["bound-to-payment ✘"]);
});

const DAY_MS = 24 * 3600_000;

const tampers: Array<{ name: string; failsAt: CheckName; reason: RegExp; send: () => Promise<Parameters<typeof runChecks>[0]> }> = [
  {
    name: "changed claim",
    failsAt: "issuer-signature",
    reason: /signatureInvalid/,
    send: async () => {
      const agent = await enrolledAgent(wallet);
      const vc = await validCredential(wallet);
      const changed = { ...vc, credentialSubject: { ...vc.credentialSubject, agentId: "agent_0000" } };
      return { ...(await presentPayment(wallet, [changed], agent)), now: new Date(), domain: DOMAIN, directory: agent.directory };
    },
  },
  {
    name: "wrong issuer key",
    failsAt: "issuer-signature",
    reason: /signatureInvalid/,
    send: async () => {
      const agent = await enrolledAgent(wallet);
      const vc = await issueCredential(
        holderOf(wallet),
        { agentId: AGENT_ID, expirationDate: atSecond(Date.now() + 90 * DAY_MS) },
        { secretKey: nacl.sign.keyPair().secretKey },
      );
      return { ...(await presentPayment(wallet, [vc], agent)), now: new Date(), domain: DOMAIN, directory: agent.directory };
    },
  },
  {
    name: "expired credential",
    failsAt: "not-expired",
    reason: /expired at/,
    send: async () => {
      const agent = await enrolledAgent(wallet);
      const vc = await issueCredential(holderOf(wallet), {
        agentId: AGENT_ID,
        issuanceDate: atSecond(Date.now() - 30 * DAY_MS),
        expirationDate: atSecond(Date.now() - DAY_MS),
      });
      return { ...(await presentPayment(wallet, [vc], agent)), now: new Date(), domain: DOMAIN, directory: agent.directory };
    },
  },
  {
    name: "another wallet as subject",
    failsAt: "about-payer",
    reason: /not the paying wallet/,
    send: async () => {
      const agent = await enrolledAgent(wallet);
      const vc = await validCredential(randomWallet());
      return { ...(await presentPayment(wallet, [vc], agent)), now: new Date(), domain: DOMAIN, directory: agent.directory };
    },
  },
  {
    name: "presentation bound to another payment",
    failsAt: "bound-to-payment",
    reason: /^the presentation is not bound to this payment by the paying wallet$/,
    send: async () => {
      const agent = await enrolledAgent(wallet);
      const other = await presentPayment(wallet, [await validCredential(wallet)], agent);
      const sent = await presentPayment(wallet, [await validCredential(wallet)], agent, { challenge: other.requestHash });
      return { ...sent, now: new Date(), domain: DOMAIN, directory: agent.directory };
    },
  },
  {
    name: "agent signature over another payment",
    failsAt: "agent-key-current",
    reason: /does not cover this payment/,
    send: async () => {
      const agent = await enrolledAgent(wallet);
      const other = await presentPayment(wallet, [await validCredential(wallet)], agent);
      const sent = await presentPayment(wallet, [await validCredential(wallet)], agent, { agentSigned: other.requestHash });
      return { ...sent, now: new Date(), domain: DOMAIN, directory: agent.directory };
    },
  },
  {
    name: "revoked agent key",
    failsAt: "agent-key-current",
    reason: /K1 is revoked for agent_7f3c/,
    send: async () => {
      const agent = await enrolledAgent(wallet);
      agent.directory.revoke(AGENT_ID, "K1");
      return { ...(await presentPayment(wallet, [await validCredential(wallet)], agent)), now: new Date(), domain: DOMAIN, directory: agent.directory };
    },
  },
];

for (const tamper of tampers) {
  test(`${tamper.name}: fails at ${tamper.failsAt} and only there`, async () => {
    const results = await runChecks(await tamper.send());
    assert.deepEqual(verdicts(results), failsAt(tamper.failsAt));
    assert.match(results.at(-1)!.reason!, tamper.reason);
  });
}

test("a rotated key with the same agent ID passes; the old key is refused", async () => {
  const agent = await enrolledAgent(wallet);
  const k2 = nacl.sign.keyPair();
  agent.directory.rotate(AGENT_ID, "K2", k2.publicKey);

  const withK2 = await presentPayment(wallet, [await validCredential(wallet)], { keyId: "K2", key: k2 });
  const passed = await runChecks({ ...withK2, now: new Date(), domain: DOMAIN, directory: agent.directory });
  assert.deepEqual(verdicts(passed), CHECK_NAMES.map((c) => `${c} ✔`));

  const withK1 = await presentPayment(wallet, [await validCredential(wallet)], agent);
  const refused = await runChecks({ ...withK1, now: new Date(), domain: DOMAIN, directory: agent.directory });
  assert.deepEqual(verdicts(refused), failsAt("agent-key-current"));
  assert.match(refused.at(-1)!.reason!, /K1 is revoked/);
});

test("an agent linked by another wallet is refused", async () => {
  const other = randomWallet();
  const directory = new AgentDirectory();
  const key = nacl.sign.keyPair();
  directory.enrol(AGENT_ID, wallet.address, await other.signMessage(walletLinkMessage(AGENT_ID, wallet.address)));
  directory.addKey(AGENT_ID, "K1", key.publicKey);

  const sent = await presentPayment(wallet, [await validCredential(wallet)], { keyId: "K1", key });
  const results = await runChecks({ ...sent, now: new Date(), domain: DOMAIN, directory });
  assert.deepEqual(verdicts(results), failsAt("agent-key-current"));
  assert.match(results.at(-1)!.reason!, /wallet link was not signed by the paying wallet/);
});

test("a payment with no agent signature, or under another agent ID, is refused", async () => {
  const agent = await enrolledAgent(wallet);
  const sent = await presentPayment(wallet, [await validCredential(wallet)], agent);
  const base = { ...sent, now: new Date(), domain: DOMAIN, directory: agent.directory };

  const unsigned = await runChecks({ ...base, agentSignature: undefined });
  assert.deepEqual(verdicts(unsigned), failsAt("agent-key-current"));

  const renamed = await runChecks({ ...base, agentSignature: { ...sent.agentSignature, agentId: "agent_0000" } });
  assert.deepEqual(verdicts(renamed), failsAt("agent-key-current"));
  assert.match(renamed.at(-1)!.reason!, /credential names agent_7f3c/);
});

test("a payment with no presentation fails the first check", async () => {
  const agent = await enrolledAgent(wallet);
  const results = await runChecks({
    paymentRequest: paymentRequestFor(wallet.address),
    agentSignature: undefined,
    now: new Date(),
    domain: DOMAIN,
    directory: agent.directory,
  });
  assert.deepEqual(verdicts(results), failsAt("issuer-signature"));
});

test("a credential naming another issuer is refused before its signature is checked", async () => {
  const agent = await enrolledAgent(wallet);
  const vc = await validCredential(wallet);
  const sent = await presentPayment(wallet, [{ ...vc, issuer: "did:web:issuer.example" }], agent);
  const results = await runChecks({ ...sent, now: new Date(), domain: DOMAIN, directory: agent.directory });
  assert.deepEqual(verdicts(results), failsAt("issuer-signature"));
  assert.match(results.at(-1)!.reason!, /issued by did:web:issuer\.example/);
});

test("two credentials from the issuer are refused as ambiguous", async () => {
  const agent = await enrolledAgent(wallet);
  const sent = await presentPayment(wallet, [await validCredential(wallet), await validCredential(wallet)], agent);
  const results = await runChecks({ ...sent, now: new Date(), domain: DOMAIN, directory: agent.directory });
  assert.deepEqual(verdicts(results), failsAt("issuer-signature"));
  assert.match(results.at(-1)!.reason!, /expected one VerifiedCardholderCredential, found 2/);
});

test("an agent enrolled for another wallet is refused", async () => {
  const other = randomWallet();
  const directory = new AgentDirectory();
  const key = nacl.sign.keyPair();
  directory.enrol(AGENT_ID, other.address, await other.signMessage(walletLinkMessage(AGENT_ID, other.address)));
  directory.addKey(AGENT_ID, "K1", key.publicKey);

  const sent = await presentPayment(wallet, [await validCredential(wallet)], { keyId: "K1", key });
  const results = await runChecks({ ...sent, now: new Date(), domain: DOMAIN, directory });
  assert.deepEqual(verdicts(results), failsAt("agent-key-current"));
  assert.match(results.at(-1)!.reason!, /is controlled by .*, not the paying wallet/);
});

test("a presentation older than five minutes fails at bound-to-payment", async () => {
  const agent = await enrolledAgent(wallet);
  const sent = await presentPayment(wallet, [await validCredential(wallet)], agent);
  const later = new Date(Date.now() + 6 * 60_000);
  const results = await runChecks({ ...sent, now: later, domain: DOMAIN, directory: agent.directory });
  assert.deepEqual(verdicts(results), failsAt("bound-to-payment"));
});

test("a presentation for another environment fails at bound-to-payment", async () => {
  const agent = await enrolledAgent(wallet);
  const sent = await presentPayment(wallet, [await validCredential(wallet)], agent);
  const results = await runChecks({ ...sent, now: new Date(), domain: "did:web:other.example", directory: agent.directory });
  assert.deepEqual(verdicts(results), failsAt("bound-to-payment"));
});

test("a credential that is not valid yet fails at not-expired", async () => {
  const agent = await enrolledAgent(wallet);
  const vc = await issueCredential(holderOf(wallet), {
    agentId: AGENT_ID,
    issuanceDate: atSecond(Date.now() + DAY_MS),
    expirationDate: atSecond(Date.now() + 90 * DAY_MS),
  });
  const sent = await presentPayment(wallet, [vc], agent);
  const results = await runChecks({ ...sent, now: new Date(), domain: DOMAIN, directory: agent.directory });
  assert.deepEqual(verdicts(results), failsAt("not-expired"));
  assert.match(results.at(-1)!.reason!, /not valid before/);
});

test("a payment changed after the presentation was bound fails at bound-to-payment", async () => {
  const agent = await enrolledAgent(wallet);
  const sent = await presentPayment(wallet, [await validCredential(wallet)], agent);
  const changed = { ...sent.paymentRequest, fulfillment_amount: "1" };
  const results = await runChecks({ ...sent, paymentRequest: changed, now: new Date(), domain: DOMAIN, directory: agent.directory });
  assert.deepEqual(verdicts(results), failsAt("bound-to-payment"));
  assert.match(results.at(-1)!.detail!, /challenge/i);
});

test("an agent key the directory does not list is refused", async () => {
  const agent = await enrolledAgent(wallet);
  const sent = await presentPayment(wallet, [await validCredential(wallet)], { keyId: "K9", key: nacl.sign.keyPair() });
  const results = await runChecks({ ...sent, now: new Date(), domain: DOMAIN, directory: agent.directory });
  assert.deepEqual(verdicts(results), failsAt("agent-key-current"));
  assert.match(results.at(-1)!.reason!, /K9 is not a key of agent_7f3c/);
});

test("a revoked key's status is reported only to a request it really signed", async () => {
  const agent = await enrolledAgent(wallet);
  agent.directory.revoke(AGENT_ID, "K1");
  const other = await presentPayment(wallet, [await validCredential(wallet)], agent);
  const sent = await presentPayment(wallet, [await validCredential(wallet)], agent, { agentSigned: other.requestHash });
  const results = await runChecks({ ...sent, now: new Date(), domain: DOMAIN, directory: agent.directory });
  assert.deepEqual(verdicts(results), failsAt("agent-key-current"));
  assert.match(results.at(-1)!.reason!, /does not cover this payment/);
});

test("a refusal sends the payer a fixed reason and keeps the error for the merchant", async () => {
  const agent = await enrolledAgent(wallet);
  const sent = await presentPayment(wallet, [await validCredential(wallet)], agent);
  const malformed = { ...sent.paymentRequest, source: { ...sent.paymentRequest.source, asset_identifier: 42 as unknown as string } };
  const results = await runChecks({ ...sent, paymentRequest: malformed, now: new Date(), domain: DOMAIN, directory: agent.directory });
  assert.deepEqual(verdicts(results), failsAt("about-payer"));
  assert.equal(results.at(-1)!.reason, "the payment could not be checked");
  assert.ok(results.at(-1)!.detail);

  const other = await presentPayment(wallet, [await validCredential(wallet)], agent);
  const unbound = await presentPayment(wallet, [await validCredential(wallet)], agent, { challenge: other.requestHash });
  const refused = (await runChecks({ ...unbound, now: new Date(), domain: DOMAIN, directory: agent.directory })).at(-1)!;
  assert.ok(!refused.reason!.includes(other.requestHash) && !refused.reason!.includes(unbound.requestHash));
  assert.ok(refused.detail!.length > 0);
});
