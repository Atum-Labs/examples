// A second stack built from the kit, used only here: a shell skill (no agent runtime, no Privy) that pays from a raw
// key file. It proves a new demo needs only its own stack file: the same purchase flow, merchant adapter
// and skill command, with another wallet adapter, settings and wallet report.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Interface, Wallet, keccak256, toUtf8Bytes } from 'ethers';
import { skillCommand } from '../agent/skill-command.mjs';
import { rawKeyWallet, rawKeySigner } from '../wallets/raw-key/raw-key-wallet.mjs';
import { jsonRpc } from '../json-rpc.mjs';
import { units } from '../text.mjs';
import { stubWorld, captured, testPurchaseConfig, preparedFor, FULFILLMENT_PROXY_0X1FAF, TEST_SOURCE, PRODUCTION_DEPOSIT_PINS } from './test-support.mjs';

const PAYER_KEY = keccak256(toUtf8Bytes('second stack test payer, holds nothing'));
const PAYER = new Wallet(PAYER_KEY).address;
const erc20 = new Interface(['function balanceOf(address) view returns (uint256)']);

/** The shell stack installed in `appDir`: its settings file, the skill command, and the key file outside it. */
function shellStack(world, { usdcRpc = world.rpcUrl, extraCommands } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'shell-stack-'));
  const appDir = path.join(root, 'app');
  mkdirSync(appDir);
  const keyFile = path.join(root, 'payer.key');
  writeFileSync(keyFile, `${PAYER_KEY}\n`);
  const settings = {
    GATEWAY_URL: world.url,
    FULFILLMENT_PROXY: FULFILLMENT_PROXY_0X1FAF,
    BASE_RPC_URLS: world.rpcUrl,
    SOURCE_RPC_URL: usdcRpc,
    PAY_X402_RUNS: path.join(root, 'runs'),
    PAYER_KEY_FILE: keyFile,
  };
  const configPath = path.join(appDir, 'settings.json');
  writeFileSync(configPath, JSON.stringify(settings));
  const wallet = rawKeyWallet({ appDir });
  const purchaseConfig = (s) => testPurchaseConfig(s, { wallet });
  const { main } = skillCommand({
    name: 'shell-pay',
    command: 'node shell-pay.mjs',
    resumeCommand: 'node shell-pay.mjs resume',
    configPath,
    settingsProblems: (s) => ['GATEWAY_URL', 'FULFILLMENT_PROXY', 'PAY_X402_RUNS', 'PAYER_KEY_FILE'].filter((key) => !s[key]).map((key) => `${key} is not set`),
    envProblems: () => [],
    buyProblems: () => [],
    runsDir: (s) => s.PAY_X402_RUNS,
    purchaseConfig,
    async walletReport(s) {
      const address = wallet.address(purchaseConfig(s));
      const usdc = BigInt(await jsonRpc(s.SOURCE_RPC_URL, 'eth_call', [{ to: TEST_SOURCE.token, data: erc20.encodeFunctionData('balanceOf', [address]) }, 'latest']));
      return { heading: `wallet ${address} on ${TEST_SOURCE.chainName}`, lines: [`${TEST_SOURCE.symbol} ${units(usdc, TEST_SOURCE.decimals)}`], problems: usdc ? [] : [`the wallet holds no ${TEST_SOURCE.symbol}`] };
    },
    extraCommands,
  });
  const run = async (...argv) => {
    const { value: code, lines } = await captured((lines) => main(argv, { env: {}, out: (line) => lines.push(line) }));
    return { code, lines, text: lines.join('\n'), last: lines.at(-1) };
  };
  return { run, settings };
}

test('the second stack reports its raw-key wallet and says done', async (t) => {
  const world = await stubWorld({ usdc: 250_000n });
  t.after(() => world.close());
  const { run } = shellStack(world);
  const { code, lines, last } = await run('balance');
  assert.equal(code, 0, lines.join(' | '));
  assert.deepEqual(lines.slice(0, 2), [`wallet ${PAYER} on Arbitrum`, 'USDC 0.250000']);
  assert.equal(last, 'next: done');
});

test('the second stack previews the quote with nothing signed, then says ask then buy', async (t) => {
  const world = await stubWorld();
  t.after(() => world.close());
  const { run } = shellStack(world);
  const { code, text, last } = await run('preview', world.merchantUrl);
  assert.equal(code, 0, text);
  assert.match(text, /The merchant requests 0\.005000 USDC on Base/);
  assert.match(text, /preview only: nothing was signed or paid/);
  assert.equal(last, 'next: ask-then-buy');
  assert.equal(world.requests.some((r) => r.path === '/v1/payments'), false, 'nothing submitted');
});

test('the second stack signs the deposit with its raw key, submits it, and follows the payment to its outcome', async (t) => {
  let submitted;
  const world = await stubWorld({
    onSubmit: (body) => {
      submitted = body;
      return { payment_id: '0xp', status: 'pending' };
    },
    statuses: { '0xp': { status: 'failed', error: { code: 'NO_FULFILLMENT', retry_classification: 'RETRY_WITH_NEW_IDENTIFIER' } } },
  });
  t.after(() => world.close());
  const { run, settings } = shellStack(world);
  const buy = await run('buy', world.merchantUrl);
  assert.ok(submitted, `the buy reached the submit: ${buy.text}`);
  assert.match(buy.text, new RegExp(`Deposit signed by ${PAYER}`));
  assert.equal(buy.last, 'next: buy-again-ok', buy.text);

  const runDir = buy.lines.find((l) => l.startsWith('run: ')).slice('run: '.length);
  assert.equal(JSON.parse(readFileSync(path.join(runDir, 'prepared.json'), 'utf8')).source.account.toLowerCase(), PAYER.toLowerCase());
  assert.match(buy.text, new RegExp(`node shell-pay\\.mjs resume ${runDir}`), 'the purchase names this stack\'s resume');

  const status = await run('status', runDir);
  assert.match(status.text, /payment 0xp/);
  assert.equal(status.last, 'next: buy-again-ok');
  assert.ok(existsSync(path.join(settings.PAY_X402_RUNS, 'shell-pay.log')), 'the log is named for the stack');
});

