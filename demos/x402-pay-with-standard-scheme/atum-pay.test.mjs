// Tests for atum-pay: the one command the agent skill runs. Its config comes from config.json, every
// outcome ends with one `next:` line, and nothing it refuses reaches the network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readdirSync, mkdirSync, readFileSync, chmodSync, existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Wallet, keccak256, toUtf8Bytes } from 'ethers';
import { main, envProblems, stepLine } from './atum-pay.mjs';
import { stubWorld, captured, TEST_KEYS_DIR } from '../kit/test/test-support.mjs';
import { claimRun } from '../kit/runs/run-record.mjs';
import { authorizationKey, publicKeyOf } from '../kit/wallets/privy/privy-auth.mjs';

const SKILL_DIR = path.dirname(fileURLToPath(import.meta.url));

/** Fails the test on any network call, and counts them. */
function noNetwork(t) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    calls.push(String(url));
    throw new Error(`unexpected fetch ${url}`);
  });
  return calls;
}

/**
 * Runs main and returns its exit code and every line printed (its own and pay-x402's). Every command
 * ends with exactly one `next:` line, and it is the last one.
 */
async function run(argv, opts) {
  const { value: code, lines } = await captured((lines) => main(argv, { out: (line) => lines.push(line), ...opts }));
  assert.equal(lines.filter((l) => l.startsWith('next: ')).length, 1, `one next: line for ${argv.join(' ')}: ${lines.join(' | ')}`);
  assert.match(lines.at(-1), /^next: /, `the next: line comes last for ${argv.join(' ')}`);
  return { code, lines, last: lines.at(-1) };
}

test('without config.json every command says fix the setup, and calls nothing', async (t) => {
  const calls = noNetwork(t);
  const configPath = path.join(mkdtempSync(path.join(tmpdir(), 'atum-pay-')), 'config.json');
  for (const argv of [['balance'], ['preview', 'https://merchant.example/item'], ['buy', 'https://merchant.example/item']]) {
    const { code, last, lines } = await run(argv, { env: {}, configPath });
    assert.equal(code, 2, argv[0]);
    assert.equal(last, 'next: fix-setup', argv[0]);
    assert.match(lines.join('\n'), /config\.json/, argv[0]);
  }
  assert.deepEqual(calls, []);
});

const PROXY = '0x1FaF7640110Fb09BaD288dBEf5B4f676b0eC1932';

/** A valid config.json (with `overrides`) in a fresh dir, with its runs dir outside the skill. */
function writeConfig(overrides = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'atum-pay-'));
  const settings = {
    GATEWAY_URL: 'http://127.0.0.1:9',
    FULFILLMENT_PROXY: PROXY,
    PAYER_ADDRESS: '0x85A0bcaA77C855A0F48f0c589642F35062A47F85',
    PRIVY_APP_ID: 'app-id',
    PRIVY_WALLET_ID: 'wallet-id',
    PAY_X402_RUNS: path.join(dir, 'runs'),
    PRIVY_KEYS_DIR: TEST_KEYS_DIR,
    BASE_RPC_URLS: 'http://127.0.0.1:9',
    ARBITRUM_RPC_URL: 'http://127.0.0.1:9',
    ...overrides,
  };
  const configPath = path.join(dir, 'config.json');
  writeFileSync(configPath, JSON.stringify(settings));
  return { configPath, settings };
}

// config.json is checked whole before anything runs: a missing or ill-formed value would otherwise
// surface mid-purchase as a step that loops (buy again, retry). The proxy is the value whose typo
// costs a deposit, and the gateway's own check can't catch it. Runs inside the skill folder split
// across its copies and vanish on a re-install; the one-purchase-at-a-time guard reads them.
test('a config.json value missing or ill-formed is refused before any call, naming it', async (t) => {
  const calls = noNetwork(t);
  const cases = [
    [{ FULFILLMENT_PROXY: '0x1FaF7640110Fb09BaD288dBEf5B4f676b0eC1933' }, 'FULFILLMENT_PROXY'],
    [{ PAY_X402_RUNS: 'runs' }, 'PAY_X402_RUNS'],
    [{ PAY_X402_RUNS: path.join(SKILL_DIR, 'runs') }, 'PAY_X402_RUNS'],
    [{ PAY_X402_RUNS: SKILL_DIR }, 'PAY_X402_RUNS'],
    [{ PRIVY_KEYS_DIR: undefined }, 'PRIVY_KEYS_DIR'],
    [{ PRIVY_KEYS_DIR: 'keys' }, 'PRIVY_KEYS_DIR'],
    [{ PRIVY_KEYS_DIR: path.join(SKILL_DIR, 'keys') }, 'PRIVY_KEYS_DIR'],
    [{ GATEWAY_URL: undefined }, 'GATEWAY_URL'],
    [{ GATEWAY_URL: 'http://gateway.example' }, 'GATEWAY_URL'],
    [{ GATEWAY_URL: 'not a url' }, 'GATEWAY_URL'],
    [{ PAYER_ADDRESS: undefined }, 'PAYER_ADDRESS'],
    [{ PAYER_ADDRESS: '0x1234' }, 'PAYER_ADDRESS'],
    [{ PRIVY_APP_ID: undefined }, 'PRIVY_APP_ID'],
    [{ PRIVY_WALLET_ID: '' }, 'PRIVY_WALLET_ID'],
    [{ PRIVY_API_URL: 'http://privy.example' }, 'PRIVY_API_URL'],
    [{ BASE_RPC_URLS: 'not a url' }, 'BASE_RPC_URLS'],
    [{ BASE_RPC_URLS: 'https://base.example,http://base.example' }, 'BASE_RPC_URLS'],
    [{ ARBITRUM_RPC_URL: 'ftp://arbitrum.example' }, 'ARBITRUM_RPC_URL'],
  ];
  for (const [override, key] of cases) {
    const { configPath } = writeConfig(override);
    for (const argv of [['balance'], ['buy', 'https://merchant.example/item']]) {
      const { code, last, lines } = await run(argv, { env: { PRIVY_AUTHORIZATION: 'hsurr:test-surrogate' }, configPath });
      const label = `${argv[0]} ${JSON.stringify(override)}`;
      assert.equal(code, 2, label);
      assert.equal(last, 'next: fix-setup', label);
      assert.match(lines.join('\n'), new RegExp(key), label);
    }
  }
  assert.deepEqual(calls, []);
});

