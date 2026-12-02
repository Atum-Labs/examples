// Rehearsal of the whole pay-x402 shell, run as a child process the way an agent runs it, against:
// - an anvil fork of Base mainnet (the token, the real @x402/evm verify and the merchant's settle);
// - a stock @x402/express 2.17 merchant serving you.com's exact entry, with the real facilitator;
// - a stub gateway that answers /v1/defaults from production's recorded answers, takes the signed
//   request, and after a few status polls returns a fulfillment_authorization signed by a fresh
//   settler key funded on the fork (the settler's real envelope shape, from test-support.mjs).
//
// Case 1: pay -> paid receipt, exit 0, payTo received the amount.
// Case 2: resume the same run after the merchant settled -> paid, the saved response shown again, exit 0.
// Case 3: kill the shell right after it signs -> a bare re-run is refused with the resume line -> resume
//         says it is still in progress until its heartbeat is stale -> resume re-submits the same saved request (one payment for its request id) and pays.
// Case 4: two runs for one URL started at the same moment -> one pays, the other is refused with the
//         resume line; one payment.
// Case 5: --signer privy against a local fake Privy (PRIVY_API_URL) -> paid receipt, exit 0.
// Case 6: the skill's entry point, atum-pay buy, with its own config.json and runs dir and a
//         surrogate-shaped credential -> paid, next: done, one payment, one line in atum-pay.log.
// Case 7: --signer privy where Privy answers only after the quote window -> the run stops before
//         submitting, with the quote window line, and no payment is created. It runs
//         last: it leaves the stub Privy slow.
//
// Run: node rehearsal/shell-rehearsal.mjs   (needs anvil; forks https://mainnet.base.org)
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, writeFileSync, readdirSync, readFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import assert from 'node:assert/strict';
import express from 'express';
import { Wallet, Interface } from 'ethers';
import { paymentMiddleware, x402ResourceServer } from '@x402/express';
import { ExactEvmScheme } from '@x402/evm/exact/server';
import { x402Facilitator } from '@x402/core/facilitator';
import { registerExactEvmScheme } from '@x402/evm/exact/facilitator';
import { toFacilitatorEvmSigner } from '@x402/evm';
import { createPublicClient, createWalletClient, defineChain, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { saved402, baseEntry, authorizationFor, BASE_USDC } from '../../kit/test/test-support.mjs';
import { main as atumPay } from '../atum-pay.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP = path.join(HERE, '..');
const FORK_URL = process.env.FORK_URL ?? 'https://mainnet.base.org';
// 8545/8546 belong to the dev stack's chains; refuse a port that already answers.
const PORT = Number(process.env.REHEARSAL_PORT ?? 18545);
const RPC = `http://127.0.0.1:${PORT}`;
const PROD_SETTLER = '0x228ccfC565b0eb65157bb07da7AaE11899079B9E';
const PROXY_0X1FAF = '0x1FaF7640110Fb09BaD288dBEf5B4f676b0eC1932';
const usdc = new Interface(['function transfer(address,uint256) returns (bool)', 'function balanceOf(address) view returns (uint256)']);

async function rpc(method, params = []) {
  const res = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const json = await res.json();
  if (json.error) throw new Error(`${method}: ${json.error.message}`);
  return json.result;
}
const balanceOf = async (who) => usdc.decodeFunctionResult('balanceOf', await rpc('eth_call', [{ to: BASE_USDC, data: usdc.encodeFunctionData('balanceOf', [who]) }, 'latest']))[0];
const blockTime = async () => Number((await rpc('eth_getBlockByNumber', ['latest', false])).timestamp);

async function startAnvil() {
  try {
    await rpc('eth_chainId');
    throw new Error(`port ${PORT} already answers JSON-RPC; refusing to touch another chain`);
  } catch (err) {
    if (String(err.message).includes('refusing')) throw err;
  }
  const anvil = spawn('anvil', ['--fork-url', FORK_URL, '--port', String(PORT), '--retries', '10', '--fork-retry-backoff', '1000', '--compute-units-per-second', '100'], { stdio: ['ignore', 'ignore', 'inherit'] });
  for (let i = 0; i < 60; i++) {
    try {
      if ((await rpc('eth_chainId')) !== '0x2105') { anvil.kill(); throw new Error('not Base'); }
      return anvil;
    } catch (err) {
      if (err.message === 'not Base') throw err;
      await sleep(500);
    }
  }
  anvil.kill();
  throw new Error('anvil did not start');
}

function facilitatorSigner(key) {
  const account = privateKeyToAccount(key);
  const chain = defineChain({ id: 8453, name: 'base-fork', nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
  const pub = createPublicClient({ chain, transport: http(RPC) });
  const wallet = createWalletClient({ account, chain, transport: http(RPC) });
  return toFacilitatorEvmSigner({
    address: account.address,
    readContract: (a) => pub.readContract(a),
    verifyTypedData: (a) => pub.verifyTypedData(a),
    writeContract: (a) => wallet.writeContract(a),
    sendTransaction: (a) => wallet.sendTransaction(a),
    waitForTransactionReceipt: (a) => pub.waitForTransactionReceipt(a),
    getCode: (a) => pub.getCode(a),
  });
}

/** A gateway that does what pay-x402 needs from one: defaults, submit, resolve, status. */
function stubGateway({ settler, entry }) {
  const defaults = {
    'eip155:42161': JSON.parse(readFixture('defaults-eip155-42161.json')),
    'eip155:8453': JSON.parse(readFixture('defaults-eip155-8453.json')),
  };
  const payments = new Map(); // request_id -> { id, polls, fa }
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://stub');
    const send = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.method === 'GET' && url.pathname === '/v1/defaults') return send(200, defaults[url.searchParams.get('chain_id')] ?? defaults['eip155:8453']);
    if (req.method === 'POST' && url.pathname === '/v1/payments') {
      let body = '';
      for await (const chunk of req) body += chunk;
      const request = JSON.parse(body);
      let payment = payments.get(request.request_id);
      // Like the real gateway: an idempotent replay is answered whatever its deadlines, but a new
      // payment past its quote deadline is refused.
      if (!payment && Date.parse(request.quote_deadline) < Date.now()) return send(400, { error: { code: 'QUOTE_DEADLINE_NOT_FUTURE' } });
      if (!payment) {
        server.created += 1;
        payment = { id: `0x${Buffer.from(request.request_id).toString('hex').padEnd(64, '0').slice(0, 64)}`, polls: 0 };
        payments.set(request.request_id, payment);
      }
      server.submits += 1;
      return send(202, { payment_id: payment.id, status: 'pending' });
    }
    if (req.method === 'GET' && url.pathname === '/v1/payments/resolve') {
      const payment = payments.get(url.searchParams.get('request_id'));
      return payment ? send(200, { payment_id: payment.id }) : send(404, { error_code: 'NOT_FOUND' });
    }
    const status = url.pathname.match(/^\/v1\/payments\/(0x[0-9a-f]+)\/status$/);
    if (req.method === 'GET' && status) {
      const payment = [...payments.values()].find((p) => p.id === status[1]);
      if (!payment) return send(404, { error_code: 'NOT_FOUND' });
      payment.polls += 1;
      const deposit = { transaction_hash: `0x${'d0'.repeat(32)}`, chain_id: 'eip155:42161' };
      if (payment.polls < 3) return send(200, { payment_id: payment.id, status: 'pending', transactions: payment.polls > 1 ? { deposit } : {} });
      payment.fa ??= await authorizationFor(entry, { signer: settler, validBefore: (await blockTime()) + 600, message: { nonce: `0x${payment.id.slice(2)}` } });
      return send(200, { payment_id: payment.id, status: 'pending', transactions: { deposit }, fulfillment_authorization: payment.fa });
    }
    send(404, { error_code: 'NOT_FOUND', path: url.pathname });
  });
  server.submits = 0;
  server.created = 0;
  return server;
}

