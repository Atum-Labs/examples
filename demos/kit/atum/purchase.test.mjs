// Tests for the purchase flow's run bookkeeping: the per-URL claim, the release of unsubmitted runs, and the
// wallets it pays with, on the test stack.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { pay as kitPay, resume as kitResume } from './purchase.mjs';
import { claimRun, releaseIfNotSubmitted, recordFailure } from '../runs/run-record.mjs';
import { nextStep } from '../runs/run-rules.mjs';
import { newRequestId, SUBMIT_MARGIN_MS } from './atum-gateway.mjs';
import { rawKeyWallet } from '../wallets/raw-key/raw-key-wallet.mjs';
import { privyWallet } from '../wallets/privy/privy-wallet.mjs';
import { UsageError } from '../runs/run-record.mjs';
import { createServer } from 'node:http';
import { privateKeyToAccount } from 'viem/accounts';
import { keccak256, toUtf8Bytes, Interface } from 'ethers';
import { preparedFor, captured, stubWorld, saved402, baseEntry, authorizationFor, FULFILLMENT_PROXY_0X1FAF, testPurchaseConfig } from '../test/test-support.mjs';

const KIT_DIR = fileURLToPath(new URL('..', import.meta.url));
const WALLETS = { raw: rawKeyWallet({ appDir: KIT_DIR }), privy: privyWallet };
/** The test stack's cfg from `env`, as a demo builds it; GATEWAY_URL and FULFILLMENT_PROXY are required. */
const config = (env = process.env) => {
  for (const name of ['GATEWAY_URL', 'FULFILLMENT_PROXY']) if (!env[name]) throw new UsageError(`${name} is not set`);
  return testPurchaseConfig(env, { resumeCommand: 'pay-x402 resume' });
};
// What a shell CLI does with --signer: pick the wallet adapter that pays.
const pay = (url, { signerKind = 'raw', ...opts } = {}, cfg = config()) => kitPay(url, opts, { ...cfg, wallet: WALLETS[signerKind] });
const resume = (runDir, cfg = config()) => kitResume(runDir, cfg);
const loadPayer = (kind, cfg) => WALLETS[kind].load(cfg);
const payerAddress = (kind, cfg) => WALLETS[kind].address(cfg);

const URL_A = 'https://api.you.com/v1/search?query=x&count=10';
const tempCfg = () => ({ runsDir: mkdtempSync(path.join(tmpdir(), 'pay-x402-runs-')) });

test('claimRun lets one of two concurrent paying claims for a URL through and points the other at it', async () => {
  const cfg = tempCfg();
  const claims = await Promise.all([claimRun(cfg, URL_A, { paying: true }), claimRun(cfg, URL_A, { paying: true })]);
  const started = claims.filter((c) => !c.earlier);
  const refused = claims.filter((c) => c.earlier);
  assert.equal(started.length, 1);
  assert.equal(refused.length, 1);
  assert.equal(refused[0].earlier.dir, started[0].dir);
});

const URL_B = 'https://api.you.com/v1/news?query=y';
const FROZEN_MS = Date.parse('2026-11-20T10:00:00.000Z');

test('claimRun gives purchases of two URLs started in the same millisecond separate runs', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: FROZEN_MS });
  const cfg = tempCfg();
  const [a, b] = await Promise.all([claimRun(cfg, URL_A, { paying: true }), claimRun(cfg, URL_B, { paying: true })]);
  assert.notEqual(a.dir, b.dir);
  assert.equal(a.read('merchant.json').url, URL_A);
  assert.equal(b.read('merchant.json').url, URL_B);
  assert.equal((await claimRun(cfg, URL_A, { paying: true })).earlier?.dir, a.dir, 'the first purchase still blocks a re-pay');
});

test('newRequestId never repeats within a millisecond, and fits the gateway request_id format', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: FROZEN_MS });
  const [a, b] = [newRequestId(), newRequestId()];
  assert.notEqual(a, b);
  for (const id of [a, b]) assert.match(id, /^[a-zA-Z0-9._-]{1,128}$/);
});

test('claimRun leaves no lock behind', async () => {
  const cfg = tempCfg();
  await claimRun(cfg, URL_A, { paying: true });
  assert.deepEqual(readdirSync(cfg.runsDir).filter((n) => n.startsWith('.lock-')), []);
});

