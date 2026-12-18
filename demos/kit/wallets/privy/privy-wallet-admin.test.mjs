// Tests for wallet-admin: the demo wallet's state, checks, and the one-time Permit2 approve.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { refundsWaiting, refundFile, statusRefunds, privyWalletProblems, PRIVY_TIMEOUT_MS, PERMIT2 } from './privy-wallet-admin.mjs';
import { testWalletAdmin, TEST_SOURCE } from '../../test/test-support.mjs';

const { walletReport, readWallet, approve, adminConfig, main, policy: DEMO_POLICY, setUpPolicy } = testWalletAdmin();
const ARBITRUM_USDC = TEST_SOURCE.token;
import { mkdtempSync, readFileSync, existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { authorizationKey, publicKeyOf } from './privy-auth.mjs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Interface } from 'ethers';
import { createServer } from 'node:http';

// A healthy demo wallet: 1 USDC, 1 USDC allowed to Permit2, a little ETH, no code.
const healthy = { code: '0x', eth: 500_000_000_000_000n, usdc: 1_000_000n, allowance: 1_000_000n };

test('a healthy wallet reports its balances, how many payments it covers, and no problems', () => {
  const { lines, problems } = walletReport(healthy);

  assert.deepEqual(problems, []);
  assert.ok(lines.includes('USDC 1.0, Permit2 allowance 1.0, ETH 0.0005'), lines.join('\n'));
  // A you.com payment takes at most 5050 (fulfillment 5000 plus 1%): 1_000_000 / 5050 = 198.
  assert.ok(lines.includes('covers 198 payments at the demo price'), lines.join('\n'));
});

// Each check, at its bound and one unit past it.
const cases = [
  ['code on the wallet', { code: '0xef0100' + '11'.repeat(20) }, /has contract code/],
  ['2 payments covered is enough', { usdc: 10_100n, allowance: 10_100n }, null],
  ['under 2 payments by balance', { usdc: 10_099n }, /covers 1 payments, the demo needs 2/],
  ['under 2 payments by allowance', { allowance: 10_099n }, /covers 1 payments, the demo needs 2/],
  ['5 USDC is the most it should hold', { usdc: 5_000_000n }, null],
  ['over 5 USDC', { usdc: 5_000_001n }, /holds more than 5 USDC/],
  ['0.001 ETH is the most it should hold', { eth: 1_000_000_000_000_000n }, null],
  ['over 0.001 ETH', { eth: 1_000_000_000_000_001n }, /holds more than 0.001 ETH/],
  ['an allowance of 2 USDC is the most approve grants', { allowance: 2_000_000n }, null],
  ['an allowance above 2 USDC', { allowance: 2_000_001n }, /Permit2 allowance is above 2 USDC/],
];
for (const [name, over, problem] of cases) {
  test(`walletReport: ${name}`, () => {
    const { problems } = walletReport({ ...healthy, ...over });
    if (problem) {
      assert.equal(problems.length, 1, problems.join('; '));
      assert.match(problems[0], problem);
    } else {
      assert.deepEqual(problems, []);
    }
  });
}

const WALLET = '0x85A0bcaA77C855A0F48f0c589642F35062A47F85';
const word = (n) => `0x${n.toString(16).padStart(64, '0')}`;

// A fake JSON-RPC answering the four reads readWallet makes, by method and calldata.
function fakeRpc({ code = '0x', eth = 1n, usdc = 2n, allowance = 3n } = {}) {
  const calls = [];
  const rpc = async (method, params) => {
    calls.push({ method, params });
    if (method === 'eth_getCode') return code;
    if (method === 'eth_getBalance') return `0x${eth.toString(16)}`;
    const { to, data } = params[0];
    assert.equal(to, ARBITRUM_USDC);
    if (data.startsWith('0x70a08231')) return word(usdc);
    if (data.startsWith('0xdd62ed3e')) return word(allowance);
    throw new Error(`unexpected call ${method} ${data}`);
  };
  return { rpc, calls };
}

test('readWallet reads the code, ETH, USDC and the Permit2 allowance of the address', async () => {
  const { rpc, calls } = fakeRpc({ code: '0x', eth: 7n, usdc: 1_000_000n, allowance: 990_000n });

  assert.deepEqual(await readWallet(rpc, WALLET), { code: '0x', eth: 7n, usdc: 1_000_000n, allowance: 990_000n });
  const allowanceCall = calls.find((c) => c.params[0]?.data?.startsWith('0xdd62ed3e'));
  assert.equal(allowanceCall.params[0].data, `0xdd62ed3e${WALLET.slice(2).toLowerCase().padStart(64, '0')}${PERMIT2.slice(2).toLowerCase().padStart(64, '0')}`);
  assert.ok(calls.every((c) => c.params.at(-1) === 'latest'));
});

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const TX_HASH = `0x${'aa'.repeat(32)}`;

// A fake Privy: GET /v1/wallets/<id> answers the wallet's address, POST .../rpc a sent transaction.
function fakePrivy({ address = WALLET } = {}) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    calls.push({ url, init, body: init.body ? JSON.parse(init.body) : undefined });
    if (url.endsWith('/rpc')) return json(200, { method: 'eth_sendTransaction', data: { hash: TX_HASH, caip2: 'eip155:42161' } });
    return json(200, { id: 'wallet-1', address, chain_type: 'ethereum' });
  };
  return { fetch, calls, sends: () => calls.filter((c) => c.url.endsWith('/rpc')) };
}

const privyOpts = (fetch) => ({ apiUrl: 'https://api.privy.io', appId: 'app-1', walletId: 'wallet-1', authorization: 'Basic secret', fetch });