/** Privy's wallet rpc for one wallet key, signing with viem after `delayMs` (an approval prompt). */
function fakePrivy(key) {
  const account = privateKeyToAccount(key);
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    server.requests += 1;
    await sleep(server.delayMs);
    if (res.destroyed) return;
    const td = JSON.parse(body).params.typed_data;
    const signature = await account.signTypedData({ domain: td.domain, types: td.types, primaryType: td.primary_type, message: td.message });
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ method: 'eth_signTypedData_v4', data: { signature, encoding: 'hex' } }));
  });
  server.delayMs = 0;
  server.requests = 0;
  return server;
}

function readFixture(name) {
  return readFileSync(path.join(APP, 'fixtures', name), 'utf8');
}
/** Runs pay-x402 like an agent would; `killWhen` kills it as soon as a line matches. */
function runShell(args, env, { killWhen } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(APP, 'pay-x402.mjs'), ...args], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    const onData = (chunk) => {
      out += chunk;
      process.stdout.write(chunk.toString().replace(/^/gm, '    | '));
      if (killWhen && killWhen.test(out)) child.kill('SIGKILL');
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('exit', (code, signal) => resolve({ code, signal, out }));
  });
}

const anvil = await startAnvil();
let merchant;
let gateway;
let privy;
try {
  const settler = Wallet.createRandom();
  assert.equal(await rpc('eth_getCode', [settler.address, 'latest']), '0x', 'the test settler must have no code');
  await rpc('anvil_setBalance', [PROD_SETTLER, '0xDE0B6B3A7640000']);
  await rpc('anvil_impersonateAccount', [PROD_SETTLER]);
  await rpc('eth_sendTransaction', [{ from: PROD_SETTLER, to: BASE_USDC, data: usdc.encodeFunctionData('transfer', [settler.address, 1_000_000n]) }]);
  await rpc('anvil_stopImpersonatingAccount', [PROD_SETTLER]);
  const facilitatorKey = Wallet.createRandom().privateKey;
  await rpc('anvil_setBalance', [new Wallet(facilitatorKey).address, '0xDE0B6B3A7640000']);

  const facilitator = new x402Facilitator();
  registerExactEvmScheme(facilitator, { signer: facilitatorSigner(facilitatorKey), networks: 'eip155:8453' });
  const you = baseEntry(saved402('you'));
  const server = new x402ResourceServer({
    getSupported: async () => facilitator.getSupported(),
    verify: (p, r) => facilitator.verify(p, r),
    settle: (p, r) => facilitator.settle(p, r),
  }).register('eip155:8453', new ExactEvmScheme());
  const app = express();
  app.use(paymentMiddleware({
    'GET /search': {
      accepts: { scheme: 'exact', network: you.network, payTo: you.payTo, price: { amount: you.amount, asset: you.asset, extra: you.extra }, maxTimeoutSeconds: you.maxTimeoutSeconds },
      description: 'rehearsal you.com',
    },
  }, server));
  app.get('/search', (_req, res) => res.json({ results: { web: [{ title: 'rehearsal result' }] } }));
  await new Promise((resolve) => { merchant = app.listen(0, resolve); });
  const merchantUrl = `http://127.0.0.1:${merchant.address().port}/search?query=x`;

  gateway = stubGateway({ settler, entry: you });
  await new Promise((resolve) => gateway.listen(0, resolve));

  // A payer key outside the app dir (pay-x402 refuses one inside it), holding nothing anywhere.
  const scratch = mkdtempSync(path.join(tmpdir(), 'pay-x402-rehearsal-'));
  const keyFile = path.join(scratch, 'payer.key');
  writeFileSync(keyFile, Wallet.createRandom().privateKey, { mode: 0o600 });
  const runs = path.join(scratch, 'runs');
  const env = {
    GATEWAY_URL: `http://127.0.0.1:${gateway.address().port}`,
    FULFILLMENT_PROXY: PROXY_0X1FAF,
    BASE_RPC_URLS: RPC,
    PAYER_KEY_FILE: keyFile,
    PAY_X402_RUNS: runs,
  };

  console.log('case 1: pay');
  const before = await balanceOf(you.payTo);
  const one = await runShell([merchantUrl], env);
  assert.equal(one.code, 0, 'case 1 exits 0');
  assert.match(one.out, /paid: the merchant settled on Base  https:\/\/basescan\.org\/tx\/0x[0-9a-f]{64}/);
  assert.match(one.out, /rehearsal result/);
  assert.equal(await balanceOf(you.payTo) - before, BigInt(you.amount));
  const firstRun = path.join(runs, readdirSync(runs).sort()[0]);

  console.log('case 2: resume the paid run');
  const two = await runShell(['resume', firstRun], env);
  assert.equal(two.code, 0, 'case 2 exits 0');
  assert.match(two.out, /^paid/m);
  // The first send saved the merchant's response in the run dir, so the resume shows it again.
  assert.match(two.out, /rehearsal result/);
  assert.doesNotMatch(two.out, /never sent/);

  console.log('case 3: killed after signing, then resumed');
  const submitsBefore = gateway.submits;
  const createdBefore = gateway.created;
  const three = await runShell([merchantUrl], env, { killWhen: /signed the deposit/ });
  assert.equal(three.signal, 'SIGKILL');
  const thirdRun = path.join(runs, readdirSync(runs).sort().at(-1));
  const again = await runShell([merchantUrl], env);
  assert.equal(again.code, 1, 'a bare re-run is refused');
  assert.match(again.out, new RegExp(`pay-x402 resume ${thirdRun.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  // The killed run's heartbeat is still fresh: resume leaves it alone until it goes stale.
  const early = await runShell(['resume', thirdRun], env);
  assert.equal(early.code, 1);
  assert.match(early.out, /still in progress/);
  const stale = new Date(Date.now() - 60_000);
  utimesSync(path.join(thirdRun, 'heartbeat'), stale, stale);
  const resumed = await runShell(['resume', thirdRun], env);
  assert.equal(resumed.code, 0, 'case 3 resume exits 0');
  assert.match(resumed.out, /paid: the merchant settled on Base/);
  // One payment created for the whole case, however many times the request was submitted.
  assert.equal(gateway.created - createdBefore, 1, 'exactly one payment');
  assert.ok(gateway.submits > submitsBefore, 'the run was submitted');
  console.log('case 4: two runs for one URL at once');
  const createdBefore4 = gateway.created;
  const both = await Promise.all([runShell([`${merchantUrl}&case=4`], env), runShell([`${merchantUrl}&case=4`], env)]);
  const codes = both.map((r) => r.code).sort();
  assert.deepEqual(codes, [0, 1], 'one pays, one is refused');
  assert.match(both.find((r) => r.code === 1).out, /an earlier purchase from this URL is unfinished/);
  assert.equal(gateway.created - createdBefore4, 1, 'exactly one payment');

  const privyKey = Wallet.createRandom().privateKey;
  privy = fakePrivy(privyKey);
  await new Promise((resolve) => privy.listen(0, '127.0.0.1', resolve));
  const privyEnv = {
    GATEWAY_URL: env.GATEWAY_URL,
    FULFILLMENT_PROXY: PROXY_0X1FAF,
    BASE_RPC_URLS: RPC,
    PAY_X402_RUNS: runs,
    PAYER_ADDRESS: new Wallet(privyKey).address,
    PRIVY_API_URL: `http://127.0.0.1:${privy.address().port}`,
    PRIVY_APP_ID: 'rehearsal-app',
    PRIVY_WALLET_ID: 'rehearsal-wallet',
    PRIVY_AUTHORIZATION: 'Basic cmVoZWFyc2FsOnNlY3JldA==',
  };

  console.log('case 5: pay with --signer privy');
  const beforePrivy = await balanceOf(you.payTo);
  const createdBeforePrivy = gateway.created;
  const privyPaid = await runShell([`${merchantUrl}&case=5`, '--signer', 'privy'], privyEnv);
  assert.equal(privyPaid.code, 0, 'case 5 exits 0');
  assert.match(privyPaid.out, new RegExp(`signed the deposit as ${privyEnv.PAYER_ADDRESS}`));
  assert.match(privyPaid.out, /paid: the merchant settled on Base/);
  assert.equal(await balanceOf(you.payTo) - beforePrivy, BigInt(you.amount));
  assert.equal(gateway.created - createdBeforePrivy, 1, 'one payment');
  assert.equal(privy.requests, 1, 'one sign');

  console.log('case 6: buy through atum-pay, the skill entry point');
  const skillRuns = path.join(scratch, 'skill-runs');
  const configPath = path.join(scratch, 'config.json');
  writeFileSync(configPath, JSON.stringify({
    GATEWAY_URL: env.GATEWAY_URL,
    FULFILLMENT_PROXY: PROXY_0X1FAF,
    BASE_RPC_URLS: RPC,
    PAY_X402_RUNS: skillRuns,
    PAYER_ADDRESS: privyEnv.PAYER_ADDRESS,
    PRIVY_API_URL: privyEnv.PRIVY_API_URL,
    PRIVY_APP_ID: privyEnv.PRIVY_APP_ID,
    PRIVY_WALLET_ID: privyEnv.PRIVY_WALLET_ID,
  }));
  const beforeSkill = await balanceOf(you.payTo);
  const createdBeforeSkill = gateway.created;
  const skillLines = [];
  const skillCode = await atumPay(['buy', `${merchantUrl}&case=7`], {
    env: { PRIVY_AUTHORIZATION: 'hsurr:rehearsal-surrogate' },
    configPath,
    out: (line) => { skillLines.push(line); console.log(`    | ${line}`); },
  });
  assert.equal(skillCode, 0, 'case 6 exits 0');
  assert.equal(skillLines.at(-1), 'next: done');
  assert.equal(await balanceOf(you.payTo) - beforeSkill, BigInt(you.amount));
  assert.equal(gateway.created - createdBeforeSkill, 1, 'one payment');
  const skillLog = readFileSync(path.join(skillRuns, 'atum-pay.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(skillLog.map((e) => [e.command, e.next, e.code]), [['buy', 'next: done', 0]]);

  console.log('case 7: Privy answers after the quote window');
  privy.delayMs = 25_000;
  const createdBeforeSlow = gateway.created;
  const privySlow = await runShell([`${merchantUrl}&case=6`, '--signer', 'privy'], privyEnv);
  assert.notEqual(privySlow.code, 0, 'case 7 fails');
  assert.match(privySlow.out, /the quote window ran out waiting for Privy/);
  assert.doesNotMatch(privySlow.out, /signed the deposit/);
  assert.equal(gateway.created - createdBeforeSlow, 0, 'nothing submitted');
  console.log('shell rehearsal passed');
} finally {
  merchant?.close();
  gateway?.close();
  privy?.closeAllConnections?.();
  privy?.close();
  anvil.kill();
}