test('claimRun takes over a lock left by a process that died holding it', async () => {
  const cfg = tempCfg();
  const { createHash } = await import('node:crypto');
  const lock = path.join(cfg.runsDir, `.lock-${createHash('sha256').update(URL_A).digest('hex').slice(0, 16)}`);
  writeFileSync(lock, '');
  const old = new Date(Date.now() - 60_000);
  utimesSync(lock, old, old);
  const claim = await claimRun(cfg, URL_A, { paying: true });
  assert.equal(claim.earlier, undefined);
});

test('releaseIfNotSubmitted releases a run that stopped before submitting, and only that', async () => {
  const cfg = tempCfg();
  const stopped = await claimRun(cfg, URL_A, { paying: true });
  releaseIfNotSubmitted(stopped);
  assert.equal((await claimRun(cfg, URL_A, { paying: true })).earlier, undefined, 'the URL is free again');

  const cfg2 = tempCfg();
  const submitted = await claimRun(cfg2, URL_A, { paying: true });
  submitted.event('submit', { requestId: 'pay-x402-1' });
  releaseIfNotSubmitted(submitted);
  assert.equal((await claimRun(cfg2, URL_A, { paying: true })).earlier?.dir, submitted.dir, 'still blocks');
});

// Two processes claiming one URL at once, each pausing between its check and its start: only the
// lock keeps the second from passing the check before the first has started.
function claimInChild(runsDir) {
  const module = fileURLToPath(new URL('../runs/run-record.mjs', import.meta.url));
  const code = `
    const { claimRun } = await import(${JSON.stringify(module)});
    const claim = await claimRun({ runsDir: ${JSON.stringify(runsDir)} }, ${JSON.stringify(URL_A)}, {
      paying: true, beforeCreate: () => new Promise((r) => setTimeout(r, 300)),
    });
    console.log(JSON.stringify({ earlier: Boolean(claim.earlier) }));`;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.on('exit', (status) => (status === 0 ? resolve(JSON.parse(out)) : reject(new Error(`child exited ${status}`))));
  });
}

test('claimRun keeps two processes claiming one URL at once from both starting', async () => {
  const { runsDir } = tempCfg();
  const claims = await Promise.all([claimInChild(runsDir), claimInChild(runsDir)]);
  assert.deepEqual(claims.map((c) => c.earlier).sort(), [false, true]);
});

// A process whose clock is frozen at FROZEN_MS, claiming `url`: two of them start in the same millisecond.
function claimFrozenInChild(runsDir, url) {
  const module = fileURLToPath(new URL('../runs/run-record.mjs', import.meta.url));
  const code = `
    const Real = Date;
    globalThis.Date = class extends Real {
      constructor(...a) { super(...(a.length ? a : [${FROZEN_MS}])); }
      static now() { return ${FROZEN_MS}; }
    };
    const { claimRun } = await import(${JSON.stringify(module)});
    const claim = await claimRun({ runsDir: ${JSON.stringify(runsDir)} }, ${JSON.stringify(url)}, { paying: true });
    console.log(JSON.stringify({ dir: claim.dir }));`;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.on('exit', (status) => (status === 0 ? resolve(JSON.parse(out)) : reject(new Error(`child exited ${status}`))));
  });
}

test('claimRun keeps two processes buying different URLs in the same millisecond in separate runs', async (t) => {
  const cfg = tempCfg();
  // The re-pay check below reads the clock too: freeze it at the children's start.
  t.mock.timers.enable({ apis: ['Date'], now: FROZEN_MS });
  const [a, b] = await Promise.all([claimFrozenInChild(cfg.runsDir, URL_A), claimFrozenInChild(cfg.runsDir, URL_B)]);
  assert.notEqual(a.dir, b.dir);
  const runs = readdirSync(cfg.runsDir).filter((n) => !n.startsWith('.lock-'));
  assert.equal(runs.length, 2);
  assert.equal((await claimRun(cfg, URL_A, { paying: true })).earlier?.dir, a.dir, 'the first purchase still blocks a re-pay');
});

/** A config that reaches nothing: every URL is a closed port on this machine. */
const offline = (runsDir) => ({ GATEWAY_URL: 'http://127.0.0.1:9', FULFILLMENT_PROXY: FULFILLMENT_PROXY_0X1FAF, BASE_RPC_URLS: 'http://127.0.0.1:9', PAY_X402_RUNS: runsDir });

