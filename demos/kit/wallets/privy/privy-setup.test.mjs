// Tests for the owner-key setup of the demo's Privy wallet, and the check status makes of it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPublicKey } from 'node:crypto';
import { authorizationKey, newAuthorizationKey } from './privy-auth.mjs';
import { setupProblems } from './privy-setup.mjs';
import { fakePrivyApi } from '../../test/fake-privy.mjs';
import { testWalletAdmin } from '../../test/test-support.mjs';

const WALLET = '0x85A0bcaA77C855A0F48f0c589642F35062A47F85';
const { setUpWallet, policies } = testWalletAdmin();
const keyOf = (file) => {
  const pair = newAuthorizationKey();
  return { file, key: authorizationKey(pair.privateKey), publicKey: pair.publicKey };
};
const admin = keyOf('/keys/admin.key');
const agent = keyOf('/keys/agent.key');
const expected = { payer: WALLET, admin, agent, ...policies() };

// An ownerless wallet with some earlier policy, as the demo wallet was before this setup.
const ownerless = () => fakePrivyApi({
  wallet: { id: 'wallet-1', address: WALLET, chain_type: 'ethereum', owner_id: null, additional_signers: [], policy_ids: ['old'] },
  policies: { old: { id: 'old', owner_id: null, version: '1.0', name: 'old', chain_type: 'ethereum', rules: [] } },
});
const opts = (fetch) => ({ apiUrl: 'https://api.privy.io', appId: 'app-1', walletId: 'wallet-1', authorization: 'Basic secret', fetch });
const run = (privy, keys = { admin, agent }, fetch = privy.fetch) => setUpWallet({ privy: opts(fetch), payer: WALLET, keys });

/** The setup as readSetup would read it from the fake's state. */
function setupOf(privy) {
  const { wallets, quorums, policies: stored } = privy.state;
  const wallet = wallets['wallet-1'];
  return structuredClone({
    wallet,
    owner: quorums[wallet.owner_id] ?? null,
    signers: (wallet.additional_signers ?? []).map((s) => ({ id: s.signer_id, quorum: quorums[s.signer_id], policies: (s.override_policy_ids ?? []).map((id) => stored[id]) })),
    policies: (wallet.policy_ids ?? []).map((id) => stored[id]),
  });
}

test('setup gives an ownerless wallet its owner, the agent\'s signer and both policies, and says it changed it', async () => {
  const privy = ownerless();
  const out = await run(privy);

  assert.equal(out.changed, true);
  assert.deepEqual(setupProblems(setupOf(privy), expected), []);
  const writes = privy.writes();
  assert.deepEqual(writes.map((w) => `${w.method} ${w.path}`), ['POST /v1/key_quorums', 'POST /v1/key_quorums', 'POST /v1/policies', 'POST /v1/policies', 'PATCH /v1/wallets/wallet-1']);
  assert.deepEqual(writes[0].body, { public_keys: [admin.publicKey], authorization_threshold: 1, display_name: 'Atum demo wallet admin' });
  assert.deepEqual(writes[1].body, { public_keys: [agent.publicKey], authorization_threshold: 1, display_name: 'Atum demo agent' });
  const { wallet } = setupOf(privy);
  assert.deepEqual(writes[2].body, { ...expected.deposit, owner_id: wallet.owner_id });
  assert.deepEqual(writes[3].body, { ...expected.approve, owner_id: wallet.owner_id });
  for (const w of writes.slice(0, 4)) assert.match(w.headers['privy-idempotency-key'], /^atum-demo-[0-9a-f]{40}$/);
  assert.equal('privy-authorization-signature' in writes[4].headers, false);
});

test('a second setup changes nothing and writes nothing', async () => {
  const privy = ownerless();
  await run(privy);
  const writes = privy.writes().length;

  const out = await run(privy);
  assert.equal(out.changed, false);
  assert.equal(privy.writes().length, writes);
});

