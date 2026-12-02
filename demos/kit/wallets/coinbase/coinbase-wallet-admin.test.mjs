// Tests for the Coinbase wallet admin: the account's CDP policy and the one-time Permit2 approve.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { parseTransaction } from 'viem';
import { coinbaseWalletAdmin } from './coinbase-wallet-admin.mjs';
import { cdpEnv } from './cdp-auth.mjs';
import { PERMIT2 } from '../../atum/deposit-check.mjs';
import { erc20 } from '../wallet-state.mjs';
import { TEST_SOURCE, testBinding } from '../../test/test-support.mjs';
import { fakeCdpKeys, checkCdpRequest } from '../../test/cdp-fake.mjs';

const admin = coinbaseWalletAdmin({
  ...TEST_SOURCE,
  maxDeposit: testBinding.maxSourceAmount,
  typicalDeposit: 5050n,
  paymentsNeeded: 2n,
  maxBalance: 5_000_000n,
  maxGas: 1_000_000_000_000_000n,
  maxApprove: 2_000_000n,
  defaultRunsDir: path.join(tmpdir(), 'kit-test-runs'),
});
const ACCOUNT = '0x85A0bcaA77C855A0F48f0c589642F35062A47F85';
const POLICY_ID = '11111111-2222-3333-4444-555555555555';
const keys = fakeCdpKeys();
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const word = (n) => `0x${n.toString(16).padStart(64, '0')}`;

// A fake CDP holding one account and its policies; each request's JWTs are checked as CDP checks them.
function fakeCdp({ policies = {}, attached = [], send = () => json(200, { transactionHash: `0x${'ab'.repeat(32)}` }) } = {}) {
  const calls = [];
  const state = { policies: { ...policies }, attached: [...attached] };
  const fetch = async (url, init) => {
    const { pathname } = new URL(url);
    const p = pathname.replace(/^\/platform/, '');
    checkCdpRequest(keys, init.method, url, init);
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method: init.method, path: p, body, headers: init.headers });
    if (init.method === 'GET' && p === `/v2/evm/accounts/${ACCOUNT}`) return json(200, { address: ACCOUNT, policies: state.attached });
    if (init.method === 'GET' && p.startsWith('/v2/policy-engine/policies/')) return json(200, state.policies[p.split('/').at(-1)]);
    if (init.method === 'POST' && p === '/v2/policy-engine/policies') {
      state.policies[POLICY_ID] = { id: POLICY_ID, status: 'active', ...body };
      return json(201, state.policies[POLICY_ID]);
    }
    if (init.method === 'PUT' && p === `/v2/evm/accounts/${ACCOUNT}`) {
      state.attached = [body.accountPolicy];
      return json(200, { address: ACCOUNT, policies: state.attached });
    }
    if (init.method === 'POST' && p === `/v2/evm/accounts/${ACCOUNT}/send/transaction`) return send(body);
    return json(404, { errorType: 'not_found', errorMessage: `no ${init.method} ${p}` });
  };
  return { cdp: { ...cdpEnv(keys.env), fetch }, calls, state };
}

function fakeRpc({ allowance = 0n } = {}) {
  return async (method, params) => {
    if (method === 'eth_getCode') return '0x';
    if (method === 'eth_getBalance') return '0x1';
    const { data } = params[0];
    if (data.startsWith('0x70a08231')) return word(1_000_000n);
    if (data.startsWith('0xdd62ed3e')) return word(allowance);
    throw new Error(`unexpected ${method}`);
  };
}

test('policy creates the demo policy and attaches it to the account, the attach with a wallet JWT', async () => {
  const { cdp, calls, state } = fakeCdp();
  const out = await admin.setUpPolicy({ cdp, payer: ACCOUNT });

  assert.deepEqual(out, { changed: true, policyId: POLICY_ID });
  assert.deepEqual(state.attached, [POLICY_ID]);
  const create = calls.find((c) => c.method === 'POST');
  assert.equal(create.body.scope, 'account');
  assert.equal(create.headers['x-wallet-auth'], undefined);
  assert.ok(create.headers['x-idempotency-key']);
  assert.ok(calls.find((c) => c.method === 'PUT').headers['x-wallet-auth']);
});

