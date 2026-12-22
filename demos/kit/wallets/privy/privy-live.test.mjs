// The real Privy, opt-in: what the other Privy tests assume about it, checked on a Privy test app.
// privy-policy.test.mjs matches the policies with a local stand-in and test/fake-privy.mjs plays the API,
// so neither shows that Privy reads the rules, the keys and the signatures as this kit writes them.
//
// Runs only with PRIVY_LIVE_TEST=1 and a test app's PRIVY_LIVE_APP_ID and PRIVY_LIVE_APP_SECRET, never
// the demo's own settings. Each run makes a new wallet in that app, with two key quorums and two
// policies. The wallet holds no ETH or USDC and never approves Permit2, so what it signs can't move
// anything, and the one transaction asked for, which Privy must refuse, couldn't pay its gas.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { getAddress, Interface } from 'ethers';
import { privyAnswer, privyFetch } from './privy-api.mjs';
import { createKeyFiles, readKeyFiles } from './privy-auth.mjs';
import { readSetup, setupProblems } from './privy-setup.mjs';
import { privySigner } from './privy-signer.mjs';
import { PERMIT2 } from '../../atum/deposit-check.mjs';
import { DEPOSIT_TWEAKS, preparedFor, PRODUCTION_DEPOSIT_PINS, TEST_SOURCE, testBinding, testWalletAdmin } from '../../test/test-support.mjs';

const { PRIVY_LIVE_TEST, PRIVY_LIVE_APP_ID: appId, PRIVY_LIVE_APP_SECRET: secret } = process.env;
const skip = PRIVY_LIVE_TEST === '1' ? false : 'set PRIVY_LIVE_TEST=1, PRIVY_LIVE_APP_ID and PRIVY_LIVE_APP_SECRET (a Privy test app) to run';