test('approve sends one USDC approve(Permit2, amount) from the Privy wallet on Arbitrum when the allowance is short', async () => {
  const privy = fakePrivy();
  const { rpc } = fakeRpc({ allowance: 0n });

  const out = await approve({ rpc, privy: privyOpts(privy.fetch), payer: WALLET, amount: 1_000_000n });

  assert.deepEqual(out, { sent: true, hash: TX_HASH });
  const [send] = privy.sends();
  assert.equal(send.url, 'https://api.privy.io/v1/wallets/wallet-1/rpc');
  assert.equal(send.body.method, 'eth_sendTransaction');
  assert.equal(send.body.caip2, 'eip155:42161');
  assert.equal(send.body.params.transaction.to, ARBITRUM_USDC);
  const [spender, amount] = new Interface(['function approve(address,uint256)']).decodeFunctionData('approve', send.body.params.transaction.data);
  assert.equal(spender, PERMIT2);
  assert.equal(amount, 1_000_000n);
  assert.equal(send.init.headers.authorization, 'Basic secret');
  assert.equal(send.init.headers['privy-app-id'], 'app-1');
  assert.match(send.init.headers['privy-idempotency-key'], /^atum-demo-approve-[0-9a-f-]{36}$/);
});

test('approve sends nothing when the allowance already covers the amount', async () => {
  const privy = fakePrivy();
  const { rpc } = fakeRpc({ allowance: 1_000_000n });

  assert.deepEqual(await approve({ rpc, privy: privyOpts(privy.fetch), payer: WALLET, amount: 1_000_000n }), { sent: false, reason: 'the Permit2 allowance is already 1.0 USDC' });
  assert.equal(privy.sends().length, 0);
});

// The allowance it checks must be the one it sends from: the Privy wallet's address is PAYER_ADDRESS.
test('approve refuses when the Privy wallet is not at PAYER_ADDRESS, before reading or sending', async () => {
  const other = '0x1111111111111111111111111111111111111111';
  const privy = fakePrivy({ address: other });
  const { rpc, calls } = fakeRpc({ allowance: 5_000_000n });

  await assert.rejects(approve({ rpc, privy: privyOpts(privy.fetch), payer: WALLET, amount: 1_000_000n }), new RegExp(`PRIVY_WALLET_ID wallet-1 is ${other}, not PAYER_ADDRESS ${WALLET}`));
  assert.equal(privy.sends().length, 0);
  assert.equal(calls.length, 0);
  assert.equal(privy.calls[0].url, 'https://api.privy.io/v1/wallets/wallet-1');
});

// The cap bounds the total that Permit2 signatures from this wallet can pull, whatever amount each names;
// the balance limit in walletReport is what bounds a leaked credential.
test('approve takes up to 2 USDC', async () => {
  const privy = fakePrivy();
  assert.equal((await approve({ rpc: fakeRpc({ allowance: 0n }).rpc, privy: privyOpts(privy.fetch), payer: WALLET, amount: 2_000_000n })).sent, true);
});

test('approve refuses more than 2 USDC, before calling anything', async () => {
  const privy = fakePrivy();
  const { rpc, calls } = fakeRpc({ allowance: 0n });

  await assert.rejects(approve({ rpc, privy: privyOpts(privy.fetch), payer: WALLET, amount: 2_000_001n }), /refusing to approve more than 2 USDC: the demo policy allows no more/);
  assert.equal(privy.calls.length + calls.length, 0);
});

// No answer means the transaction may be out: the retry reuses the key, so Privy replays the first
// send instead of sending a second (Privy caches an idempotency key for 24 h).
test('approve retries a send that got no answer with the same idempotency key', async () => {
  const privy = fakePrivy();
  let failed = false;
  const fetch = async (url, init) => {
    if (url.endsWith('/rpc') && !failed) {
      failed = true;
      privy.calls.push({ url, init, body: JSON.parse(init.body) });
      throw new TypeError('fetch failed', { cause: new Error('socket hang up') });
    }
    return privy.fetch(url, init);
  };

  const out = await approve({ rpc: fakeRpc({ allowance: 0n }).rpc, privy: privyOpts(fetch), payer: WALLET, amount: 1_000_000n });

  assert.deepEqual(out, { sent: true, hash: TX_HASH });
  const keys = privy.sends().map((c) => c.init.headers['privy-idempotency-key']);
  assert.equal(keys.length, 2);
  assert.equal(keys[0], keys[1]);
});

// The retry inherits the first send's doubt: a refusal seen only on the retry (say, the first request still in
// flight) does not mean nothing went out.
test('approve says the first send may be out when only the retry is refused', async () => {
  let sends = 0;
  const fetch = async (url, init) => {
    if (!url.endsWith('/rpc')) return fakePrivy().fetch(url, init);
    sends += 1;
    if (sends === 1) throw new TypeError('fetch failed', { cause: new Error('socket hang up') });
    return json(409, { error: 'request in progress', code: 'conflict' });
  };

  const err = await approve({ rpc: fakeRpc({ allowance: 0n }).rpc, privy: privyOpts(fetch), payer: WALLET, amount: 1_000_000n }).catch((e) => e);

  assert.match(err.message, /^Privy refused the retry \(409 conflict: request in progress\): the first send may be out, run status before sending again$/);
  assert.equal(sends, 2);
});