// pay() and resume() read their config from the environment.
function useEnv(runsDir) {
  Object.assign(process.env, offline(runsDir));
}
const readEvents = (dir) => readFileSync(path.join(dir, 'events.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const outcomes = (run) => run.events().filter((e) => e.event === 'outcome').map((e) => e.kind);

test('pay releases its run when it stops before submitting (a merchant that is not asking for x402)', async () => {
  const { createServer } = await import('node:http');
  const server = createServer((_req, res) => res.end('free'));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { runsDir } = tempCfg();
  useEnv(runsDir);
  try {
    const url = `http://127.0.0.1:${server.address().port}/free`;
    const { code, runDir } = await pay(url, { signerKind: 'raw' });
    assert.equal(code, 2);
    assert.equal(nextStep(readEvents(runDir)), 'cannot-pay');
    assert.equal((await claimRun({ runsDir }, url, { paying: true })).earlier, undefined, 'the URL is free again');
  } finally {
    server.close();
  }
});

test('resume leaves a run with a fresh heartbeat alone, and releases one whose heartbeat stopped', async () => {
  const { runsDir } = tempCfg();
  useEnv(runsDir);
  const live = await claimRun({ runsDir }, URL_A, { paying: true });
  live.beat();
  assert.equal((await resume(live.dir)).code, 1);
  assert.deepEqual(outcomes(live), [], 'a live run is not released');

  const old = new Date(Date.now() - 60_000);
  utimesSync(path.join(live.dir, 'heartbeat'), old, old);
  assert.equal((await resume(live.dir)).code, 1);
  assert.deepEqual(outcomes(live), ['not-submitted']);
});

test('a running pay is visible to resume, refreshes its heartbeat, and removes it when it ends', async () => {
  const { createServer } = await import('node:http');
  // A merchant that never answers: pay stays in its first step until the connection is closed.
  const server = createServer(() => {});
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { runsDir } = tempCfg();
  useEnv(runsDir);
  const url = `http://127.0.0.1:${server.address().port}/slow`;
  const paying = pay(url, { signerKind: 'raw', heartbeatMs: 20 }).catch((err) => err);
  await new Promise((r) => setTimeout(r, 100));
  const runDir = path.join(runsDir, readdirSync(runsDir).find((n) => !n.startsWith('.')));
  const { statSync, existsSync } = await import('node:fs');
  const firstBeat = statSync(path.join(runDir, 'heartbeat')).mtimeMs;
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(statSync(path.join(runDir, 'heartbeat')).mtimeMs > firstBeat, 'the heartbeat refreshes');
  assert.equal((await resume(runDir)).code, 1, 'resume leaves the running pay alone');
  server.closeAllConnections();
  server.close();
  await paying;
  assert.equal(existsSync(path.join(runDir, 'heartbeat')), false, 'no heartbeat once pay ended');
});

test('loadPayer reports an unreadable key file without echoing its path', () => {
  const keyFile = path.join(tmpdir(), 'no-such-dir', 'payer-secret.key');
  assert.throws(() => loadPayer('raw', { env: { PAYER_KEY_FILE: keyFile }, sourceAsset: 'eip155:42161/erc20:0x0' }), (err) => {
    assert.match(err.message, /^PAYER_KEY_FILE can't be read \(ENOENT\)$/);
    return true;
  });
});

// The config hand-off from env to the Privy signer.
const WALLET_KEY = keccak256(toUtf8Bytes('demo fake privy wallet, holds nothing'));
const WALLET_ADDRESS = privateKeyToAccount(WALLET_KEY).address;

// A local stand-in for Privy's wallet rpc that signs with viem and records what it received.
async function fakePrivy() {
  const account = privateKeyToAccount(WALLET_KEY);
  const seen = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    seen.push({ url: req.url, headers: req.headers });
    const td = JSON.parse(raw).params.typed_data;
    const signature = await account.signTypedData({ domain: td.domain, types: td.types, primaryType: td.primary_type, message: td.message });
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: { signature } }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, seen, close: () => server.close() };
}

const privyEnv = (apiUrl, over = {}) => ({
  GATEWAY_URL: 'http://127.0.0.1:9',
  FULFILLMENT_PROXY: '0x1FaF0000000000000000000000000000000000Aa',
  PAYER_ADDRESS: WALLET_ADDRESS,
  PRIVY_APP_ID: 'app-from-env',
  PRIVY_WALLET_ID: 'wallet-from-env',
  PRIVY_AUTHORIZATION: 'hsurr:from-env',
  PRIVY_API_URL: apiUrl,
  ...over,
});

test('--signer privy builds the Privy signer from the env, bound to the source chain', async () => {
  const privy = await fakePrivy();
  try {
    const payer = loadPayer('privy', config(privyEnv(privy.url)));
    const sm = (await preparedFor('you', {}, { payer: WALLET_ADDRESS })).sender_auth.signed_messages[0];

    // The token check uses SOURCE_ASSET's token, so this sign also shows loadPayer passes it.
    const { signature } = await payer.signer.forPayment({ deadlineAt: Date.now() + 10_000, maxAmount: 1_000_000n }).sign(sm);

    assert.equal(payer.address, WALLET_ADDRESS);
    assert.equal(payer.signer.network, 'eip155:42161');
    assert.match(signature, /^0x[0-9a-f]{130}$/);
    assert.equal(privy.seen[0].url, '/v1/wallets/wallet-from-env/rpc');
    assert.equal(privy.seen[0].headers.authorization, 'hsurr:from-env');
    assert.equal(privy.seen[0].headers['privy-app-id'], 'app-from-env');
  } finally {
    privy.close();
  }
});

for (const name of ['PAYER_ADDRESS', 'PRIVY_APP_ID', 'PRIVY_WALLET_ID']) {
  test(`--signer privy refuses to start without ${name}`, () => {
    assert.throws(() => loadPayer('privy', config(privyEnv('https://api.privy.io', { [name]: undefined }))), new RegExp(`: ${name} is not set$`));
  });
}

test('--signer privy refuses to start without PRIVY_AUTHORIZATION or PRIVY_APP_SECRET', () => {
  assert.throws(() => loadPayer('privy', config(privyEnv('https://api.privy.io', { PRIVY_AUTHORIZATION: undefined }))), /: PRIVY_APP_SECRET is not set$/);
});

test('--signer privy builds the Basic credential from PRIVY_APP_SECRET when PRIVY_AUTHORIZATION is unset', async () => {
  const privy = await fakePrivy();
  try {
    const payer = loadPayer('privy', config(privyEnv(privy.url, { PRIVY_AUTHORIZATION: undefined, PRIVY_APP_SECRET: 'secret-from-env' })));
    const sm = (await preparedFor('you', {}, { payer: WALLET_ADDRESS })).sender_auth.signed_messages[0];
    await payer.signer.forPayment({ deadlineAt: Date.now() + 10_000, maxAmount: 1_000_000n }).sign(sm);
    assert.equal(privy.seen[0].headers.authorization, `Basic ${Buffer.from('app-from-env:secret-from-env').toString('base64')}`);
  } finally {
    privy.close();
  }
});

// The credential goes to PRIVY_API_URL, so only https, or plain http on loopback for the rehearsal fake.
test('--signer privy refuses a PRIVY_API_URL that is neither https nor loopback', () => {
  assert.throws(() => loadPayer('privy', config(privyEnv('http://privy.example.com'))), /: PRIVY_API_URL must be https/);
  assert.doesNotThrow(() => loadPayer('privy', config(privyEnv('https://api.privy.io'))));
  assert.doesNotThrow(() => loadPayer('privy', config(privyEnv('http://127.0.0.1:8545'))));
});

test('--preview with --signer privy needs only PAYER_ADDRESS', () => {
  const env = { GATEWAY_URL: 'http://127.0.0.1:9', FULFILLMENT_PROXY: '0x1FaF0000000000000000000000000000000000Aa', PAYER_ADDRESS: WALLET_ADDRESS };
  assert.equal(payerAddress('privy', config(env)), WALLET_ADDRESS);
});

test('--signer privy binds the signer to the chain of SOURCE_ASSET', () => {
  const payer = loadPayer('privy', config(privyEnv('https://api.privy.io', { SOURCE_ASSET: 'eip155:8453/erc20:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' })));
  assert.equal(payer.signer.network, 'eip155:8453');
});

// One loopback server for pay() --signer privy: the merchant (you.com's saved 402), the Base RPC (the
// USDC domain), the gateway (production's recorded defaults, counting submits) and a Privy that answers
// every sign the way the real one answers a past privy-request-expiry (recorded 2026-11-20).
async function privyPayStub() {
  const fixture = (name) => JSON.parse(readFileSync(new URL(`../test/fixtures/${name}`, import.meta.url), 'utf8'));
  const saved = fixture('you-402.json');
  const defaults = { 'eip155:42161': fixture('defaults-eip155-42161.json'), 'eip155:8453': fixture('defaults-eip155-8453.json') };
  const usdc = new Interface(['function name() view returns (string)', 'function version() view returns (string)']);
  const seen = { privy: [], submits: 0 };
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const url = new URL(req.url, 'http://stub');
    const send = (status, body, headers = {}) => res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(typeof body === 'string' ? body : JSON.stringify(body));
    if (url.pathname === '/merchant') return send(saved.status, saved.body, saved.headers);
    if (url.pathname === '/base-rpc') {
      const { id, params } = JSON.parse(raw);
      const fn = usdc.parseTransaction({ data: params[0].data }).name;
      return send(200, { jsonrpc: '2.0', id, result: usdc.encodeFunctionResult(fn, [fn === 'name' ? 'USD Coin' : '2']) });
    }
    if (url.pathname === '/v1/defaults') return send(200, defaults[url.searchParams.get('chain_id')] ?? defaults['eip155:8453']);
    if (req.method === 'POST' && url.pathname === '/v1/payments') {
      seen.submits += 1;
      return send(500, { error: 'not in this test' });
    }
    if (url.pathname.startsWith('/privy/')) {
      seen.privy.push({ url: url.pathname, headers: req.headers });
      return send(401, { error: 'The request has expired. The `privy-request-expiry` header is invalid or older than the current time.' });
    }
    send(404, { error: 'not found', path: url.pathname });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, seen, close: () => server.close() };
}