// A lost answer, then a re-run: the idempotency key comes from the request, so Privy answers what it made.
for (const [method, path] of [['POST', '/v1/key_quorums'], ['POST', '/v1/policies'], ['PATCH', '/v1/wallets/wallet-1']]) {
  test(`a re-run after a lost answer to ${method} ${path} makes no second key quorum or policy`, async () => {
    const privy = ownerless();
    privy.loseNext(method, path);
    await assert.rejects(run(privy), /could not reach Privy for the .*: re-run/);

    await run(privy);
    assert.deepEqual(setupProblems(setupOf(privy), expected), []);
    assert.equal(Object.keys(privy.state.quorums).length, 2);
    assert.equal(Object.keys(privy.state.policies).length, 3);
  });
}

test('on a wallet the admin\'s key owns, setup replaces a policy that differs, signing the update with the admin\'s key', async () => {
  const privy = ownerless();
  await run(privy);
  const before = privy.writes().length;

  // The stack's approve cap lowered to 1 USDC: the wallet's policy no longer matches.
  const lowered = testWalletAdmin({ maxApprove: 1_000_000n });
  const out = await lowered.setUpWallet({ privy: opts(privy.fetch), payer: WALLET, keys: { admin, agent } });
  assert.equal(out.changed, true);
  assert.deepEqual(setupProblems(setupOf(privy), { ...expected, ...lowered.policies() }), []);
  const writes = privy.writes().slice(before);
  assert.deepEqual(writes.map((w) => `${w.method} ${w.path}`), ['POST /v1/policies', 'PATCH /v1/wallets/wallet-1']);
  assert.equal('owner_id' in writes[1].body, false);
  assert.ok(writes[1].headers['privy-authorization-signature']);
});

test('setup replaces a policy with the demo\'s rules that the owner doesn\'t own', async () => {
  const privy = ownerless();
  await run(privy);
  const [approveId] = privy.state.wallets['wallet-1'].policy_ids;
  privy.state.policies[approveId].owner_id = null;

  assert.equal((await run(privy)).changed, true);
  assert.deepEqual(setupProblems(setupOf(privy), expected), []);
  assert.notEqual(privy.state.wallets['wallet-1'].policy_ids[0], approveId);
});

test('the fake Privy refuses a change to an owned wallet signed with another key', async () => {
  const privy = ownerless();
  await run(privy);
  privy.state.policies[privy.state.wallets['wallet-1'].policy_ids[0]].rules = [];
  await assert.rejects(run(privy, { admin: { ...admin, key: agent.key }, agent }), /Privy refused the wallet update \(401 unauthorized: Invalid authorization signature\)/);
});