test('approve says the demo policy refused it when Privy\'s refusal names a policy', async () => {
  const fetch = async (url, init) => (url.endsWith('/rpc') ? json(403, { error: 'Request denied by policy', code: 'policy_violation' }) : fakePrivy().fetch(url, init));

  const err = await approve({ rpc: fakeRpc({ allowance: 0n }).rpc, privy: privyOpts(fetch), payer: WALLET, amount: 1_000_000n }).catch((e) => e);

  assert.match(err.message, /^Privy's policy refused the approve \(403 policy_violation: Request denied by policy\): the demo policy allows only approve\(Permit2\) of at most 2 USDC; check it with status$/);
});

// A seen answer is final: Privy caches errors under the key too, so a retry would only replay it.
test('approve reports a Privy error answer without retrying', async () => {
  const privy = fakePrivy();
  const fetch = async (url, init) => (url.endsWith('/rpc') ? (privy.calls.push({ url, init }), json(400, { error: 'insufficient funds for gas', code: 'invalid_data' })) : privy.fetch(url, init));

  await assert.rejects(approve({ rpc: fakeRpc({ allowance: 0n }).rpc, privy: privyOpts(fetch), payer: WALLET, amount: 1_000_000n }), /Privy refused the approve \(400 invalid_data: insufficient funds for gas\): check the ETH balance with status/);
  assert.equal(privy.sends().length, 1);
});

// A refund_available deposit stays in escrow until someone submits its refund signature, and the
// pay run has stopped watching by then: status names each one.
test('refundsWaiting lists the payments whose status is refund_available, with their run dir and that status', async () => {
  const runs = [
    { dir: 'runs/a', events: [{ event: 'submit' }, { event: 'payment', paymentId: '0xaa' }] },
    { dir: 'runs/b', events: [{ event: 'submit' }, { event: 'payment', paymentId: '0xbb' }] },
    { dir: 'runs/c', events: [{ event: 'refused' }] },
  ];
  const waitingStatus = { status: 'refund_available', refund_signature: { signature: '0x5151' } };
  const statuses = { '0xaa': { status: 'completed' }, '0xbb': waitingStatus };
  const asked = [];
  const getStatus = async (paymentId) => (asked.push(paymentId), statuses[paymentId]);

  assert.deepEqual(await refundsWaiting(runs, getStatus), { waiting: [{ paymentId: '0xbb', dir: 'runs/b', status: waitingStatus }], unknown: [] });
  assert.deepEqual(asked, ['0xaa', '0xbb']);
});

// The demo pays from inside the agent, so its runs are not on the laptop: status takes their ids.
test('refundsWaiting also checks payment ids given without a run, once each', async () => {
  const runs = [{ dir: 'runs/b', events: [{ event: 'payment', paymentId: '0xbb' }] }];
  const waitingStatus = { status: 'refund_available', refund_signature: { signature: '0x5151' } };
  const statuses = { '0xbb': { status: 'completed' }, '0xcc': waitingStatus };
  const asked = [];
  const getStatus = async (paymentId) => (asked.push(paymentId), statuses[paymentId]);

  assert.deepEqual(await refundsWaiting(runs, getStatus, ['0xbb', '0xcc']), { waiting: [{ paymentId: '0xcc', dir: undefined, status: waitingStatus }], unknown: [] });
  assert.deepEqual(asked, ['0xbb', '0xcc']);
});

test('adminConfig takes the address, RPC, gateway, runs dir and Privy settings from the env', () => {
  const cfg = adminConfig({
    PAYER_ADDRESS: WALLET,
    ARBITRUM_RPC_URL: 'https://arb.example/rpc',
    GATEWAY_URL: 'https://gw.example',
    PAY_X402_RUNS: '/tmp/runs',
    PRIVY_APP_ID: 'app-env',
    PRIVY_WALLET_ID: 'wallet-env',
    PRIVY_AUTHORIZATION: 'Basic env',
    PRIVY_API_URL: 'http://127.0.0.1:9',
  });

  assert.equal(cfg.payer, WALLET);
  assert.equal(cfg.rpcUrl, 'https://arb.example/rpc');
  assert.equal(cfg.gateway, 'https://gw.example');
  assert.equal(cfg.runsDir, '/tmp/runs');
  assert.deepEqual(cfg.privy(), { apiUrl: 'http://127.0.0.1:9', appId: 'app-env', walletId: 'wallet-env', authorization: 'Basic env' });
});

test('adminConfig needs only PAYER_ADDRESS for balance, and the Privy settings only when asked for', () => {
  const cfg = adminConfig({ PAYER_ADDRESS: WALLET });

  assert.equal(cfg.rpcUrl, 'https://arb1.arbitrum.io/rpc');
  assert.throws(() => cfg.privy(), /PRIVY_APP_ID is not set/);
  assert.throws(() => adminConfig({}), /PAYER_ADDRESS is not set/);
});

// As created and read live on 2026-11-20, then given the demo policy (wallet-admin policy).
const PRIVY_WALLET = { id: 'k1xub75teave2ignq0ze84hx', address: WALLET, chain_type: 'ethereum', owner_id: null, additional_signers: [], policy_ids: ['tb54eps4z44ed0jepousxi4n'] };

test('privyWalletProblems: the wallet as set up has none', () => {
  assert.deepEqual(privyWalletProblems(PRIVY_WALLET, WALLET), []);
});

for (const [name, over, problem] of [
  ['another address', { address: '0x1111111111111111111111111111111111111111' }, /is 0x1111111111111111111111111111111111111111, not PAYER_ADDRESS/],
  ['an owner', { owner_id: 'owner-1' }, /has an owner \(owner-1\)/],
  ['an additional signer', { additional_signers: [{ signer_id: 's1' }] }, /has additional signers/],
  ['no policy', { policy_ids: [] }, /has no policy: run wallet-admin policy/],
  ['two policies', { policy_ids: ['p1', 'p2'] }, /has 2 policies \(p1, p2\), the demo wallet has one/],
]) {
  test(`privyWalletProblems: ${name}`, () => {
    const problems = privyWalletProblems({ ...PRIVY_WALLET, ...over }, WALLET);
    assert.equal(problems.length, 1, problems.join('; '));
    assert.match(problems[0], problem);
  });
}

// The file status saves the refund_available status in (it carries the refund signature), and the
// line that names it: in the run dir when the payment ran here, in the runs dir otherwise.
test('refundFile puts a refund next to its run, or in the runs dir for a payment given by id', () => {
  assert.deepEqual(refundFile({ paymentId: '0xbb', dir: '/r/runs/b' }, '/r/runs'), {
    file: '/r/runs/b/refund-available.json',
    problem: 'payment 0xbb is refund_available: check its refund with node refund-admin.mjs --payment 0xbb, then submit it with --send (status with the refund signature saved in /r/runs/b/refund-available.json)',
  });
  assert.equal(refundFile({ paymentId: '0xcc', dir: undefined }, '/r/runs').file, '/r/runs/refund-available-0xcc.json');
});

test('approve reports a refused wallet read as such, and sends nothing', async () => {
  const sends = [];
  const fetch = async (url, init) => (url.endsWith('/rpc') ? (sends.push(url), json(200, {})) : json(401, { error: 'Invalid app ID or app secret.' }));

  await assert.rejects(approve({ rpc: fakeRpc({ allowance: 0n }).rpc, privy: privyOpts(fetch), payer: WALLET, amount: 1_000_000n }), /Privy refused the wallet read \(401: Invalid app ID or app secret\.\)/);
  assert.equal(sends.length, 0);
});

test('approve says the transaction may be out when both sends get no answer', async () => {
  const privy = fakePrivy();
  const fetch = async (url, init) => {
    if (url.endsWith('/rpc')) throw new TypeError('fetch failed', { cause: new Error('socket hang up') });
    return privy.fetch(url, init);
  };

  await assert.rejects(approve({ rpc: fakeRpc({ allowance: 0n }).rpc, privy: privyOpts(fetch), payer: WALLET, amount: 1_000_000n }), /no answer from Privy for the approve \(fetch failed: socket hang up\): it may be out, run status before sending again/);
});

// Never follow a redirect with the credential. Real fetch against local servers.
test('approve does not follow a redirect from the wallet read', async () => {
  let elsewhereHits = 0;
  const elsewhere = createServer((req, res) => {
    elsewhereHits += 1;
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ address: WALLET }));
  });
  await new Promise((resolve) => elsewhere.listen(0, '127.0.0.1', resolve));
  const redirecting = createServer((req, res) => res.writeHead(302, { location: `http://127.0.0.1:${elsewhere.address().port}${req.url}` }).end());
  await new Promise((resolve) => redirecting.listen(0, '127.0.0.1', resolve));
  try {
    const privy = { ...privyOpts(globalThis.fetch), apiUrl: `http://127.0.0.1:${redirecting.address().port}` };
    await assert.rejects(approve({ rpc: fakeRpc({ allowance: 0n }).rpc, privy, payer: WALLET, amount: 1_000_000n }));
    assert.equal(elsewhereHits, 0);
  } finally {
    redirecting.close();
    elsewhere.close();
  }
});