test('the real Privy takes the setup, signs the agent\'s deposit, and refuses what the policies deny', { skip, timeout: 180_000 }, async (t) => {
  assert.ok(appId && secret, 'PRIVY_LIVE_APP_ID and PRIVY_LIVE_APP_SECRET must both be set');
  const privy = { apiUrl: 'https://api.privy.io', appId, authorization: `Basic ${Buffer.from(`${appId}:${secret}`).toString('base64')}` };
  const admin = testWalletAdmin();
  const dir = path.join(mkdtempSync(path.join(tmpdir(), 'privy-live-')), 'privy');
  createKeyFiles(dir);
  const keys = readKeyFiles(dir);

  const made = await privyFetch(privy, { method: 'POST', path: '/v1/wallets', body: { chain_type: 'ethereum' }, what: 'wallet create' });
  assert.ok(made.res.ok, `wallet create: ${privyAnswer(made.res.status, made.body).said}`);
  const wallet = { ...privy, walletId: made.body.id };
  const payer = getAddress(made.body.address);
  t.diagnostic(`wallet ${wallet.walletId} at ${payer}`);

  const rpc = (body, key) => privyFetch(privy, { method: 'POST', path: `/v1/wallets/${wallet.walletId}/rpc`, body, what: 'wallet rpc', signWith: key });
  const refusedByPolicy = async (answer) => {
    const { res, body } = await answer;
    assert.equal(res.ok, false, `Privy allowed it: ${JSON.stringify(body)}`);
    assert.equal(privyAnswer(res.status, body).kind, 'policy', `Privy's refusal doesn't read as a policy's: ${privyAnswer(res.status, body).said}`);
  };
  const readLive = () => readSetup(async (request) => {
    const { res, body } = await privyFetch(wallet, request);
    assert.ok(res.ok, `${request.what}: ${privyAnswer(res.status, body).said}`);
    return body;
  }, wallet.walletId);
  const expected = { payer, ...keys, ...admin.policies() };

  await t.test('setup on a new wallet, unsigned since it has no owner, leaves it as status expects', async () => {
    assert.equal((await admin.setUpWallet({ privy: wallet, payer, keys })).changed, true);
    assert.deepEqual(setupProblems(await readLive(), expected), []);
  });

  await t.test('a second setup finds the rules Privy stores equal to the demo\'s, and changes nothing', async () => {
    assert.equal((await admin.setUpWallet({ privy: wallet, payer, keys })).changed, false);
  });

  // What the Privy signer sends for a deposit, captured as it goes out, then sent live as it is or changed.
  const prepared = await preparedFor('you', {}, { payer });
  const signerOpts = { payer, ...privy, walletId: wallet.walletId, agent: keys.agent, network: TEST_SOURCE.network, token: TEST_SOURCE.token, pins: PRODUCTION_DEPOSIT_PINS, deadlineAt: Date.now() + 60_000, maxAmount: 1_000_000n };
  let captured;
  const capture = async (_url, init) => {
    captured = JSON.parse(init.body);
    return new Response(JSON.stringify({ error: 'captured' }), { status: 400 });
  };
  await privySigner({ ...signerOpts, fetch: capture }).sign(prepared.sender_auth.signed_messages[0]).catch(() => {});
  assert.ok(captured, 'the signer sent a request');
  const changed = (tweak) => {
    const body = structuredClone(captured);
    tweak(body.params.typed_data);
    return body;
  };

  await t.test('the Privy signer\'s deposit, signed with the agent\'s key, is signed by the wallet', async () => {
    const { signature } = await privySigner(signerOpts).sign(prepared.sender_auth.signed_messages[0]);
    assert.match(signature, /^0x[0-9a-f]{130}$/i);
  });

  await t.test('a deposit of exactly the cap is signed: Privy reads the hex cap against the decimal amount', async () => {
    const { res, body } = await rpc(changed((td) => (td.message.permitted.amount = String(testBinding.maxSourceAmount))), keys.agent.key);
    assert.ok(res.ok, `refused: ${privyAnswer(res.status, body).said}`);
  });

  for (const [what, tweak] of Object.entries(DEPOSIT_TWEAKS)) {
    await t.test(`the agent's policy refuses a deposit with ${what}`, () => refusedByPolicy(rpc(changed(tweak), keys.agent.key)));
  }

  // Privy simulates a transaction it would send before it checks the policy, and stops at a failed
  // simulation: on this wallet without ETH that is all this can show. That the agent's policy refuses the
  // approve rests on Privy's documented rule that a signer is held to its own policy only, which has no
  // eth_sendTransaction rule.
  await t.test('the agent\'s key can\'t send the approve: refused, by the policy or, on this wallet without ETH, by simulation', async (st) => {
    const { res, body } = await rpc({
      method: 'eth_sendTransaction',
      caip2: TEST_SOURCE.network,
      params: { transaction: { to: TEST_SOURCE.token, data: new Interface(['function approve(address,uint256)']).encodeFunctionData('approve', [PERMIT2, 1n]) } },
    }, keys.agent.key);
    assert.equal(res.ok, false, `Privy sent it: ${JSON.stringify(body)}`);
    const { kind, said } = privyAnswer(res.status, body);
    assert.ok(kind === 'policy' || /insufficient funds/i.test(said), `refused for another reason: ${said}`);
    if (kind !== 'policy') st.diagnostic(`stopped by simulation before the policy was checked: ${said}`);
  });

  await t.test('the wallet admin\'s key can\'t sign a deposit: the wallet\'s policy allows the approve only', () => refusedByPolicy(rpc(captured, keys.admin.key)));

  await t.test('a change to the wallet without the owner\'s signature is refused, and the wallet stays set up', async () => {
    const { res } = await privyFetch(wallet, { method: 'PATCH', path: `/v1/wallets/${wallet.walletId}`, body: { policy_ids: [] }, what: 'wallet update' });
    assert.equal(res.ok, false);
    assert.deepEqual(setupProblems(await readLive(), expected), []);
  });
});