test('a config.json that is not an object says fix the setup', async (t) => {
  const calls = noNetwork(t);
  const { configPath } = writeConfig();
  for (const content of ['null', '[]', '"x"']) {
    writeFileSync(configPath, content);
    // A key in the environment too: it is compared with config.json's, which isn't there.
    const { code, last } = await run(['balance'], { env: { GATEWAY_URL: 'https://gateway.example' }, configPath });
    assert.equal(code, 2, content);
    assert.equal(last, 'next: fix-setup', content);
  }
  assert.deepEqual(calls, []);
});

// The agent could export any of these; the run must use config.json's values or none.
test('an environment value that differs from config.json is refused, one key at a time', async (t) => {
  const calls = noNetwork(t);
  const { configPath, settings } = writeConfig();
  const differing = {
    GATEWAY_URL: 'http://127.0.0.1:8',
    FULFILLMENT_PROXY: '0x0000000000000000000000000000000000000001',
    PAYER_ADDRESS: '0x0000000000000000000000000000000000000002',
    PAY_X402_RUNS: '/tmp/elsewhere',
    BASE_RPC_URLS: 'http://127.0.0.1:7',
    ARBITRUM_RPC_URL: 'http://127.0.0.1:6',
    SOURCE_ASSET: 'eip155:1/erc20:0x0',
    SOURCE_LABEL: 'something else',
    PRIVY_APP_ID: 'other-app',
    PRIVY_WALLET_ID: 'other-wallet',
    PRIVY_API_URL: 'http://127.0.0.1:5',
    PAYER_KEY_FILE: '/tmp/key',
    PRIVY_KEYS_DIR: '/tmp/other-keys',
    // The client package reads these on the signing path.
    _PR_LD_SIGNING_CONTEXTS_DIR: '/nonexistent',
    _LD_SIGNING_CONTEXTS_DIR: '/nonexistent',
    _LD_DATA_INTEGRITY_CONTEXTS_DIR: '/nonexistent',
  };
  for (const [key, value] of Object.entries(differing)) {
    const { code, last, lines } = await run(['balance'], { env: { [key]: value }, configPath });
    assert.equal(code, 2, key);
    assert.equal(last, 'next: fix-setup', key);
    assert.match(lines.join('\n'), new RegExp(key), key);
  }
  assert.deepEqual(calls, []);
  // The same value as config.json is fine (say, a shell that exported it once).
  assert.deepEqual(envProblems({ GATEWAY_URL: settings.GATEWAY_URL, FULFILLMENT_PROXY: PROXY.toLowerCase(), HTTPS_PROXY: 'http://proxy:3128' }, settings), []);
});

test('buy needs a surrogate for the Privy credential, and refuses the real Basic value', async (t) => {
  const calls = noNetwork(t);
  const { configPath } = writeConfig();
  const missing = await run(['buy', 'https://merchant.example/item'], { env: {}, configPath });
  assert.equal(missing.code, 2);
  assert.equal(missing.last, 'next: fix-setup');
  assert.match(missing.lines.join('\n'), /fetch a fresh surrogate for the Privy credential into PRIVY_AUTHORIZATION/);

  for (const value of ['Basic YXBwOnNlY3JldA==', '  basic YXBwOnNlY3JldA==', 'BASIC YXBwOnNlY3JldA==']) {
    const real = await run(['buy', 'https://merchant.example/item'], { env: { PRIVY_AUTHORIZATION: value }, configPath });
    assert.equal(real.code, 2, value);
    assert.equal(real.last, 'next: fix-setup', value);
    assert.doesNotMatch(real.lines.join('\n'), /YXBwOnNlY3JldA/, 'never echoes the credential');
  }
  assert.deepEqual(calls, []);
});