// A Privy call that never answers: it rejects only when its signal aborts, as real fetch does.
const hangs = (url, init) => new Promise((resolve, reject) => init.signal?.addEventListener('abort', () => reject(init.signal.reason)));

test('approve gives up on a hung send after its timeout, retries once with the same key, then says it may be out', { timeout: 5000 }, async () => {
  const privy = fakePrivy();
  const keys = [];
  const fetch = (url, init) => (url.endsWith('/rpc') ? (keys.push(init.headers['privy-idempotency-key']), hangs(url, init)) : privy.fetch(url, init));

  await assert.rejects(approve({ rpc: fakeRpc({ allowance: 0n }).rpc, privy: { ...privyOpts(fetch), timeoutMs: 50 }, payer: WALLET, amount: 1_000_000n }), /no answer from Privy for the approve .*it may be out, run status before sending again/);
  assert.equal(keys.length, 2);
  assert.equal(keys[0], keys[1]);
});

test('a hung wallet read times out', { timeout: 5000 }, async () => {
  await assert.rejects(approve({ rpc: fakeRpc({ allowance: 0n }).rpc, privy: { ...privyOpts(hangs), timeoutMs: 50 }, payer: WALLET, amount: 1_000_000n }), /no answer from Privy for the wallet read within 0.05 s: re-run/);
});

test('Privy calls in wallet-admin time out after 30 s by default', () => {
  assert.equal(PRIVY_TIMEOUT_MS, 30_000);
});

// A payment id typed from the agent's output can be wrong: report it and keep checking the others.
test('refundsWaiting reports an id the gateway does not know and still checks the rest', async () => {
  const waitingStatus = { status: 'refund_available', refund_signature: { signature: '0x5151' } };
  const getStatus = async (paymentId) => {
    if (paymentId === '0xtypo') throw Object.assign(new Error('Payment not found'), { status: 404 });
    return waitingStatus;
  };

  assert.deepEqual(await refundsWaiting([], getStatus, ['0xtypo', '0xcc']), { waiting: [{ paymentId: '0xcc', dir: undefined, status: waitingStatus }], unknown: ['0xtypo'] });
});

test('refundsWaiting names the payment when its status read fails for another reason', async () => {
  const getStatus = async () => {
    throw Object.assign(new Error('Gateway did not respond within 30s'), { status: undefined });
  };
  await assert.rejects(refundsWaiting([], getStatus, ['0xcc']), /reading payment 0xcc: Gateway did not respond within 30s/);
});

test('statusRefunds saves each waiting refund, names unknown ids, and counts what it checked', async () => {
  const written = {};
  const waitingStatus = { status: 'refund_available', refund_signature: { signature: '0x5151' } };
  const getStatus = async (paymentId) => {
    if (paymentId === '0xtypo') throw Object.assign(new Error('Payment not found'), { status: 404 });
    return waitingStatus;
  };

  const out = await statusRefunds({ runs: [], getStatus, paymentIds: ['0xcc', '0xtypo'], runsDir: '/r/runs', gateway: 'https://gw', write: (file, text) => (written[file] = text) });

  assert.deepEqual(Object.keys(written), ['/r/runs/refund-available-0xcc.json']);
  assert.deepEqual(JSON.parse(written['/r/runs/refund-available-0xcc.json']), waitingStatus);
  assert.deepEqual(out.lines, ['refunds waiting: 1 (0 runs in /r/runs, 2 payments given)']);
  assert.equal(out.problems.length, 2);
  assert.match(out.problems[0], /payment 0xcc is refund_available/);
  assert.match(out.problems[1], /payment 0xtypo is not known to https:\/\/gw/);
});