test('pay asks for the quote window the config names, and binds the sign to it', async () => {
  const stub = await privyPayStub();
  const { runsDir } = tempCfg();
  Object.assign(process.env, privyEnv(`${stub.url}/privy`, { GATEWAY_URL: stub.url, FULFILLMENT_PROXY: FULFILLMENT_PROXY_0X1FAF, BASE_RPC_URLS: `${stub.url}/base-rpc`, PAY_X402_RUNS: runsDir }));
  try {
    const before = Date.now();
    const { runDir } = await pay(`${stub.url}/merchant`, { signerKind: 'privy' }, { ...config(), quoteWindowSeconds: 45 });
    const prepared = JSON.parse(readFileSync(path.join(runDir, 'prepared.json'), 'utf8'));
    const window = (Date.parse(prepared.quote_deadline) - before) / 1000;
    assert.ok(window > 44 && window < 47, `quote window ${window}s`);
    assert.equal(stub.seen.privy[0].headers['privy-request-expiry'], String(Date.parse(prepared.quote_deadline) - SUBMIT_MARGIN_MS));
  } finally {
    for (const name of ['PAYER_ADDRESS', 'PRIVY_APP_ID', 'PRIVY_WALLET_ID', 'PRIVY_AUTHORIZATION', 'PRIVY_API_URL']) delete process.env[name];
    stub.close();
  }
});