test('preview shows the quote with the configured source, names the pinned proxy, and says ask then buy', async (t) => {
  const world = await stubWorld();
  t.after(() => world.close());
  const { configPath } = writeConfig({ GATEWAY_URL: world.url, BASE_RPC_URLS: world.rpcUrl, SOURCE_LABEL: 'USDC on Arbitrum (test label)' });
  const { code, lines, last } = await run(['preview', world.merchantUrl], { env: {}, configPath });
  const text = lines.join('\n');
  assert.equal(code, 0, text);
  assert.match(text, /you pay +0\.005001 USDC on Arbitrum \(test label\)/);
  assert.equal(last, 'next: ask-then-buy');
  const quote = world.requests.find((r) => r.path === '/v1/payments/quote-requests');
  assert.equal(quote.body.fulfillment_proxy, PROXY);
});

test('a buy after a preview of the same URL is not refused, and a refused Privy credential says fix the setup', async (t) => {
  const world = await stubWorld();
  t.after(() => world.close());
  const { configPath } = writeConfig({ GATEWAY_URL: world.url, BASE_RPC_URLS: world.rpcUrl, PRIVY_API_URL: `${world.url}/privy` });
  assert.equal((await run(['preview', world.merchantUrl], { env: {}, configPath })).last, 'next: ask-then-buy');
  const { lines, last } = await run(['buy', world.merchantUrl], { env: { PRIVY_AUTHORIZATION: 'hsurr:test-surrogate' }, configPath });
  const sign = world.requests.find((r) => r.path.startsWith('/privy/'));
  assert.ok(sign, 'the buy got as far as signing');
  assert.equal(sign.path, '/privy/v1/wallets/wallet-id/rpc', 'the wallet id from config.json');
  assert.equal(sign.headers['privy-app-id'], 'app-id', 'the app id from config.json');
  assert.equal(sign.headers.authorization, 'hsurr:test-surrogate', 'the surrogate, sent as given');
  assert.match(lines.join('\n'), /Privy refused the credential/);
  assert.equal(last, 'next: fix-setup');
});

test('a buy while another purchase is unfinished points at it, whatever its URL, and starts nothing', async (t) => {
  const world = await stubWorld();
  t.after(() => world.close());
  const { configPath, settings } = writeConfig({ GATEWAY_URL: world.url, BASE_RPC_URLS: world.rpcUrl, PRIVY_API_URL: `${world.url}/privy` });
  const first = await claimRun({ runsDir: settings.PAY_X402_RUNS, gateway: world.url, proxy: PROXY }, 'https://other.example/thing', { paying: true });
  first.event('submit', { requestId: 'r1' });
  const { code, last, lines } = await run(['buy', world.merchantUrl], { env: { PRIVY_AUTHORIZATION: 'hsurr:test-surrogate' }, configPath });
  assert.equal(code, 1);
  assert.equal(last, `next: resume ${first.dir}`);
  // SKILL.md bans running pay-x402 directly: every line names atum-pay's own resume.
  assert.ok(lines.some((l) => l.includes(`node atum-pay.mjs resume ${first.dir}`)), lines.join(' | '));
  assert.doesNotMatch(lines.join('\n'), /pay-x402/);
  assert.equal(readdirSync(settings.PAY_X402_RUNS, { withFileTypes: true }).filter((d) => d.isDirectory()).length, 1, 'no second run');
  assert.ok(!world.requests.some((r) => r.path.startsWith('/privy/')), 'nothing was signed');
});

// A path from an old chat, or a typo, must not get events written into it.
test('resume and status take only a run dir inside the runs dir, and write nothing anywhere else', async (t) => {
  const calls = noNetwork(t);
  const { configPath, settings } = writeConfig();
  const stray = mkdtempSync(path.join(tmpdir(), 'not-a-run-'));
  mkdirSync(settings.PAY_X402_RUNS, { recursive: true });
  const noMerchant = mkdtempSync(path.join(settings.PAY_X402_RUNS, 'empty-'));
  // Shaped like a run, but not in the runs dir.
  const outside = mkdtempSync(path.join(tmpdir(), 'run-shaped-'));
  writeFileSync(path.join(outside, 'merchant.json'), '{"url":"https://merchant.example/a"}');
  for (const dir of [stray, noMerchant, outside, SKILL_DIR, settings.PAY_X402_RUNS]) {
    for (const command of ['resume', 'status']) {
      const { code, last } = await run([command, dir], { env: {}, configPath });
      assert.equal(code, 2, `${command} ${dir}`);
      assert.equal(last, 'next: fix-setup', `${command} ${dir}`);
    }
  }
  assert.deepEqual(readdirSync(stray), []);
  assert.deepEqual(readdirSync(noMerchant), []);
  assert.deepEqual(readdirSync(outside), ['merchant.json']);
  assert.deepEqual(calls, []);
});