// The SDK takes the escrow from the gateway's /v1/defaults, so a wrong or intercepted gateway could
// name its own: the raw-key wallet must refuse to sign that deposit, as the Privy one does.
test('the second stack refuses to sign a deposit to an escrow the gateway named, and submits nothing', async (t) => {
  const world = await stubWorld({
    defaultsOver: { escrow_contract: '0x000000000000000000000000000000000000dEaD' },
    onSubmit: () => ({ payment_id: '0xp', status: 'pending' }),
    statuses: { '0xp': { status: 'failed', error: { code: 'NO_FULFILLMENT', retry_classification: 'RETRY_WITH_NEW_IDENTIFIER' } } },
  });
  t.after(() => world.close());
  const { run } = shellStack(world);
  const { code, text } = await run('buy', world.merchantUrl);
  assert.match(text, /refusing to sign: the deposit pays 0x000000000000000000000000000000000000dEaD, not the escrow contract 0x815d450F443466d52D3c1fB7a57D74D463D1E6F0/);
  assert.doesNotMatch(text, /Deposit signed by/);
  assert.notEqual(code, 0);
  assert.equal(world.requests.some((r) => r.path === '/v1/payments'), false, 'nothing submitted');
});

test('the raw-key signer refuses to sign unless bound with forPayment', async () => {
  const sm = (await preparedFor('you', {}, { payer: PAYER })).sender_auth.signed_messages[0];
  const signer = rawKeySigner({ sign: async () => assert.fail('the SDK signer was reached') }, { network: TEST_SOURCE.network, token: TEST_SOURCE.token, pins: PRODUCTION_DEPOSIT_PINS });
  await assert.rejects(signer.sign(sm), /refusing to sign: no max amount \(use forPayment\)/);
  await assert.rejects(signer.forPayment({ maxAmount: 5049n }).sign(sm), /refusing to sign: the deposit takes 5050, more than the payment's max 5049/);
});

test('the second stack keeps its key out of the app folder', async (t) => {
  const world = await stubWorld();
  t.after(() => world.close());
  const { run, settings } = shellStack(world);
  const appDir = path.dirname(settings.PAY_X402_RUNS);
  const inside = path.join(appDir, 'app', 'payer.key');
  writeFileSync(inside, `${PAYER_KEY}\n`);
  writeFileSync(path.join(appDir, 'app', 'settings.json'), JSON.stringify({ ...settings, PAYER_KEY_FILE: inside }));
  const { code, text, last } = await run('buy', world.merchantUrl);
  assert.match(text, /PAYER_KEY_FILE is inside the app directory/);
  assert.doesNotMatch(text, new RegExp(PAYER_KEY.slice(2, 18)), 'never the key');
  assert.equal(last, 'next: fix-setup', 'a setup problem, not one a new purchase fixes');
  assert.notEqual(code, 0);
  assert.equal(world.requests.some((r) => r.path === '/v1/payments'), false, 'nothing submitted');
});

// A stack's own command (the install's, say) runs like the kit's: only over checked settings, and always
// ending on one next: line, fix-setup when it throws.
test('a stack\'s extra command runs with the checked settings, ends on its own next: line, and says fix the setup when it throws', async (t) => {
  const world = await stubWorld();
  t.after(() => world.close());
  const seen = [];
  const { run, settings } = shellStack(world, {
    extraCommands: {
      hello: async (s, out) => { seen.push(s); out('hello'); out('next: done'); return 0; },
      broken: async () => { throw new Error('the key file is missing'); },
    },
  });
  assert.deepEqual(await run('hello'), { code: 0, lines: ['hello', 'next: done'], text: 'hello\nnext: done', last: 'next: done' });
  assert.deepEqual(seen, [settings]);
  const broken = await run('broken');
  assert.equal(broken.code, 2);
  assert.deepEqual(broken.lines, ['the key file is missing', 'next: fix-setup']);
  const unknown = await run('toString');
  assert.equal(unknown.lines[0], 'usage: node shell-pay.mjs balance | preview <url> | buy <url> | resume <run-dir> | status <run-dir> | hello | broken');
  assert.equal(unknown.last, 'next: fix-setup');
});

test('a stack\'s extra command does not run over settings that fail their check', async (t) => {
  const world = await stubWorld();
  t.after(() => world.close());
  let ran = false;
  const { run, settings } = shellStack(world, { extraCommands: { hello: async () => { ran = true; return 0; } } });
  writeFileSync(path.join(path.dirname(settings.PAYER_KEY_FILE), 'app', 'settings.json'), JSON.stringify({ ...settings, PAYER_KEY_FILE: '' }));
  const { code, last } = await run('hello');
  assert.equal(code, 2);
  assert.equal(last, 'next: fix-setup');
  assert.equal(ran, false);
});