// The criterion "a sign that outlasts the quote window submits nothing": pay() binds the Privy signer to
// the quote deadline less the submit margin, which Privy gets as privy-request-expiry.
test('pay --signer privy binds the sign to the quote deadline less the submit margin, and submits nothing when Privy says it expired', async () => {
  const stub = await privyPayStub();
  const { runsDir } = tempCfg();
  Object.assign(process.env, privyEnv(`${stub.url}/privy`, { GATEWAY_URL: stub.url, FULFILLMENT_PROXY: FULFILLMENT_PROXY_0X1FAF, BASE_RPC_URLS: `${stub.url}/base-rpc`, PAY_X402_RUNS: runsDir }));
  try {
    const { code, runDir } = await pay(`${stub.url}/merchant`, { signerKind: 'privy' });
    assert.equal(code, 3);
    assert.match(readEvents(runDir).findLast((e) => e.event === 'outcome').error, /the quote window ran out before Privy signed; nothing was submitted/);
    assert.equal(nextStep(readEvents(runDir)), 'buy-again-ok');
    const prepared = JSON.parse(readFileSync(path.join(runDir, 'prepared.json'), 'utf8'));
    assert.equal(stub.seen.privy.length, 1);
    assert.equal(stub.seen.privy[0].headers['privy-request-expiry'], String(Date.parse(prepared.quote_deadline) - SUBMIT_MARGIN_MS));
    assert.equal(stub.seen.submits, 0);
  } finally {
    for (const name of ['PAYER_ADDRESS', 'PRIVY_APP_ID', 'PRIVY_WALLET_ID', 'PRIVY_AUTHORIZATION', 'PRIVY_API_URL']) delete process.env[name];
    stub.close();
  }
});