// resume has a run whose deposit may be out: an error it can't place only says try again.
test('resume that fails with an unknown error says retry, never buy again', { skip: process.getuid?.() === 0 && 'root ignores file modes' }, async (t) => {
  const calls = noNetwork(t);
  const { configPath, settings } = writeConfig();
  const cut = await claimRun({ runsDir: settings.PAY_X402_RUNS, gateway: settings.GATEWAY_URL, proxy: PROXY }, 'https://merchant.example/a', { paying: true });
  // No heartbeat and no submit: resume records nothing was deposited, and that write fails.
  chmodSync(path.join(cut.dir, 'events.jsonl'), 0o444);
  t.after(() => chmodSync(path.join(cut.dir, 'events.jsonl'), 0o644));
  const { code, last, lines } = await run(['resume', cut.dir], { env: {}, configPath });
  assert.equal(code, 2);
  assert.equal(last, 'next: retry-in-a-minute', lines.join(' | '));
  assert.deepEqual(calls, []);
});

test('status of a run asks the configured gateway and ends with the step its status means', async () => {
  const fa = { evidence: {} };
  const world = await stubWorld({ statuses: { '0xpaid': { status: 'finalizing', fulfillment_authorization: fa }, '0xstuck': { status: 'refund_available', fulfillment_authorization: fa } } });
  try {
    const { configPath, settings } = writeConfig({ GATEWAY_URL: world.url });
    const made = { runsDir: settings.PAY_X402_RUNS, gateway: world.url, proxy: PROXY };
    const paid = await claimRun(made, 'https://merchant.example/a', { paying: true });
    paid.event('submit', { requestId: 'r1' });
    paid.event('payment', { paymentId: '0xpaid' });
    const stuck = await claimRun(made, 'https://merchant.example/b', { paying: true, newPurchase: true });
    stuck.event('submit', { requestId: 'r2' });
    stuck.event('payment', { paymentId: '0xstuck' });

    const a = await run(['status', paid.dir], { env: {}, configPath });
    assert.match(a.lines.join('\n'), /the merchant was paid/);
    assert.equal(a.last, 'next: done');
    const b = await run(['status', stuck.dir], { env: {}, configPath });
    assert.equal(b.last, 'next: tell-wallet-admin 0xstuck');
  } finally {
    world.close();
  }
});

// A status read that fails says nothing about the deposit: never "buy again".
test('status with the gateway unreachable says retry, not buy again', async () => {
  const { configPath, settings } = writeConfig({ GATEWAY_URL: 'http://127.0.0.1:9' });
  const made = await claimRun({ runsDir: settings.PAY_X402_RUNS, gateway: 'http://127.0.0.1:9', proxy: PROXY }, 'https://merchant.example/a', { paying: true });
  made.event('submit', { requestId: 'r1' });
  made.event('payment', { paymentId: '0xp' });
  const { last } = await run(['status', made.dir], { env: {}, configPath });
  assert.equal(last, 'next: retry-in-a-minute');
});