test('setup refuses a wallet another key owns, and changes nothing', async () => {
  const other = keyOf('/elsewhere.key');
  const privy = fakePrivyApi({
    wallet: { id: 'wallet-1', address: WALLET, owner_id: 'q-other', additional_signers: [], policy_ids: [] },
    quorums: { 'q-other': { id: 'q-other', authorization_keys: [{ public_key: other.publicKey, display_name: null }], authorization_threshold: 1, user_ids: null } },
  });
  await assert.rejects(run(privy), /the Privy wallet's owner q-other is not the wallet admin's key \(\/keys\/admin\.key\) alone: setup changes nothing on a wallet it doesn't own/);
  assert.equal(privy.writes().length, 0);
});

test('setup refuses a wallet that is not at PAYER_ADDRESS, and changes nothing', async () => {
  const privy = fakePrivyApi({ wallet: { id: 'wallet-1', address: '0x1111111111111111111111111111111111111111', owner_id: null, additional_signers: [], policy_ids: [] } });
  await assert.rejects(run(privy), /PRIVY_WALLET_ID wallet-1 is 0x1111111111111111111111111111111111111111, not PAYER_ADDRESS .*: nothing was changed/);
  assert.equal(privy.writes().length, 0);
});

test('setup says so when Privy takes the update but the wallet is still not set up', async () => {
  const privy = ownerless();
  const dropsSigners = (url, init) => {
    if (init?.method !== 'PATCH') return privy.fetch(url, init);
    const { additional_signers: _, ...body } = JSON.parse(init.body);
    return privy.fetch(url, { ...init, body: JSON.stringify(body) });
  };
  await assert.rejects(run(privy, undefined, dropsSigners), /Privy took the wallet update, but the wallet is still not as the demo needs: the Privy wallet has 0 additional signers/);
});

// setupProblems, against a wallet setup made it, each thing broken on its own.
async function madeSetup() {
  const privy = ownerless();
  await run(privy);
  return setupOf(privy);
}

test('setupProblems: the setup as made has none, with the keys Privy answers in PEM too', async () => {
  const setup = await madeSetup();
  assert.deepEqual(setupProblems(setup, expected), []);
  setup.owner.authorization_keys[0].public_key = createPublicKey({ key: Buffer.from(admin.publicKey, 'base64'), format: 'der', type: 'spki' }).export({ format: 'pem', type: 'spki' });
  assert.deepEqual(setupProblems(setup, expected), []);
});

const broken = {
  'another address': [(s) => (s.wallet.address = '0x1111111111111111111111111111111111111111'), /the Privy wallet is 0x1111111111111111111111111111111111111111, not PAYER_ADDRESS/],
  'no owner': [(s) => ((s.wallet.owner_id = null), (s.owner = null)), /the Privy wallet has no owner, so the app secret alone can change it: run wallet-admin setup/],
  'an owner that is another key': [(s) => (s.owner.authorization_keys[0].public_key = agent.publicKey), /owner .* is not the wallet admin's key \(\/keys\/admin\.key\) alone/],
  'an owner with a second key': [(s) => s.owner.authorization_keys.push({ public_key: agent.publicKey }), /owner .* is not the wallet admin's key .* alone/],
  'an owner with a user too': [(s) => (s.owner.user_ids = ['did:privy:someone']), /owner .* is not the wallet admin's key .* alone/],
  'an owner with a key quorum inside it': [(s) => (s.owner.key_quorum_ids = ['q-nested']), /owner .* is not the wallet admin's key .* alone/],
  'an owner that needs two signatures': [(s) => (s.owner.authorization_threshold = 2), /owner .* is not the wallet admin's key .* alone/],
  'no additional signer': [(s) => (s.signers = []), /has 0 additional signers; the demo wallet has one, the agent's key/],
  'a second additional signer': [(s) => s.signers.push(structuredClone(s.signers[0])), /has 2 additional signers/],
  'a signer that is the admin\'s key': [(s) => (s.signers[0].quorum = structuredClone(s.owner)), /additional signer .* is not the agent's key \(\/keys\/agent\.key\) alone/],
  'a signer held to no policy': [(s) => (s.signers[0].policies = []), /the agent's key on the Privy wallet is held to 0 policies; the demo's is held to one, deposits only/],
  'a signer held to a second policy too': [(s) => s.signers[0].policies.push(structuredClone(s.policies[0])), /the agent's key on the Privy wallet is held to 2 policies/],
  'a signer held to the approve policy': [(s) => (s.signers[0].policies = [structuredClone(s.policies[0])]), /the agent's policy .* (differs|has a rule|has no rule)/],
  'the agent\'s policy not owned': [(s) => (s.signers[0].policies[0].owner_id = null), /the agent's policy .* is not owned by the wallet's owner/],
  'no wallet policy': [(s) => (s.policies = []), /the Privy wallet has 0 policies; the demo wallet has one, the approve only/],
  'a second wallet policy': [(s) => s.policies.push(structuredClone(s.signers[0].policies[0])), /the Privy wallet has 2 policies; the demo wallet has one, the approve only/],
  'the deposit policy on the wallet': [(s) => (s.policies = [structuredClone(s.signers[0].policies[0])]), /the Privy wallet's policy .* (differs|has a rule|has no rule)/],
  'the wallet\'s policy not owned': [(s) => (s.policies[0].owner_id = null), /the Privy wallet's policy .* is not owned by the wallet's owner/],
};
for (const [name, [breakIt, problem]] of Object.entries(broken)) {
  test(`setupProblems: ${name}`, async () => {
    const setup = await madeSetup();
    breakIt(setup);
    const problems = setupProblems(setup, expected);
    assert.ok(problems.some((p) => problem.test(p)), problems.join('\n'));
  });
}