// A throw after the submit (a malformed authorization, a crash in the merchant send) may leave a
// deposit out: the run stays open to resume, never "buy again".
test('a failure after the submit leaves the run to resume; one before it says nothing was deposited', async () => {
  const cfg = tempCfg();
  const submitted = await claimRun(cfg, URL_A, { paying: true });
  submitted.event('submit', { requestId: 'r1' });
  assert.equal(recordFailure(submitted, new SyntaxError('Unexpected token in message_prehash')), 3);
  assert.equal(nextStep(submitted.events()), 'resume');
  assert.ok((await claimRun(cfg, URL_A, { paying: true })).earlier, 'it still blocks a second purchase');

  const early = await claimRun(tempCfg(), URL_A, { paying: true });
  assert.equal(recordFailure(early, new Error('the gateway did not answer the prepare')), 3);
  assert.equal(nextStep(early.events()), 'buy-again-ok');
});

/** Runs `fn` with the pay-x402 keys removed from process.env, restoring them after. */
async function withoutEnv(fn) {
  const keys = ['GATEWAY_URL', 'FULFILLMENT_PROXY', 'BASE_RPC_URLS', 'PAY_X402_RUNS', 'SOURCE_ASSET', 'SOURCE_LABEL'];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const k of keys) delete process.env[k];
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
}

test('pay takes its config as an argument and reads none of it from the environment', async () => {
  const server = createServer((_req, res) => res.end('free'));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { runsDir } = tempCfg();
  try {
    const cfg = config(offline(runsDir));
    const { runDir } = await withoutEnv(() => pay(`http://127.0.0.1:${server.address().port}/free`, { signerKind: 'raw' }, cfg));
    assert.equal(path.dirname(runDir), runsDir);
    const start = readEvents(runDir).find((e) => e.event === 'start');
    assert.equal(start.gateway, 'http://127.0.0.1:9', 'the run records the gateway it was made with');
    assert.equal(start.proxy, FULFILLMENT_PROXY_0X1FAF);
  } finally {
    server.close();
  }
});

test('resume refuses a config whose gateway or proxy differs from the one the run was made with, writing nothing', async () => {
  const { runsDir } = tempCfg();
  const made = { runsDir, gateway: 'http://127.0.0.1:9', proxy: FULFILLMENT_PROXY_0X1FAF };
  const run = await claimRun(made, URL_A, { paying: true });
  const before = readFileSync(path.join(run.dir, 'events.jsonl'), 'utf8');
  const env = { GATEWAY_URL: made.gateway, FULFILLMENT_PROXY: made.proxy, BASE_RPC_URLS: 'http://127.0.0.1:9', PAY_X402_RUNS: runsDir };

  for (const changed of [{ GATEWAY_URL: 'http://127.0.0.1:8' }, { FULFILLMENT_PROXY: '0x0000000000000000000000000000000000000001' }]) {
    await assert.rejects(resume(run.dir, config({ ...env, ...changed })), (err) => {
      assert.equal(err.reason, 'setup');
      assert.match(err.message, /was made with/);
      return true;
    });
  }
  assert.equal(readFileSync(path.join(run.dir, 'events.jsonl'), 'utf8'), before);
});

test('resume records a failure while it drives a run and returns the run, never throwing', async () => {
  const { runsDir } = tempCfg();
  useEnv(runsDir);
  const run = await claimRun({ runsDir }, URL_A, { paying: true });
  run.event('submit', { requestId: 'r1' });
  run.event('payment', { paymentId: '0xp' });
  // No 402.json: resume can't rebuild the merchant's request.
  const { code, runDir } = await resume(run.dir);
  assert.equal(code, 3);
  assert.equal(runDir, run.dir);
  assert.equal(nextStep(run.events()), 'resume', 'a deposit may be out: resume again, never buy again');
});

// Through the skill, one purchase at a time: the same URL spelled differently is another string,
// so the claim looks at every unfinished paying run, not only this URL's.
test('a claim across all URLs refuses while any paying run is unfinished, however its URL is spelled', async () => {
  const cfg = tempCfg();
  const first = await claimRun(cfg, URL_A, { paying: true, anyUrl: true });
  first.event('submit', { requestId: 'r1' });
  const respelled = 'https://API.you.com:443/v1/search?count=10&query=x';
  assert.equal((await claimRun(cfg, respelled, { paying: true, anyUrl: true })).earlier?.dir, first.dir);
  assert.equal((await claimRun(cfg, respelled, { paying: true })).earlier, undefined, 'the per-URL claim alone lets it through');
});