// The run sheet relies on status so that no waiting refund goes unnoticed: a scan that didn't run is a
// problem, never a pass.
test('statusRefunds without a gateway: a problem, naming the payments given that were not checked', async () => {
  const getStatus = async () => assert.fail('no gateway, no reads');
  assert.deepEqual(await statusRefunds({ runs: [], getStatus, paymentIds: [], runsDir: '/r', gateway: undefined, write: () => {} }), { lines: ['GATEWAY_URL is not set: refunds waiting were not checked'], problems: ['set GATEWAY_URL: refunds waiting were not checked'] });
  const out = await statusRefunds({ runs: [], getStatus, paymentIds: ['0xcc'], runsDir: '/r', gateway: undefined, write: () => {} });
  assert.deepEqual(out.problems, ['--payment needs GATEWAY_URL: 0xcc was not checked']);
});

// status says to approve less when the allowance is above the cap: approve must be able to lower it.
test('approve lowers an allowance that is above the cap', async () => {
  const privy = fakePrivy();
  const out = await approve({ rpc: fakeRpc({ allowance: 3_000_000n }).rpc, privy: privyOpts(privy.fetch), payer: WALLET, amount: 1_000_000n });
  assert.equal(out.sent, true);
  assert.equal(privy.sends().length, 1);
});

test('approve leaves an allowance within the cap that already covers the amount', async () => {
  const privy = fakePrivy();
  assert.equal((await approve({ rpc: fakeRpc({ allowance: 2_000_000n }).rpc, privy: privyOpts(privy.fetch), payer: WALLET, amount: 1_000_000n })).sent, false);
  assert.equal(privy.sends().length, 0);
});

// An answer that doesn't confirm the send (an edge error page, no hash) may still mean it went out.
for (const [name, answer] of [
  ['a 502 page', () => new Response('<html>502 Bad Gateway</html>', { status: 502, headers: { 'content-type': 'text/html' } })],
  ['a JSON 503', () => json(503, { error: 'Service unavailable' })],
  ['a 200 without a hash', () => json(200, { data: {} })],
]) {
  test(`approve on ${name} says the approve may be out`, async () => {
    const privy = fakePrivy();
    const fetch = async (url, init) => (url.endsWith('/rpc') ? answer() : privy.fetch(url, init));
    await assert.rejects(approve({ rpc: fakeRpc({ allowance: 0n }).rpc, privy: privyOpts(fetch), payer: WALLET, amount: 1_000_000n }), /Privy did not confirm the approve \(\d+\): it may be out, run status before sending again/);
  });
}

test('approve does not follow a redirect from the send', async () => {
  let elsewhereHits = 0;
  const elsewhere = createServer((req, res) => {
    elsewhereHits += 1;
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: { hash: TX_HASH } }));
  });
  await new Promise((resolve) => elsewhere.listen(0, '127.0.0.1', resolve));
  const privyServer = createServer((req, res) => {
    if (req.url.endsWith('/rpc')) return res.writeHead(302, { location: `http://127.0.0.1:${elsewhere.address().port}/rpc` }).end();
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ address: WALLET }));
  });
  await new Promise((resolve) => privyServer.listen(0, '127.0.0.1', resolve));
  try {
    const privy = { ...privyOpts(globalThis.fetch), apiUrl: `http://127.0.0.1:${privyServer.address().port}` };
    await assert.rejects(approve({ rpc: fakeRpc({ allowance: 0n }).rpc, privy, payer: WALLET, amount: 1_000_000n }));
    assert.equal(elsewhereHits, 0);
  } finally {
    privyServer.close();
    elsewhere.close();
  }
});

const erc20 = new Interface(['function allowance(address owner, address spender) view returns (uint256)']);

// The demo policy as Privy answers it once created: the body as sent, plus ids and a timestamp.
const storedPolicy = (body = DEMO_POLICY) => ({ ...body, id: PRIVY_WALLET.policy_ids[0], owner_id: null, created_at: 1741833088894, rules: body.rules.map((r, i) => ({ id: `rule${i}`, ...r })) });