// A host the agent's sandbox blocks fails every retry the same way: balance names it and hands it to the user.
test('balance with the Arbitrum RPC unreachable says fix the setup, naming the host, not retry', async () => {
  const { configPath } = writeConfig({ ARBITRUM_RPC_URL: 'http://127.0.0.1:9' });
  const { code, last, lines } = await run(['balance'], { env: {}, configPath });
  assert.equal(code, 2);
  assert.equal(last, 'next: fix-setup');
  assert.match(lines.join('\n'), /couldn't reach the Arbitrum RPC at 127\.0\.0\.1:9 .*allow network access to 127\.0\.0\.1:9/);
});

test('status refuses a run made with another gateway than config.json names, before any call', async (t) => {
  const calls = noNetwork(t);
  const { configPath, settings } = writeConfig({ GATEWAY_URL: 'http://127.0.0.1:9' });
  const made = await claimRun({ runsDir: settings.PAY_X402_RUNS, gateway: 'https://another-gateway.example', proxy: PROXY }, 'https://merchant.example/a', { paying: true });
  made.event('payment', { paymentId: '0xp' });
  const { last, lines } = await run(['status', made.dir], { env: {}, configPath });
  assert.equal(last, 'next: fix-setup');
  assert.match(lines.join('\n'), /was made with/);
  assert.deepEqual(calls, []);
});

test('balance reads the wallet through the configured RPC and points at every purchase left unfinished', async (t) => {
  const world = await stubWorld();
  t.after(() => world.close());
  const { configPath, settings } = writeConfig({ ARBITRUM_RPC_URL: world.rpcUrl });
  const made = { runsDir: settings.PAY_X402_RUNS, gateway: settings.GATEWAY_URL, proxy: PROXY };
  const cutOff = await claimRun(made, 'https://merchant.example/a', { paying: true });
  cutOff.event('submit', { requestId: 'r1' });
  cutOff.event('payment', { paymentId: '0xp' });
  const done = await claimRun(made, 'https://merchant.example/b', { paying: true, newPurchase: true });
  done.event('submit', { requestId: 'r2' });
  done.event('payment', { paymentId: '0xq' });
  done.event('result', { kind: 'paid' });

  const { code, lines, last } = await run(['balance'], { env: {}, configPath });
  const text = lines.join('\n');
  assert.equal(code, 0, text);
  assert.match(text, /USDC 1\.0, Permit2 allowance 1\.0/);
  assert.ok(world.requests.some((r) => r.path === '/rpc' && r.body.method === 'eth_getBalance'), 'read through ARBITRUM_RPC_URL');
  assert.match(text, new RegExp(`unfinished: ${cutOff.dir}`));
  assert.doesNotMatch(text, new RegExp(done.dir));
  assert.equal(last, `next: status ${cutOff.dir}`);
});

// The install makes the agent's key in the sandbox: only its public key leaves, for the wallet admin's setup.
// A re-install runs agent-key again and must keep the key Privy already knows.
test('agent-key makes only the agent\'s key, in PRIVY_KEYS_DIR, prints only its public key, and keeps it when run again', async (t) => {
  const calls = noNetwork(t);
  const keysDir = path.join(mkdtempSync(path.join(tmpdir(), 'atum-pay-keys-')), 'keys');
  const { configPath } = writeConfig({ PRIVY_KEYS_DIR: keysDir });
  const file = path.join(keysDir, 'agent.key');

  const first = await run(['agent-key'], { env: {}, configPath });
  assert.equal(first.code, 0, first.lines.join('\n'));
  assert.deepEqual(readdirSync(keysDir), ['agent.key'], 'no admin.key in the sandbox');
  assert.equal(statSync(keysDir).mode & 0o777, 0o700);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const key = readFileSync(file, 'utf8');
  const publicKey = publicKeyOf(authorizationKey(key));
  assert.deepEqual(first.lines, [
    `the agent's key: ${file} (made now)`,
    `the agent's public key: ${publicKey}`,
    "give the wallet admin only the agent's public key: wallet-admin setup takes it as PRIVY_AGENT_PUBLIC_KEY",
    'next: done',
  ]);
  assert.ok(!first.lines.join('\n').includes(key.trim().replace('wallet-auth:', '')), 'the private key was printed');

  const again = await run(['agent-key'], { env: {}, configPath });
  assert.equal(again.code, 0);
  assert.equal(readFileSync(file, 'utf8'), key, 'the key Privy knows is kept');
  assert.equal(again.lines[0], `the agent's key: ${file} (already there, kept)`);
  assert.equal(again.lines[1], `the agent's public key: ${publicKey}`);
  assert.deepEqual(calls, []);
});

test('agent-key refuses a key file others can read, and says fix the setup', async (t) => {
  noNetwork(t);
  const keysDir = path.join(mkdtempSync(path.join(tmpdir(), 'atum-pay-keys-')), 'keys');
  const { configPath } = writeConfig({ PRIVY_KEYS_DIR: keysDir });
  await run(['agent-key'], { env: {}, configPath });
  chmodSync(path.join(keysDir, 'agent.key'), 0o644);
  const { code, lines, last } = await run(['agent-key'], { env: {}, configPath });
  assert.equal(code, 2);
  assert.match(lines.join('\n'), /agent\.key can be read by others: chmod 600 /);
  assert.equal(last, 'next: fix-setup');
});

test('balance shows the agent\'s public key, and without the key says to make it and fix the setup', async (t) => {
  const world = await stubWorld();
  t.after(() => world.close());
  const keysDir = path.join(mkdtempSync(path.join(tmpdir(), 'atum-pay-keys-')), 'keys');
  const { configPath } = writeConfig({ ARBITRUM_RPC_URL: world.rpcUrl, PRIVY_KEYS_DIR: keysDir });

  const missing = await run(['balance'], { env: {}, configPath });
  assert.ok(missing.lines.includes(`problem: there is no agent key (${path.join(keysDir, 'agent.key')}): run node atum-pay.mjs agent-key, then give the wallet admin only the agent's public key: wallet-admin setup takes it as PRIVY_AGENT_PUBLIC_KEY`), missing.lines.join('\n'));
  assert.equal(missing.last, 'next: fix-setup');
  assert.equal(existsSync(keysDir), false, 'balance makes no key');

  await run(['agent-key'], { env: {}, configPath });
  const publicKey = publicKeyOf(authorizationKey(readFileSync(path.join(keysDir, 'agent.key'), 'utf8')));
  const { code, lines, last } = await run(['balance'], { env: {}, configPath });
  assert.equal(code, 0, lines.join('\n'));
  assert.ok(lines.includes(`the agent's public key: ${publicKey}`), lines.join('\n'));
  assert.equal(last, 'next: done');
});

// The chat can replay old output; the log is what each invocation really ended with.
test('every invocation, refusals included, appends its command and next step to atum-pay.log', async (t) => {
  noNetwork(t);
  const { configPath, settings } = writeConfig();
  await run(['buy', 'https://merchant.example/item'], { env: {}, configPath });
  await run(['status', '/nowhere'], { env: {}, configPath });
  const log = readFileSync(path.join(settings.PAY_X402_RUNS, 'atum-pay.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(log.length, 2);
  assert.deepEqual(log.map((e) => [e.command, e.target, e.next]), [
    ['buy', 'https://merchant.example/item', 'next: fix-setup'],
    ['status', '/nowhere', 'next: fix-setup'],
  ]);
  assert.ok(log.every((e) => !Number.isNaN(Date.parse(e.t))));
});

test('a merchant URL that is not https says it cannot be paid, before any call', async (t) => {
  const calls = noNetwork(t);
  const { configPath } = writeConfig();
  const { code, last } = await run(['preview', 'http://merchant.example/item'], { env: {}, configPath });
  assert.equal(code, 2);
  assert.equal(last, 'next: cannot-pay');
  assert.deepEqual(calls, []);
});

test('a preview no settler quotes cannot be paid; one the gateway fails on says retry', async () => {
  for (const [quote, step] of [['none', 'next: cannot-pay'], ['error', 'next: retry-in-a-minute']]) {
    const world = await stubWorld({ quote });
    try {
      const { configPath } = writeConfig({ GATEWAY_URL: world.url, BASE_RPC_URLS: world.rpcUrl });
      const { last, lines } = await run(['preview', world.merchantUrl], { env: {}, configPath });
      assert.equal(last, step, `${quote}: ${lines.join(' | ')}`);
    } finally {
      world.close();
    }
  }
});

// status reads the gateway; once its answer is final, balance must stop pointing at the run.
test('a status the gateway calls final is recorded, so balance stops pointing at that run', async (t) => {
  const world = await stubWorld({ statuses: { '0xr': { status: 'refunded' } } });
  t.after(() => world.close());
  const { configPath, settings } = writeConfig({ GATEWAY_URL: world.url, ARBITRUM_RPC_URL: world.rpcUrl });
  const made = { runsDir: settings.PAY_X402_RUNS, gateway: world.url, proxy: PROXY };
  const stuck = await claimRun(made, 'https://merchant.example/a', { paying: true });
  stuck.event('submit', { requestId: 'r1' });
  stuck.event('payment', { paymentId: '0xr' });
  stuck.event('outcome', { kind: 'refund-available' });
  assert.equal((await run(['balance'], { env: {}, configPath })).last, `next: status ${stuck.dir}`);
  assert.equal((await run(['status', stuck.dir], { env: {}, configPath })).last, 'next: buy-again-ok');
  assert.equal((await run(['balance'], { env: {}, configPath })).last, 'next: done');
});

// A run cut off between its submit and its payment id may have a deposit out.
test('balance lists a submitted run with no payment id yet, and points at the newest unfinished run', async (t) => {
  const world = await stubWorld();
  t.after(() => world.close());
  const { configPath, settings } = writeConfig({ ARBITRUM_RPC_URL: world.rpcUrl });
  const made = { runsDir: settings.PAY_X402_RUNS, gateway: settings.GATEWAY_URL, proxy: PROXY };
  const older = await claimRun(made, 'https://merchant.example/a', { paying: true });
  older.event('submit', { requestId: 'r1' });
  older.event('payment', { paymentId: '0xp' });
  await new Promise((r) => setTimeout(r, 5));
  const newer = await claimRun(made, 'https://merchant.example/b', { paying: true, newPurchase: true });
  newer.event('submit', { requestId: 'r2' });

  const { lines, last } = await run(['balance'], { env: {}, configPath });
  const text = lines.join('\n');
  assert.match(text, new RegExp(`unfinished: ${older.dir}`));
  assert.match(text, new RegExp(`unfinished: ${newer.dir}`));
  assert.equal(last, `next: status ${newer.dir}`);
});

// Funding the wallet is the user's to fix; a purchase left unfinished comes first.
test('balance with a wallet problem says fix the setup, unless a purchase is unfinished', async (t) => {
  const world = await stubWorld({ usdc: 0n });
  t.after(() => world.close());
  const { configPath, settings } = writeConfig({ ARBITRUM_RPC_URL: world.rpcUrl });
  const empty = await run(['balance'], { env: {}, configPath });
  assert.equal(empty.code, 1);
  assert.match(empty.lines.join('\n'), /problem: it covers 0 payments/);
  assert.equal(empty.last, 'next: fix-setup');

  const cutOff = await claimRun({ runsDir: settings.PAY_X402_RUNS, gateway: settings.GATEWAY_URL, proxy: PROXY }, 'https://merchant.example/a', { paying: true });
  cutOff.event('submit', { requestId: 'r1' });
  assert.equal((await run(['balance'], { env: {}, configPath })).last, `next: status ${cutOff.dir}`);
});

// A record cut off mid-line can hide a live purchase: never "retry" forever, never "buy again".
test('a run record that cannot be read sends every command to the wallet admin, naming the run', async (t) => {
  const world = await stubWorld();
  t.after(() => world.close());
  const { configPath, settings } = writeConfig({ GATEWAY_URL: world.url, BASE_RPC_URLS: world.rpcUrl, ARBITRUM_RPC_URL: world.rpcUrl, PRIVY_API_URL: `${world.url}/privy` });
  const broken = await claimRun({ runsDir: settings.PAY_X402_RUNS, gateway: world.url, proxy: PROXY }, 'https://merchant.example/a', { paying: true });
  writeFileSync(path.join(broken.dir, 'events.jsonl'), '{"event":"start","paying":true}\n{"event":"sub');
  for (const argv of [['balance'], ['status', broken.dir], ['resume', broken.dir], ['buy', world.merchantUrl]]) {
    const { last, lines } = await run(argv, { env: { PRIVY_AUTHORIZATION: 'hsurr:test-surrogate' }, configPath });
    assert.equal(last, `next: tell-wallet-admin ${broken.dir}`, `${argv[0]}: ${lines.join(' | ')}`);
  }
});

// SKILL.md tells the agent to hand the wallet admin what follows tell-wallet-admin; an empty one hands nothing.
test('a next: line names what its step needs, and refuses to go out without it', () => {
  assert.equal(stepLine('tell-wallet-admin', { runDir: '/runs/a', paymentId: '0xp' }), 'next: tell-wallet-admin 0xp');
  assert.equal(stepLine('tell-wallet-admin', { runDir: '/runs/a' }), 'next: tell-wallet-admin /runs/a');
  assert.throws(() => stepLine('tell-wallet-admin', {}), /needs a payment id or a run dir/);
  for (const step of ['resume', 'wait', 'status']) assert.throws(() => stepLine(step, {}), /needs a run dir/, step);
  assert.equal(stepLine('done'), 'next: done');
});

// A buy cut off after the merchant settled never printed the response: say so, since fetching again pays again.
test('status of a paid run says when the merchant response was never saved', async (t) => {
  const world = await stubWorld({ statuses: { '0xp': { status: 'finalizing', fulfillment_authorization: { evidence: {} } } } });
  t.after(() => world.close());
  const { configPath, settings } = writeConfig({ GATEWAY_URL: world.url });
  const made = { runsDir: settings.PAY_X402_RUNS, gateway: world.url, proxy: PROXY };
  const cutOff = await claimRun(made, 'https://merchant.example/a', { paying: true });
  cutOff.event('submit', { requestId: 'r1' });
  cutOff.event('payment', { paymentId: '0xp' });
  cutOff.event('sending', { url: 'https://merchant.example/a' });
  const lost = await run(['status', cutOff.dir], { env: {}, configPath });
  assert.match(lost.lines.join('\n'), /response wasn't saved.*fetching the URL again pays again/);
  assert.equal(lost.last, 'next: done');

  writeFileSync(path.join(cutOff.dir, 'retry-answer.json'), '{"status":200}');
  const saved = await run(['status', cutOff.dir], { env: {}, configPath });
  assert.doesNotMatch(saved.lines.join('\n'), /wasn't saved/);
});

// An error before any run exists (here the runs dir can't be made) took nothing from the wallet.
test('a buy that fails before it starts a run says buying again is fine, and leaves no run', async (t) => {
  const world = await stubWorld();
  t.after(() => world.close());
  const { configPath } = writeConfig({ GATEWAY_URL: world.url, BASE_RPC_URLS: world.rpcUrl });
  const blocker = path.join(mkdtempSync(path.join(tmpdir(), 'atum-pay-')), 'a-file');
  writeFileSync(blocker, '');
  const settings = JSON.parse(readFileSync(configPath, 'utf8'));
  writeFileSync(configPath, JSON.stringify({ ...settings, PAY_X402_RUNS: path.join(blocker, 'runs') }));
  const { last, lines } = await run(['buy', world.merchantUrl], { env: { PRIVY_AUTHORIZATION: 'hsurr:test-surrogate' }, configPath });
  assert.equal(last, 'next: buy-again-ok', lines.join(' | '));
  assert.ok(!world.requests.some((r) => r.path.startsWith('/privy/') || r.path.startsWith('/v1/payments')), 'nothing was signed or submitted');
});

// status records the gateway's final word; the purchase guard must read it the same way, and a buy
// the guard refuses must point at the run it waits for, never pass that run's step off as its own.
test('after a final status, the guard and next: agree: a finished run lets a new buy through, a refused buy says resume', async (t) => {
  const fa = { evidence: {} };
  const world = await stubWorld({ statuses: { '0xdone': { status: 'completed', fulfillment_authorization: fa }, '0xstuck': { status: 'failed', error: { retry_classification: 'RECONCILE_THEN_DECIDE' } }, '0xlate': { status: 'failed', fulfillment_authorization: fa, error: { retry_classification: 'RETRY_WITH_NEW_IDENTIFIER' } } } });
  t.after(() => world.close());
  const deadline = new Date(Date.now() + 5 * 60_000).toISOString();
  const runA = async (paymentId) => {
    const { configPath, settings } = writeConfig({ GATEWAY_URL: world.url, BASE_RPC_URLS: world.rpcUrl, PRIVY_API_URL: `${world.url}/privy` });
    const a = await claimRun({ runsDir: settings.PAY_X402_RUNS, gateway: world.url, proxy: PROXY }, 'https://merchant.example/a', { paying: true });
    a.event('prepared', { deadline });
    a.event('submit', { requestId: 'r1' });
    a.event('payment', { paymentId });
    await run(['status', a.dir], { env: {}, configPath });
    return { a, configPath };
  };
  const buy = (configPath) => run(['buy', world.merchantUrl], { env: { PRIVY_AUTHORIZATION: 'hsurr:test-surrogate' }, configPath });

  const done = await runA('0xdone');
  const signsBefore = world.requests.filter((r) => r.path.startsWith('/privy/')).length;
  await buy(done.configPath);
  assert.equal(world.requests.filter((r) => r.path.startsWith('/privy/')).length, signsBefore + 1, 'a completed run no longer blocks: the new buy got to signing');

  // The gateway gave up after the deposit: still the guard's to hold, and the refusal points at it.
  const stuck = await runA('0xstuck');
  assert.equal((await buy(stuck.configPath)).last, `next: resume ${stuck.a.dir}`);

  // A failure before deposit that still carries an authorization: the merchant may use it.
  const late = await runA('0xlate');
  assert.equal((await buy(late.configPath)).last, `next: resume ${late.a.dir}`);
});

// A run only the wallet admin can settle stays listed; it must not hide a run to resume or the wallet's fix.
test('balance points at what needs doing first: a run to resume, then the wallet, then the wallet admin', async (t) => {
  const statuses = { '0xf': { status: 'failed', error: { retry_classification: 'RECONCILE_THEN_DECIDE' } } };
  const empty = await stubWorld({ statuses, usdc: 0n });
  const funded = await stubWorld({ statuses });
  t.after(() => { empty.close(); funded.close(); });
  const { configPath, settings } = writeConfig({ GATEWAY_URL: empty.url, ARBITRUM_RPC_URL: empty.rpcUrl });
  const made = { runsDir: settings.PAY_X402_RUNS, gateway: empty.url, proxy: PROXY };
  const older = await claimRun(made, 'https://merchant.example/a', { paying: true });
  older.event('submit', { requestId: 'r1' });
  await new Promise((r) => setTimeout(r, 5));
  const failed = await claimRun(made, 'https://merchant.example/b', { paying: true, newPurchase: true });
  failed.event('submit', { requestId: 'r2' });
  failed.event('payment', { paymentId: '0xf' });
  assert.equal((await run(['status', failed.dir], { env: {}, configPath })).last, 'next: tell-wallet-admin 0xf');

  assert.equal((await run(['balance'], { env: {}, configPath })).last, `next: status ${older.dir}`, 'the run to resume first');
  older.event('outcome', { kind: 'not-submitted' });
  older.event('submit', { requestId: 'r1' });
  older.event('outcome', { kind: 'refunded' });
  assert.equal((await run(['balance'], { env: {}, configPath })).last, 'next: fix-setup', 'then the empty wallet');

  writeFileSync(configPath, JSON.stringify({ ...settings, GATEWAY_URL: empty.url, ARBITRUM_RPC_URL: funded.rpcUrl }));
  const { lines, last } = await run(['balance'], { env: {}, configPath });
  // The wallet-admin case already reported is read again: once settled, status drops it from balance.
  assert.equal(last, `next: status ${failed.dir}`, 'then the wallet-admin case, read again');
  assert.match(lines.join('\n'), new RegExp(`unfinished: ${failed.dir}`));
});

// Once the payment is submitted a deposit may be out: a record write that fails after that (disk full,
// a read-only runs dir) must still end on resume, never on buy-again-ok.
const PAYER_KEY = keccak256(toUtf8Bytes('atum-pay test payer, holds nothing'));
for (const [label, lockDir] of [['run record', false], ['run dir', true]]) {
  test(`a buy whose ${label} turns read-only after the submit says resume, not buy again`, { skip: process.getuid?.() === 0 && 'root ignores file modes' }, async (t) => {
    let settings;
    let runDir;
    const world = await stubWorld({
      privyKey: PAYER_KEY,
      onSubmit: () => {
        runDir = path.join(settings.PAY_X402_RUNS, readdirSync(settings.PAY_X402_RUNS).find((name) => name.includes('-pay-')));
        chmodSync(path.join(runDir, 'events.jsonl'), 0o444);
        if (lockDir) chmodSync(runDir, 0o555);
        return { payment_id: '0xp', status: 'pending' };
      },
    });
    t.after(() => {
      world.close();
      if (runDir) {
        chmodSync(runDir, 0o755);
        chmodSync(path.join(runDir, 'events.jsonl'), 0o644);
      }
    });
    ({ settings } = writeConfig({ GATEWAY_URL: world.url, BASE_RPC_URLS: world.rpcUrl, PRIVY_API_URL: `${world.url}/privy`, PAYER_ADDRESS: new Wallet(PAYER_KEY).address }));
    const configPath = path.join(path.dirname(settings.PAY_X402_RUNS), 'config.json');
    const { lines, last } = await run(['buy', world.merchantUrl], { env: { PRIVY_AUTHORIZATION: 'hsurr:test-surrogate' }, configPath });
    assert.ok(runDir, `the buy got as far as the submit: ${lines.join(' | ')}`);
    assert.equal(last, `next: resume ${runDir}`, lines.join(' | '));
  });
}