test('two claims across all URLs for different URLs at once: one starts, the other is pointed at it', async () => {
  const cfg = tempCfg();
  // beforeCreate widens the gap between the check and the start, which only the shared lock closes.
  const slow = { paying: true, anyUrl: true, beforeCreate: () => new Promise((r) => setTimeout(r, 50)) };
  const claims = await Promise.all([claimRun(cfg, URL_A, slow), claimRun(cfg, URL_B, slow)]);
  const started = claims.filter((c) => !c.earlier);
  assert.equal(started.length, 1);
  assert.equal(claims.find((c) => c.earlier).earlier.dir, started[0].dir);
});

test('pay across all URLs refuses while another URL has an unfinished purchase, returning that run', async () => {
  const cfg = tempCfg();
  const first = await claimRun(cfg, URL_A, { paying: true });
  first.event('submit', { requestId: 'r1' });
  const out = await pay(URL_B, { signerKind: 'raw', anyUrl: true }, config(offline(cfg.runsDir)));
  assert.deepEqual(out, { code: 1, runDir: first.dir, earlier: true });
  assert.equal(nextStep(readEvents(out.runDir)), 'resume');
  assert.equal(readdirSync(cfg.runsDir).filter((n) => !n.startsWith('.')).length, 1, 'no second run was started');
});

test('a failed purchase past its deadline does not block the next one', async () => {
  const cfg = tempCfg();
  const old = await claimRun(cfg, URL_A, { paying: true });
  old.event('prepared', { deadline: new Date(Date.now() - 10 * 60_000).toISOString() });
  old.event('submit', { requestId: 'r1' });
  old.event('outcome', { kind: 'failed' });
  assert.equal((await claimRun(cfg, URL_B, { paying: true, anyUrl: true })).earlier, undefined);
});

// A record cut off mid-line (a crash during a write) must not turn every later purchase into a
// SyntaxError the agent would read as "nothing happened, buy again".
test('a run record that cannot be read refuses the claim, naming its dir', async () => {
  const cfg = tempCfg();
  const broken = await claimRun(cfg, URL_A, { paying: true });
  writeFileSync(path.join(broken.dir, 'events.jsonl'), '{"event":"start","paying":true}\n{"event":"sub');
  await assert.rejects(claimRun(cfg, URL_B, { paying: true, anyUrl: true }), (err) => {
    assert.equal(err.reason, 'wallet-admin');
    assert.ok(err.message.includes(broken.dir), err.message);
    return true;
  });
});

/** What `fn` prints, stdout and stderr, as one string. */
const printed = async (fn) => (await captured(fn)).lines.join('\n');

test('pay and resume print the resume command the config names, and never the override', async () => {
  const cfg = tempCfg();
  const first = await claimRun(cfg, URL_A, { paying: true });
  first.event('submit', { requestId: 'r1' });
  first.beat();
  const skill = { ...config(offline(cfg.runsDir)), resumeCommand: 'node atum-pay.mjs resume' };

  const out = (await printed(() => pay(URL_B, { signerKind: 'raw', anyUrl: true }, skill))) + (await printed(() => resume(first.dir, skill)));
  assert.match(out, new RegExp(`node atum-pay\\.mjs resume ${first.dir}`));
  assert.doesNotMatch(out, /pay-x402 resume|--new-purchase/);
});

test('a claim that cannot get the lock says busy', { timeout: 15_000 }, async () => {
  const cfg = tempCfg();
  // A fresh lock held by someone else: the claim retries for about 5 s, then gives up.
  writeFileSync(path.join(cfg.runsDir, `.lock-${createHash('sha256').update('*').digest('hex').slice(0, 16)}`), '');
  await assert.rejects(claimRun(cfg, URL_A, { paying: true, anyUrl: true }), (err) => err.reason === 'busy');
});

// Error text can come from Privy or the gateway; it must not print a line of its own, such as a
// `next:` line the agent would read.
test('recordFailure prints an error as one line', async () => {
  const run = await claimRun(tempCfg(), URL_A, { paying: true });
  const out = await printed(() => recordFailure(run, new Error('Privy said: bad\nnext: buy-again-ok')));
  assert.equal(out.split('\n').length, 1, out);
  assert.doesNotMatch(out, /^next:/m);
});