// The shell of wallet-admin, through a local stub that plays the Arbitrum RPC and the gateway, and with
// `privy: true` the Privy API under /privy. `rpcUp: false` makes every RPC call fail. The RPC answers a
// receipt at once, so approve's receipt wait doesn't run.
async function statusStub({ rpcUp = true, statuses = {}, usdc = 1_000_000n, allowance = 1_000_000n, privy = false, policy = storedPolicy() } = {}) {
  const privySends = [];
  const privyWrites = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const answer = (code, body) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const status = req.url.match(/^\/v1\/payments\/([^/]+)\/status$/);
    if (req.method === 'GET' && status) {
      const body = statuses[status[1]];
      return answer(body ? 200 : 404, body ?? { error: 'Payment not found' });
    }
    if (privy && req.method === 'GET' && req.url === '/privy/v1/wallets/wallet-1') return answer(200, { ...PRIVY_WALLET, id: 'wallet-1' });
    if (privy && req.method === 'GET' && req.url === `/privy/v1/policies/${PRIVY_WALLET.policy_ids[0]}`) return answer(200, policy);
    if (privy && req.method === 'POST' && req.url === '/privy/v1/policies') {
      privyWrites.push({ method: 'POST', body: JSON.parse(raw) });
      return answer(200, { ...storedPolicy(JSON.parse(raw)), id: 'newpolicy0000000000000000' });
    }
    if (privy && req.method === 'PATCH' && req.url === '/privy/v1/wallets/wallet-1') {
      privyWrites.push({ method: 'PATCH', body: JSON.parse(raw) });
      return answer(200, { ...PRIVY_WALLET, ...JSON.parse(raw) });
    }
    if (privy && req.method === 'POST' && req.url === '/privy/v1/wallets/wallet-1/rpc') {
      privySends.push(JSON.parse(raw));
      return answer(200, { method: 'eth_sendTransaction', data: { hash: TX_HASH, caip2: 'eip155:42161' } });
    }
    if (req.method === 'POST' && req.url === '/rpc') {
      if (!rpcUp) {
        res.writeHead(503);
        return res.end('down');
      }
      const { id, method, params } = JSON.parse(raw);
      const call = method === 'eth_call' && params[0].data.slice(0, 10);
      const result =
        method === 'eth_getCode' ? '0x'
        : method === 'eth_getBalance' ? '0x1c6bf52634000'
        : method === 'eth_getTransactionReceipt' ? { blockNumber: '0x10', status: '0x1' }
        : call === erc20.getFunction('allowance').selector ? word(allowance)
        : word(usdc);
      return answer(200, { jsonrpc: '2.0', id, result });
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  return { url, privySends, privyWrites, close: () => server.close() };
}

/** Runs wallet-admin's main with `env`, returning its exit code and what it printed. */
async function runMain(argv, env) {
  const printed = [];
  const log = console.log;
  console.log = (line) => printed.push(String(line));
  try {
    return { code: await main(argv, env), printed };
  } finally {
    console.log = log;
  }
}

// The wallet admin's lookup of a payment made in the agent needs only the gateway: no Privy setting on the
// laptop must not stop it from saving the refund.
test('status --payment saves a waiting refund even when the Privy settings are missing', async () => {
  const waiting = { status: 'refund_available', refund_signature: { signature: '0x5151' } };
  const stub = await statusStub({ statuses: { '0xcc': waiting } });
  const runsDir = mkdtempSync(path.join(tmpdir(), 'wallet-admin-'));
  try {
    const { code, printed } = await runMain(['status', '--payment', '0xcc'], {
      PAYER_ADDRESS: WALLET,
      ARBITRUM_RPC_URL: `${stub.url}/rpc`,
      GATEWAY_URL: stub.url,
      PAY_X402_RUNS: runsDir,
    });
    const file = path.join(runsDir, 'refund-available-0xcc.json');
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), waiting);
    assert.equal(code, 1);
    assert.ok(printed.some((line) => /problem: payment 0xcc is refund_available/.test(line)), printed.join('\n'));
    assert.ok(printed.some((line) => /problem: .*PRIVY_APP_ID is not set/.test(line)), printed.join('\n'));
  } finally {
    stub.close();
  }
});

test('status --payment saves a waiting refund when Privy refuses the wallet read', async () => {
  const waiting = { status: 'refund_available', refund_signature: { signature: '0x5151' } };
  const stub = await statusStub({ statuses: { '0xcc': waiting } });
  const runsDir = mkdtempSync(path.join(tmpdir(), 'wallet-admin-'));
  try {
    const { code, printed } = await runMain(['status', '--payment', '0xcc'], {
      PAYER_ADDRESS: WALLET,
      ARBITRUM_RPC_URL: `${stub.url}/rpc`,
      GATEWAY_URL: stub.url,
      PAY_X402_RUNS: runsDir,
      PRIVY_APP_ID: 'app',
      PRIVY_WALLET_ID: 'wallet',
      PRIVY_AUTHORIZATION: 'Basic bad',
      // The stub answers 404 on Privy's path, as a refused read.
      PRIVY_API_URL: stub.url,
    });
    assert.ok(existsSync(path.join(runsDir, 'refund-available-0xcc.json')));
    assert.equal(code, 1);
    assert.ok(printed.some((line) => /problem: the Privy wallet was not checked: something other than Privy answered the wallet read \(404\): check PRIVY_API_URL/.test(line)), printed.join('\n'));
  } finally {
    stub.close();
  }
});

test('status --payment saves a waiting refund when the Arbitrum RPC is down', async () => {
  const waiting = { status: 'refund_available', refund_signature: { signature: '0x5151' } };
  const stub = await statusStub({ rpcUp: false, statuses: { '0xcc': waiting } });
  const runsDir = mkdtempSync(path.join(tmpdir(), 'wallet-admin-'));
  try {
    const { code, printed } = await runMain(['status', '--payment', '0xcc'], {
      PAYER_ADDRESS: WALLET,
      ARBITRUM_RPC_URL: `${stub.url}/rpc`,
      GATEWAY_URL: stub.url,
      PAY_X402_RUNS: runsDir,
    });
    assert.ok(existsSync(path.join(runsDir, 'refund-available-0xcc.json')));
    assert.equal(code, 1);
    assert.ok(printed.some((line) => /problem: the wallet on Arbitrum was not read: /.test(line)), printed.join('\n'));
  } finally {
    stub.close();
  }
});

// The env for main against the stub: Arbitrum RPC and Privy both on loopback.
const stubEnv = (stub, over = {}) => ({
  PAYER_ADDRESS: WALLET,
  ARBITRUM_RPC_URL: `${stub.url}/rpc`,
  PRIVY_APP_ID: 'app-1',
  PRIVY_WALLET_ID: 'wallet-1',
  PRIVY_AUTHORIZATION: 'Basic secret',
  PRIVY_API_URL: `${stub.url}/privy`,
  PAY_X402_RUNS: mkdtempSync(path.join(tmpdir(), 'wallet-admin-')),
  ...over,
});

// Nothing lifts the 2 USDC cap: the demo policy would refuse more anyway.
test('approve --force is not an option, and sends nothing', async () => {
  const stub = await statusStub({ privy: true });
  try {
    await assert.rejects(runMain(['approve', '--amount', '2000001', '--force'], stubEnv(stub)), /Unknown option '--force'/);
    assert.equal(stub.privySends.length, 0);
  } finally {
    stub.close();
  }
});