test('policy changes nothing when the account already carries the demo policy', async () => {
  const { cdp, calls } = fakeCdp({ policies: { [POLICY_ID]: { id: POLICY_ID, scope: 'account', status: 'active', ...admin.policy } }, attached: [POLICY_ID] });
  assert.deepEqual(await admin.setUpPolicy({ cdp, payer: ACCOUNT }), { changed: false, policyId: POLICY_ID });
  assert.equal(calls.filter((c) => c.method !== 'GET').length, 0);
});

test('a project policy is a problem: CDP evaluates it before the account policy', () => {
  const problems = admin.accountProblems([{ id: 'p', scope: 'project', rules: [] }, { id: POLICY_ID, scope: 'account', status: 'active', ...admin.policy }]);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /project policy p, which CDP evaluates before the account's/);
  assert.match(admin.accountProblems([]).join(), /no account policy: run coinbase-wallet-admin policy/);
});

test('approve sends approve(Permit2, amount) of the token on arbitrum through send/transaction', async () => {
  const { cdp, calls } = fakeCdp();
  const out = await admin.approve({ rpc: fakeRpc(), cdp, payer: ACCOUNT, amount: 1_000_000n });

  assert.deepEqual(out, { sent: true, hash: `0x${'ab'.repeat(32)}` });
  const send = calls.find((c) => c.path.endsWith('/send/transaction'));
  assert.equal(send.body.network, 'arbitrum');
  const tx = parseTransaction(send.body.transaction);
  assert.equal(tx.to.toLowerCase(), TEST_SOURCE.token.toLowerCase());
  assert.deepEqual(erc20.decodeFunctionData('approve', tx.data).map(String), [PERMIT2, '1000000']);
  assert.ok(send.headers['x-wallet-auth']);
});

test('approve sends nothing when the allowance already covers the amount', async () => {
  const { cdp, calls } = fakeCdp();
  const out = await admin.approve({ rpc: fakeRpc({ allowance: 1_000_000n }), cdp, payer: ACCOUNT, amount: 1_000_000n });
  assert.equal(out.sent, false);
  assert.equal(calls.filter((c) => c.path.endsWith('/send/transaction')).length, 0);
});

test('approve refuses more than the cap without --force, before calling Coinbase', async () => {
  const { cdp, calls } = fakeCdp();
  await assert.rejects(admin.approve({ rpc: fakeRpc(), cdp, payer: ACCOUNT, amount: 2_000_001n }), /refusing to approve more than 2 USDC without --force/);
  assert.equal(calls.length, 0);
});

test('a send with no answer is retried with the same idempotency key', async () => {
  let first = true;
  const { cdp, calls } = fakeCdp({
    send: () => {
      if (first) {
        first = false;
        throw Object.assign(new TypeError('fetch failed'), { cause: new Error('socket hang up') });
      }
      return json(200, { transactionHash: `0x${'cd'.repeat(32)}` });
    },
  });
  const out = await admin.approve({ rpc: fakeRpc(), cdp, payer: ACCOUNT, amount: 1_000_000n });
  assert.equal(out.hash, `0x${'cd'.repeat(32)}`);
  const sends = calls.filter((c) => c.path.endsWith('/send/transaction'));
  assert.equal(sends.length, 2);
  assert.equal(sends[0].headers['x-idempotency-key'], sends[1].headers['x-idempotency-key']);
});

test('a policy refusal of the approve names the demo policy', async () => {
  const { cdp } = fakeCdp({ send: () => json(403, { errorType: 'policy_violation', errorMessage: 'Request rejected by policy.' }) });
  await assert.rejects(admin.approve({ rpc: fakeRpc(), cdp, payer: ACCOUNT, amount: 1_000_000n }), /Coinbase refused the approve \(403 policy_violation: .*\): the demo policy allows only approve\(Permit2\) of at most 2 USDC/);
});