// A Privy setting pay-x402 can't use is the setup's to fix, never "buy again".
test('a Privy setting the signer refuses is a setup problem', () => {
  const cfg = config({ ...offline(tempCfg().runsDir), PAYER_ADDRESS: WALLET_ADDRESS, PRIVY_APP_ID: 'app', PRIVY_WALLET_ID: 'wallet', PRIVY_AUTHORIZATION: 'hsurr:x', PRIVY_API_URL: 'http://privy.example' });
  assert.throws(() => loadPayer('privy', cfg), (err) => err.reason === 'setup' && /PRIVY_API_URL/.test(err.message));
  assert.throws(() => loadPayer('privy', config({ ...offline(tempCfg().runsDir) })), (err) => err.reason === 'setup' && /PAYER_ADDRESS/.test(err.message));
});

// The guard frees a run five minutes after its fulfillment deadline; an authorization still usable after
// that could pay the merchant while a new purchase pays again. finish passes the deadline on.
test('resume holds an authorization valid past the run deadline and never pays the merchant', { timeout: 30_000 }, async (t) => {
  const deadlineS = Math.floor(Date.now() / 1000) + 300;
  const fa = await authorizationFor(baseEntry(saved402('you')), { validBefore: deadlineS + 60 });
  const world = await stubWorld({ statuses: { '0xp': { status: 'pending', fulfillment_authorization: fa } } });
  t.after(() => world.close());
  const cfg = config({ ...offline(tempCfg().runsDir), GATEWAY_URL: world.url, BASE_RPC_URLS: world.rpcUrl });
  const run = await claimRun(cfg, world.merchantUrl, { paying: true });
  run.save('402.json', readFileSync(new URL('../test/fixtures/you-402.json', import.meta.url), 'utf8'));
  run.save('prepared.json', { fulfillment_deadline: new Date(deadlineS * 1000).toISOString() });
  run.event('submit', { requestId: 'r1' });
  run.event('payment', { paymentId: '0xp' });

  await captured(() => resume(run.dir, cfg));
  const result = readEvents(run.dir).findLast((e) => e.event === 'result');
  assert.equal(result.kind, 'held');
  assert.match(result.reason, /after the fulfillment deadline/);
  assert.ok(!world.requests.some((r) => r.path === '/item' && r.headers['payment-signature']), 'the merchant was never sent the payment');
});

// A buy paused before it prepared (a sleeping laptop, a stopped process) has a stale heartbeat, so a
// resume meanwhile records that nothing was deposited and releases the one-purchase guard. When the
// paused buy wakes it must not submit: a second buy may have passed the guard by then.
test('a pay that a resume released while it was paused submits nothing when it wakes', async () => {
  let release402;
  const hold402 = new Promise((resolve) => { release402 = resolve; });
  let submits = 0;
  const world = await stubWorld({
    privyKey: WALLET_KEY,
    hold402,
    statuses: { '0xp': { status: 'failed' } },
    onSubmit: () => {
      submits += 1;
      return { payment_id: '0xp', status: 'pending' };
    },
  });
  const { runsDir } = tempCfg();
  const cfg = config({ ...privyEnv(`${world.url}/privy`), GATEWAY_URL: world.url, FULFILLMENT_PROXY: FULFILLMENT_PROXY_0X1FAF, BASE_RPC_URLS: world.rpcUrl, PAY_X402_RUNS: runsDir });
  try {
    // A heartbeat that never refreshes: the process looks stopped.
    const paying = captured(() => pay(world.merchantUrl, { signerKind: 'privy', anyUrl: true, heartbeatMs: 3_600_000 }, cfg));
    for (let i = 0; i < 100 && !world.requests.some((r) => r.path === '/item'); i++) await new Promise((r) => setTimeout(r, 20));
    const runDir = path.join(runsDir, readdirSync(runsDir).find((n) => !n.startsWith('.')));
    const old = new Date(Date.now() - 60_000);
    utimesSync(path.join(runDir, 'heartbeat'), old, old);
    assert.equal((await resume(runDir, cfg)).code, 1);
    assert.deepEqual(readEvents(runDir).filter((e) => e.event === 'outcome').map((e) => e.kind), ['not-submitted'], 'the resume released it');

    release402();
    const { value, lines } = await paying;
    assert.equal(submits, 0, `nothing was submitted: ${lines.join(' | ')}`);
    assert.equal(value.code, 1);
    assert.equal(nextStep(readEvents(runDir)), 'buy-again-ok');
  } finally {
    world.close();
  }
});