// parseArgs refuses `--amount -1` and a bare `--amount` itself; `--amount=-1` reaches the check.
for (const argv of [['--amount', ''], ['--amount', '1.5'], ['--amount=-1'], ['--amount', '1e400'], ['--amount', '0x10'], []]) {
  test(`approve ${argv.join(' ') || 'without --amount'} is a usage error and sends nothing`, async () => {
    const stub = await statusStub({ privy: true });
    try {
      await assert.rejects(runMain(['approve', ...argv], stubEnv(stub)), /approve needs --amount <USDC atomic units>/);
      assert.equal(stub.privySends.length, 0);
    } finally {
      stub.close();
    }
  });
}

test('--payment with balance is refused', async () => {
  const stub = await statusStub();
  try {
    await assert.rejects(runMain(['balance', '--payment', '0xcc'], stubEnv(stub)), /--payment goes with status only/);
  } finally {
    stub.close();
  }
});

test('balance exits 0 and prints ok for a healthy wallet', async () => {
  const stub = await statusStub();
  try {
    const { code, printed } = await runMain(['balance'], stubEnv(stub));
    assert.equal(printed.at(-1), 'ok');
    assert.equal(code, 0);
  } finally {
    stub.close();
  }
});

test('balance exits 1 and prints the problem for an allowance above 2 USDC', async () => {
  const stub = await statusStub({ usdc: 3_000_000n, allowance: 3_000_000n });
  try {
    const { code, printed } = await runMain(['balance'], stubEnv(stub));
    assert.ok(printed.some((line) => /problem: its Permit2 allowance is above 2 USDC/.test(line)), printed.join('\n'));
    assert.equal(code, 1);
  } finally {
    stub.close();
  }
});

test('status without GATEWAY_URL exits 1 although the wallet is healthy', async () => {
  const stub = await statusStub({ privy: true });
  try {
    const { code, printed } = await runMain(['status'], stubEnv(stub));
    assert.ok(printed.some((line) => line === 'problem: set GATEWAY_URL: refunds waiting were not checked'), printed.join('\n'));
    assert.ok(!printed.includes('ok'), printed.join('\n'));
    assert.equal(code, 1);
  } finally {
    stub.close();
  }
});

test('status checks the Privy wallet carries the demo policy, and is ok when it does', async () => {
  const stub = await statusStub({ privy: true });
  try {
    const { code, printed } = await runMain(['status'], stubEnv(stub, { GATEWAY_URL: stub.url }));
    assert.ok(printed.includes(`Privy wallet wallet-1: at PAYER_ADDRESS, no owner, no other signers, the demo policy ${PRIVY_WALLET.policy_ids[0]}`), printed.join('\n'));
    assert.equal(printed.at(-1), 'ok');
    assert.equal(code, 0);
  } finally {
    stub.close();
  }
});

test('status exits 1 when the Privy wallet\'s policy is not the demo policy', async () => {
  const loose = structuredClone(DEMO_POLICY);
  loose.rules[0].conditions = loose.rules[0].conditions.filter((c) => c.field !== 'spender');
  const stub = await statusStub({ privy: true, policy: storedPolicy(loose) });
  try {
    const { code, printed } = await runMain(['status'], stubEnv(stub, { GATEWAY_URL: stub.url }));
    assert.ok(printed.some((line) => /problem: the Privy wallet's policy .* its rule "Permit2 deposit to the Atum escrow" differs/.test(line)), printed.join('\n'));
    assert.equal(code, 1);
  } finally {
    stub.close();
  }
});

// A fake Privy for the policy set-up: the wallet, its policies, creating one and attaching it.
function policyPrivy({ wallet = { ...PRIVY_WALLET, policy_ids: [] }, policies = {}, refuseCreate = false } = {}) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const method = init.method ?? 'GET';
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method, url, headers: init.headers, body });
    const path = new URL(url).pathname;
    if (method === 'GET' && path === '/v1/wallets/wallet-1') return json(200, wallet);
    if (method === 'GET' && path.startsWith('/v1/policies/')) return policies[path.split('/').pop()] ? json(200, policies[path.split('/').pop()]) : json(404, { error: 'Policy not found' });
    if (method === 'POST' && path === '/v1/policies') return refuseCreate ? json(400, { error: 'Invalid policy', code: 'invalid_data' }) : json(200, { ...storedPolicy(body), id: 'newpolicy0000000000000000' });
    if (method === 'PATCH' && path === '/v1/wallets/wallet-1') return json(200, { ...wallet, ...body });
    return json(404, { error: 'not found' });
  };
  return { fetch, calls, writes: () => calls.filter((c) => c.method !== 'GET') };
}

test('setUpPolicy creates the demo policy and attaches it to a wallet without one', async () => {
  const privy = policyPrivy();

  const out = await setUpPolicy({ privy: privyOpts(privy.fetch), payer: WALLET });

  assert.deepEqual(out, { changed: true, policyId: 'newpolicy0000000000000000' });
  const [create, attach] = privy.writes();
  assert.equal(create.method, 'POST');
  assert.deepEqual(create.body, DEMO_POLICY);
  assert.match(create.headers['privy-idempotency-key'], /^atum-demo-policy-/);
  assert.equal(attach.method, 'PATCH');
  assert.deepEqual(attach.body, { policy_ids: ['newpolicy0000000000000000'] });
  assert.equal(privy.writes().length, 2);
});

test('setUpPolicy changes nothing when the wallet already carries the demo policy', async () => {
  const privy = policyPrivy({ wallet: PRIVY_WALLET, policies: { [PRIVY_WALLET.policy_ids[0]]: storedPolicy() } });

  assert.deepEqual(await setUpPolicy({ privy: privyOpts(privy.fetch), payer: WALLET }), { changed: false, policyId: PRIVY_WALLET.policy_ids[0] });
  assert.equal(privy.writes().length, 0);
});

test('setUpPolicy replaces a policy that is not the demo one', async () => {
  const loose = structuredClone(DEMO_POLICY);
  loose.rules.pop();
  const privy = policyPrivy({ wallet: PRIVY_WALLET, policies: { [PRIVY_WALLET.policy_ids[0]]: storedPolicy(loose) } });

  assert.deepEqual(await setUpPolicy({ privy: privyOpts(privy.fetch), payer: WALLET }), { changed: true, policyId: 'newpolicy0000000000000000' });
  assert.deepEqual(privy.writes().map((c) => c.method), ['POST', 'PATCH']);
});

test('setUpPolicy refuses a wallet that is not at PAYER_ADDRESS, before changing anything', async () => {
  const privy = policyPrivy({ wallet: { ...PRIVY_WALLET, address: '0x1111111111111111111111111111111111111111', policy_ids: [] } });

  await assert.rejects(setUpPolicy({ privy: privyOpts(privy.fetch), payer: WALLET }), /is 0x1111111111111111111111111111111111111111, not PAYER_ADDRESS .*: nothing was changed/);
  assert.equal(privy.writes().length, 0);
});

test('a hung policy create says which Privy call got no answer', { timeout: 5000 }, async () => {
  const privy = policyPrivy({});
  const fetch = (url, init) => (init?.method === 'POST' ? hangs(url, init) : privy.fetch(url, init));

  await assert.rejects(setUpPolicy({ privy: { ...privyOpts(fetch), timeoutMs: 50 }, payer: WALLET }), /no answer from Privy for the policy create within 0\.05 s: re-run/);
});

test('a refused wallet read keeps Privy\'s error code', async () => {
  const fetch = async () => json(404, { error: 'Invalid wallet id', code: 'invalid_data' });

  await assert.rejects(setUpPolicy({ privy: privyOpts(fetch), payer: WALLET }), /Privy refused the wallet read \(404 invalid_data: Invalid wallet id\)/);
});

test('setUpPolicy attaches nothing when Privy refuses the policy', async () => {
  const privy = policyPrivy({ refuseCreate: true });

  await assert.rejects(setUpPolicy({ privy: privyOpts(privy.fetch), payer: WALLET }), /Privy refused the policy create \(400 invalid_data: Invalid policy\)/);
  assert.deepEqual(privy.writes().map((c) => c.method), ['POST']);
});

test('policy says so and changes nothing when the wallet already carries the demo policy', async () => {
  const stub = await statusStub({ privy: true });
  try {
    const { code, printed } = await runMain(['policy'], stubEnv(stub));
    assert.deepEqual(printed, [`the Privy wallet already carries the demo policy ${PRIVY_WALLET.policy_ids[0]}: nothing changed`]);
    assert.equal(stub.privyWrites.length, 0);
    assert.equal(code, 0);
  } finally {
    stub.close();
  }
});

test('policy creates and attaches the demo policy in place of another one', async () => {
  const loose = structuredClone(DEMO_POLICY);
  loose.rules.pop();
  const stub = await statusStub({ privy: true, policy: storedPolicy(loose) });
  try {
    const { code, printed } = await runMain(['policy'], stubEnv(stub));
    assert.deepEqual(printed, ['the Privy wallet now carries the demo policy newpolicy0000000000000000; run status to check it']);
    assert.deepEqual(stub.privyWrites.map((w) => w.method), ['POST', 'PATCH']);
    assert.equal(code, 0);
  } finally {
    stub.close();
  }
});

// keys: the wallet admin's and the agent's authorization keys, made once.
const keysEnv = () => ({ PRIVY_KEYS_DIR: path.join(mkdtempSync(path.join(tmpdir(), 'wallet-admin-keys-')), 'privy') });
const keyFile = (env, name) => path.join(env.PRIVY_KEYS_DIR, name);

test('keys makes two different P-256 keys only their owner can read, and prints only their public keys', async () => {
  const env = keysEnv();
  const { code, printed } = await runMain(['keys'], env);
  assert.equal(code, 0);
  assert.equal(statSync(env.PRIVY_KEYS_DIR).mode & 0o777, 0o700);
  const keys = ['admin.key', 'agent.key'].map((name) => {
    assert.equal(statSync(keyFile(env, name)).mode & 0o777, 0o600, name);
    const text = readFileSync(keyFile(env, name), 'utf8');
    assert.ok(!printed.join('\n').includes(text.trim().replace('wallet-auth:', '')), `${name}'s private key was printed`);
    return publicKeyOf(authorizationKey(text));
  });
  assert.notEqual(keys[0], keys[1]);
  assert.equal(printed[0], `the wallet admin's key: ${keyFile(env, 'admin.key')} (public key ${keys[0]})`);
  assert.equal(printed[1], `the agent's key: ${keyFile(env, 'agent.key')} (public key ${keys[1]})`);
  assert.match(printed[2], /^back up .*admin\.key: once it owns the Privy wallet, only it can change the wallet or its policies$/);
});

test('keys needs no wallet or Privy settings', async () => {
  const { code } = await runMain(['keys'], keysEnv());
  assert.equal(code, 0);
});

test('keys never replaces a key, and writes nothing when either is there', async () => {
  const env = keysEnv();
  await runMain(['keys'], env);
  const before = ['admin.key', 'agent.key'].map((name) => readFileSync(keyFile(env, name), 'utf8'));
  await assert.rejects(runMain(['keys'], env), /refusing to replace .*admin\.key and .*agent\.key/);
  assert.deepEqual(['admin.key', 'agent.key'].map((name) => readFileSync(keyFile(env, name), 'utf8')), before);

  const onlyAgent = keysEnv();
  mkdirSync(onlyAgent.PRIVY_KEYS_DIR);
  writeFileSync(keyFile(onlyAgent, 'agent.key'), 'kept\n');
  await assert.rejects(runMain(['keys'], onlyAgent), /refusing to replace .*agent\.key: a key Privy already knows can't be made again/);
  assert.equal(existsSync(keyFile(onlyAgent, 'admin.key')), false);
  assert.equal(readFileSync(keyFile(onlyAgent, 'agent.key'), 'utf8'), 'kept\n');
});
