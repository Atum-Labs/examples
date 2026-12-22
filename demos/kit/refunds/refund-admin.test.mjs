// Tests for refund-admin: submitting the refund of a refund_available demo payment from a laptop.
// The fixtures are Atum refund messages signed with test keys (see their _source).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';
import { keccak256, toUtf8Bytes, Interface, Transaction, Wallet } from 'ethers';
import { parseRefundPrehash, witnessProblems as witnessProblemsOn, signatureProblem, refundCalldata, refundChain, main as refundMain } from './refund-admin.mjs';
import { TEST_SOURCE, PRODUCTION_DEPOSIT_PINS } from '../test/test-support.mjs';
import { readRuns } from '../runs/run-record.mjs';
import { statusRefunds } from '../runs/refunds-waiting.mjs';

// The test stack's source chain, as a demo names it to refund-admin.
const SOURCE = { network: TEST_SOURCE.network, chainName: TEST_SOURCE.chainName, rpcSetting: TEST_SOURCE.rpcSetting, defaultRpc: TEST_SOURCE.defaultRpc, defaultRunsDir: '/nonexistent-runs', depositPins: PRODUCTION_DEPOSIT_PINS };
const witnessProblems = (parsed, opts) => witnessProblemsOn(parsed, { ...refundChain(SOURCE), ...opts });
const main = (argv, env, deps) => refundMain(argv, env, { source: SOURCE, ...deps });

const fixture = (name) => JSON.parse(readFileSync(new URL(`../test/fixtures/${name}.json`, import.meta.url), 'utf8'));
const available = fixture('refund-available');
// What the real escrow did on an anvil fork of Arbitrum mainnet: the calldata it
// accepted for this refund, and its revert data.
const GOLDEN_CALLDATA = readFileSync(new URL('../test/fixtures/refund-calldata.hex', import.meta.url), 'utf8').trim();
const forkReverts = fixture('refund-reverts');
const { variants } = fixture('refund-available-variants');

test('parseRefundPrehash reads the 11 witness values in the order the escrow takes them', () => {
  const { witness } = parseRefundPrehash(available.refund_signature.message_prehash);

  assert.deepEqual(witness, {
    depositId: '0xefd47aa3f3d41447e98ba5740691762ff58fd051db218e1ef490dac919b6196a',
    quoteHash: '0xc8d0944e1dc9a9e4e9704ddc23b62149ac95b71c389ea7ad67006e5c0b6fc161',
    depositRequestHash: '0xf034202f2694784f38b36628ff6ca802c4e81b7251bac4b2f710150e2831341b',
    destinationHash: '0xd6e8b8d4169833a99119e7a44acdfeda7e43ac462dcdace3b943c296e810a3ac',
    depositor: '0x85A0bcaA77C855A0F48f0c589642F35062A47F85',
    token: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
    amount: 5000n,
    feeAmount: 0n,
    reserver: '0xA8062A58adBF640D4eA994da355C124F5866720C',
    releaser: '0x25B9338eF2D66Ece482663EC9897b21d603eADDB',
    settler: '0x00000000000000000000000000000000000057e7',
  });
  assert.deepEqual(Object.keys(witness), ['depositId', 'quoteHash', 'depositRequestHash', 'destinationHash', 'depositor', 'token', 'amount', 'feeAmount', 'reserver', 'releaser', 'settler']);
});

test('parseRefundPrehash refuses a witness that is not the 11-member RefundWitness the escrow verifies', () => {
  assert.throws(() => parseRefundPrehash(variants['v1-witness'].refund_signature.message_prehash), /not the 11-member RefundWitness/);
});

test('parseRefundPrehash refuses a message whose primary type is not RefundWitness', () => {
  const typed = JSON.parse(available.refund_signature.message_prehash);
  typed.primaryType = 'ReleaseWitness';
  assert.throws(() => parseRefundPrehash(JSON.stringify(typed)), /primary type "ReleaseWitness", not RefundWitness/);
});

test('parseRefundPrehash builds the escrow domain the fulfillment verifier signed', () => {
  const { domain } = parseRefundPrehash(available.refund_signature.message_prehash);

  // From "chainId": "0xa4b1" and "salt": "", which ethers would refuse as they come.
  assert.deepEqual(domain, { name: 'Escrow', version: '3', chainId: 42161n, verifyingContract: '0x815d450F443466d52D3c1fB7a57D74D463D1E6F0' });
});

const PAYER = '0x85A0bcaA77C855A0F48f0c589642F35062A47F85';
const PAYMENT_ID = available.payment_id;
const parsed = (status) => parseRefundPrehash(status.refund_signature.message_prehash);

test('witnessProblems finds none in the demo wallet\'s refund of this payment on Arbitrum', () => {
  assert.deepEqual(witnessProblems(parsed(available), { paymentId: PAYMENT_ID, payer: PAYER }), []);
});

// Each variant is signed by the releaser over its own digest, so only the check under test can refuse it.
// `setting`: a setting of the run may be what's wrong; otherwise only the gateway can have sent it.
const refused = [
  ['chain-8453', true, /chainId: the refund is for chain 8453, expected 42161 \(Arbitrum\)/],
  ['other-depositor', true, /depositor: the refund pays "0x2222222222222222222222222222222222222222", expected the demo wallet 0x85A0bcaA77C855A0F48f0c589642F35062A47F85/],
  ['other-deposit-id', false, /depositId: the refund is for deposit "0x[0-9a-f]{64}", expected the payment 0xefd47aa3f3d41447e98ba5740691762ff58fd051db218e1ef490dac919b6196a/],
  ['other-escrow', false, /verifyingContract: the refund is for the smart contract "0x1111111111111111111111111111111111111111", expected 0x815d450F443466d52D3c1fB7a57D74D463D1E6F0/],
];
for (const [variant, setting, problem] of refused) {
  test(`witnessProblems refuses the ${variant} witness, naming the field and whether a setting may be wrong`, () => {
    const problems = witnessProblems(parsed(variants[variant]), { paymentId: PAYMENT_ID, payer: PAYER });
    assert.equal(problems.length, 1, problems.map((p) => p.text).join('; '));
    assert.match(problems[0].text, problem);
    assert.equal(problems[0].setting, setting);
  });
}

test('witnessProblems refuses a refund of another wallet than PAYER_ADDRESS', () => {
  const problems = witnessProblems(parsed(available), { paymentId: PAYMENT_ID, payer: '0x3333333333333333333333333333333333333333' });
  assert.deepEqual(problems, [{ setting: true, text: 'depositor: the refund pays "0x85A0bcaA77C855A0F48f0c589642F35062A47F85", expected the demo wallet 0x3333333333333333333333333333333333333333' }]);
});

test('signatureProblem takes 65 bytes of 0x hex, whoever signed it', () => {
  assert.equal(signatureProblem(available.refund_signature.signature), null);
  assert.equal(signatureProblem(variants['other-signer'].refund_signature.signature), null);
});

test('signatureProblem refuses a signature that is not 65 bytes of hex', () => {
  for (const signature of [available.refund_signature.signature.slice(0, 130), 'zz', 42, undefined]) {
    assert.match(signatureProblem(signature), /the refund signature is not 65 bytes of 0x hex: /);
  }
});

// The smart contract checks with OpenZeppelin's SignatureChecker, which refuses v 0/1 and a high s.
const withV = (signature, v) => signature.slice(0, 130) + v.toString(16).padStart(2, '0');
const sig = available.refund_signature.signature;
const CURVE_ORDER = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const highSTwin = withV(sig.slice(0, 66) + (CURVE_ORDER - BigInt(`0x${sig.slice(66, 130)}`)).toString(16).padStart(64, '0'), sig.endsWith('1b') ? 28 : 27);
const signedWith = (signature) => ({ ...available, refund_signature: { ...available.refund_signature, signature } });

/** An RPC answer that drops the connection instead, as a node that goes away mid-call. */
const DROP = Symbol('drop');
/** An RPC answer that is an HTTP 502 error page instead, as a provider's gateway in front of a node that is down. */
const BAD_GATEWAY = Symbol('bad gateway');

// ---------------------------------------------------------------------------------------------
// The shell, through a local stub playing the gateway (GET /v1/payments/<id>/status) and the Arbitrum RPC
// (POST /rpc). `rpc` maps a method to its result, or to a function of the params; every request is recorded.
async function stub({ statuses = { [PAYMENT_ID]: available }, rpc = {}, gatewayCode } = {}) {
  const requests = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const answer = (code, body) => res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    const status = req.url.match(/^\/v1\/payments\/([^/]+)\/status$/);
    if (req.method === 'GET' && status) {
      requests.push({ gateway: status[1] });
      if (gatewayCode) return answer(gatewayCode, { error: 'internal' });
      const body = statuses[status[1]];
      return answer(body ? 200 : 404, body ?? { error: 'Payment not found' });
    }
    if (req.method === 'POST' && req.url === '/rpc') {
      const { id, method, params } = JSON.parse(raw);
      requests.push({ method, params });
      const handler = rpc[method];
      if (handler === undefined) return answer(200, { jsonrpc: '2.0', id, error: { code: -32601, message: `stub has no ${method}` } });
      const result = typeof handler === 'function' ? handler(params) : handler;
      if (result === DROP) return req.socket.destroy();
      if (result === BAD_GATEWAY) return res.writeHead(502, { 'content-type': 'text/html' }).end('<html>502 Bad Gateway</html>');
      return answer(200, result?.error ? { jsonrpc: '2.0', id, error: result.error } : { jsonrpc: '2.0', id, result });
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  const runsDir = mkdtempSync(path.join(tmpdir(), 'refund-admin-'));
  const env = { PAYER_ADDRESS: PAYER, GATEWAY_URL: url, ARBITRUM_RPC_URL: `${url}/rpc`, PAY_X402_RUNS: runsDir };
  return { url, requests, runsDir, env, close: () => server.close() };
}

/** Runs refund-admin's main against `env`, returning its exit code and every line it printed. */
async function run(argv, env, deps = {}) {
  const printed = [];
  const code = await main(argv, env, { allowLocalRpc: true, print: (line) => printed.push(String(line)), ...deps });
  return { code, printed, text: printed.join('\n') };
}

test('main refuses a run without a valid --payment or the settings it needs, before any call', async () => {
  const s = await stub();
  try {
    const cases = [
      [[], s.env, /usage: node refund-admin.mjs --payment <0x\+64 hex payment id> \[--send\]/],
      [['--payment', '0x1234'], s.env, /usage: /],
      [['--payment', PAYMENT_ID], { ...s.env, PAYER_ADDRESS: undefined }, /PAYER_ADDRESS is not set/],
      [['--payment', PAYMENT_ID], { ...s.env, GATEWAY_URL: undefined }, /GATEWAY_URL is not set/],
    ];
    for (const [argv, env, line] of cases) {
      const { code, text } = await run(argv, env);
      assert.equal(code, 2, text);
      assert.match(text, line);
    }
    assert.deepEqual(s.requests, []);
  } finally {
    s.close();
  }
});

for (const [name, answer, line] of [
  ['answers an error page', BAD_GATEWAY, /^nothing sent: the Arbitrum RPC at 127\.0\.0\.1:\d+ answered eth_chainId with HTTP 502: re-run, or set ARBITRUM_RPC_URL to another Arbitrum RPC$/m],
  ['drops the connection', DROP, /^nothing sent: couldn't reach the Arbitrum RPC at 127\.0\.0\.1:\d+ for eth_chainId \(.+\): allow network access to 127\.0\.0\.1:\d+, then run the command again$/m],
]) {
  test(`main names the RPC, and says nothing was sent, when it ${name}`, async () => {
    const s = await stub({ rpc: { eth_chainId: () => answer } });
    try {
      const { code, text } = await run(['--payment', PAYMENT_ID], s.env);
      assert.equal(code, 1, text);
      assert.match(text, line);
      assert.deepEqual(methods(s), ['eth_chainId']);
    } finally {
      s.close();
    }
  });
}

// A throwaway submitter key, derived from a label: it holds nothing on any chain.
const SUBMITTER_KEY = keccak256(toUtf8Bytes('refund-admin test submitter, holds nothing'));

test('main --send refuses a missing or malformed REFUND_SUBMITTER_KEY without printing it, before any call', async () => {
  const s = await stub();
  try {
    const body = SUBMITTER_KEY.slice(2);
    const keys = [
      [undefined, /REFUND_SUBMITTER_KEY is not set/],
      ['', /REFUND_SUBMITTER_KEY is not set/],
      [' \n', /REFUND_SUBMITTER_KEY is not set/],
      [`0x${body.slice(0, 62)}zz`, /^REFUND_SUBMITTER_KEY must hold only a 32-byte hex private key$/m],
      [`0x${body}00`, /^REFUND_SUBMITTER_KEY must hold only a 32-byte hex private key$/m],
      [`${body.slice(0, 32)} ${body.slice(32)}`, /^REFUND_SUBMITTER_KEY must hold only a 32-byte hex private key$/m],
      [`0x${'0'.repeat(64)}`, /REFUND_SUBMITTER_KEY is not a valid private key/],
    ];
    for (const [key, line] of keys) {
      const { code, text } = await run(['--payment', PAYMENT_ID, '--send'], { ...s.env, REFUND_SUBMITTER_KEY: key });
      assert.equal(code, 2, text);
      assert.match(text, line);
      assert.ok(!text.includes(body.slice(0, 16)) && !text.includes(body.slice(32, 48)), 'the key must never be printed');
    }
    assert.deepEqual(s.requests, []);
  } finally {
    s.close();
  }
});

// The escrow has the same address on Base: an RPC on Base would read "no deposit" for a refund held on Arbitrum.
test('main refuses an RPC that is not on Arbitrum, naming its host and chain, before reading the gateway', async () => {
  const s = await stub({ rpc: { eth_chainId: '0x2105' } });
  try {
    const { code, text } = await run(['--payment', PAYMENT_ID], s.env);
    assert.equal(code, 2, text);
    assert.match(text, /the RPC at 127\.0\.0\.1:\d+ is on chain 8453, not Arbitrum \(42161\): check ARBITRUM_RPC_URL/);
    assert.deepEqual(s.requests.map((r) => r.method ?? 'gateway'), ['eth_chainId']);
  } finally {
    s.close();
  }
});

// A local fork left in ARBITRUM_RPC_URL would "submit" a refund nobody sees. No environment setting allows it.
test('main refuses a local RPC unless its caller allows one, before any call', async () => {
  const s = await stub({ rpc: { eth_chainId: '0xa4b1' } });
  try {
    for (const host of ['127.0.0.1', 'localhost', '[::1]']) {
      const { code, text } = await run(['--payment', PAYMENT_ID], { ...s.env, ARBITRUM_RPC_URL: `http://${host}:8545` }, { allowLocalRpc: false });
      assert.equal(code, 2, text);
      assert.match(text, /ARBITRUM_RPC_URL points at this machine \(.+\): the refund goes to Arbitrum mainnet/);
    }
    assert.deepEqual(s.requests, []);
  } finally {
    s.close();
  }
});

const ON_ARBITRUM = { eth_chainId: '0xa4b1' };

test('main says when the gateway does not know the payment, and stops', async () => {
  const s = await stub({ statuses: {}, rpc: ON_ARBITRUM });
  try {
    const { code, text } = await run(['--payment', PAYMENT_ID], s.env);
    assert.equal(code, 1, text);
    assert.match(text, new RegExp(`payment ${PAYMENT_ID} is not known to ${s.url}: check the id and GATEWAY_URL`));
    assert.deepEqual(s.requests.map((r) => r.method ?? 'gateway'), ['eth_chainId', 'gateway']);
  } finally {
    s.close();
  }
});

test('main says when the gateway does not answer, and stops', async () => {
  const s = await stub({ rpc: ON_ARBITRUM });
  const closed = createServer();
  await new Promise((resolve) => closed.listen(0, '127.0.0.1', resolve));
  const gateway = `http://127.0.0.1:${closed.address().port}`;
  await new Promise((resolve) => closed.close(resolve));
  try {
    const { code, text } = await run(['--payment', PAYMENT_ID], { ...s.env, GATEWAY_URL: gateway });
    assert.equal(code, 1, text);
    assert.match(text, new RegExp(`no answer from the gateway at ${gateway} for payment ${PAYMENT_ID} \\(.+\\): nothing sent, re-run`));
  } finally {
    s.close();
  }
});

test('main names another gateway error, and stops', async () => {
  const s = await stub({ rpc: ON_ARBITRUM, gatewayCode: 500 });
  try {
    const { code, text } = await run(['--payment', PAYMENT_ID], s.env);
    assert.equal(code, 1, text);
    assert.match(text, new RegExp(`the gateway at ${s.url} answered 500 for payment ${PAYMENT_ID}: nothing sent, re-run`));
  } finally {
    s.close();
  }
});

/** A run against a payment in `status`: its exit code and output, and that it read only the chain id and the status. */
async function runAtStatus(status) {
  const s = await stub({ statuses: { [PAYMENT_ID]: { payment_id: PAYMENT_ID, status } }, rpc: ON_ARBITRUM });
  try {
    const result = await run(['--payment', PAYMENT_ID], s.env);
    assert.deepEqual(s.requests.map((r) => r.method ?? 'gateway'), ['eth_chainId', 'gateway']);
    return result;
  } finally {
    s.close();
  }
}

test('main says to re-run later at a payment that is not final yet, and sends nothing', async () => {
  for (const status of ['pending', 'finalizing', 'refunding']) {
    const { code, text } = await runAtStatus(status);
    assert.equal(code, 1, text);
    assert.equal(text.split('\n').at(-1), `payment ${PAYMENT_ID} is ${status}, not final yet: no refund to submit now; re-run later`);
  }
});

test('main says a completed or failed payment is final, with no refund to submit, and sends nothing', async () => {
  for (const status of ['completed', 'failed']) {
    const { code, text } = await runAtStatus(status);
    assert.equal(code, 1, text);
    assert.equal(text.split('\n').at(-1), `payment ${PAYMENT_ID} is ${status}, which is final: there is no refund to submit`);
  }
});

test('main names a status it does not know, and sends nothing', async () => {
  const { code, text } = await runAtStatus('on_hold');
  assert.equal(code, 1, text);
  assert.equal(text.split('\n').at(-1), `payment ${PAYMENT_ID} is on_hold: no refund to submit`);
});

const REFUND_TX = keccak256(toUtf8Bytes('refund-admin test refund tx'));

test('main says a refunded payment is done, with its refund transaction', async () => {
  const refunded = { payment_id: PAYMENT_ID, status: 'refunded', transactions: { refund: { transaction_hash: REFUND_TX, chain_id: 'eip155:42161' } } };
  const s = await stub({ statuses: { [PAYMENT_ID]: refunded }, rpc: ON_ARBITRUM });
  try {
    const { code, text } = await run(['--payment', PAYMENT_ID], s.env);
    assert.equal(code, 0, text);
    assert.match(text, new RegExp(`payment ${PAYMENT_ID} is refunded: https://arbiscan.io/tx/${REFUND_TX}`));
  } finally {
    s.close();
  }
});

/** A run record in `runsDir`, as the purchase flow leaves it: its merchant and its events. */
function runRecord(runsDir, name, events) {
  const dir = path.join(runsDir, name);
  mkdirSync(dir);
  writeFileSync(path.join(dir, 'merchant.json'), JSON.stringify({ url: 'https://merchant.example/paid' }));
  writeFileSync(path.join(dir, 'events.jsonl'), events);
  return dir;
}
const paid = (paymentId) => `${JSON.stringify({ event: 'payment', paymentId })}\n`;

/** The file wallet-admin status saves the refund in, for the runs in `runsDir`. */
async function statusSaves(runsDir) {
  const files = [];
  await statusRefunds({ runs: readRuns(runsDir), getStatus: async (paymentId) => (paymentId === PAYMENT_ID ? available : { status: 'completed' }), paymentIds: [PAYMENT_ID], runsDir, gateway: 'https://gateway.example', write: (file) => files.push(file) });
  return files;
}

for (const [name, runs, where] of [
  ['no run here made the payment', () => {}, (s) => path.join(s.runsDir, `refund-available-${PAYMENT_ID}.json`)],
  ['a run here made it', (s) => { runRecord(s.runsDir, 'a-other', paid(`0x${'ab'.repeat(32)}`)); runRecord(s.runsDir, 'b-this', paid(PAYMENT_ID)); }, (s) => path.join(s.runsDir, 'b-this', 'refund-available.json')],
]) {
  test(`main saves the refund_available status where wallet-admin status does, when ${name}`, async () => {
    const s = await stub({ rpc: SIMULATES_OK });
    try {
      runs(s);
      const { code, text } = await run(['--payment', PAYMENT_ID], s.env);
      assert.equal(code, 0, text);
      const file = where(s);
      assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), available);
      assert.match(text, new RegExp(`status saved in ${file}$`, 'm'));
      assert.deepEqual(await statusSaves(s.runsDir), [file]);
    } finally {
      s.close();
    }
  });
}

test('main saves the status in the runs dir, and goes on, when another run record cannot be read', async () => {
  const s = await stub({ rpc: SIMULATES_OK });
  try {
    runRecord(s.runsDir, 'cut-off', '{"event":"pay');
    const { code, text } = await run(['--payment', PAYMENT_ID], s.env);
    assert.equal(code, 0, text);
    const file = path.join(s.runsDir, `refund-available-${PAYMENT_ID}.json`);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), available);
    assert.match(text, new RegExp(`status saved in ${file}$`, 'm'));
  } finally {
    s.close();
  }
});

const methods = (s) => s.requests.map((r) => r.method ?? 'gateway');

test('main refuses a refund whose witness is not this payment of the demo wallet on Arbitrum, before simulating it', async () => {
  const s = await stub({ statuses: { [PAYMENT_ID]: variants['other-depositor'] }, rpc: ON_ARBITRUM });
  try {
    const { code, text } = await run(['--payment', PAYMENT_ID], s.env);
    assert.equal(code, 2, text);
    assert.match(text, /depositor: the refund pays "0x2222222222222222222222222222222222222222", expected the demo wallet/);
    assert.match(text, /nothing sent/);
    assert.deepEqual(methods(s), ['eth_chainId', 'gateway']);
  } finally {
    s.close();
  }
});

test('main says when a refund_available status carries no refund signature, and stops', async () => {
  const s = await stub({ statuses: { [PAYMENT_ID]: { payment_id: PAYMENT_ID, status: 'refund_available' } }, rpc: ON_ARBITRUM });
  try {
    const { code, text } = await run(['--payment', PAYMENT_ID], s.env);
    assert.equal(code, 1, text);
    assert.match(text, /the gateway sent no refund signature with it: nothing sent, re-run later/);
  } finally {
    s.close();
  }
});

test('main stops at a refund signature that is not 65 bytes of hex, before the simulation, and says to contact Atum support', async () => {
  const s = await stub({ statuses: { [PAYMENT_ID]: signedWith(sig.slice(0, 130)) }, rpc: ON_ARBITRUM });
  try {
    const { code, text } = await run(['--payment', PAYMENT_ID], s.env);
    assert.equal(code, 1, text);
    assert.match(text, /problem: the refund signature is not 65 bytes of 0x hex: /);
    assert.match(text, new RegExp(`nothing sent: the refund signature can't be submitted; contact Atum support with the payment id, this output and ${s.runsDir}/refund-available-${PAYMENT_ID}.json`));
    assert.deepEqual(methods(s), ['eth_chainId', 'gateway']);
  } finally {
    s.close();
  }
});

// IEscrow.refund at the protocol pin (contracts/evm/source/src/interfaces/IEscrow.sol:224-257, 636).
const escrowAbi = new Interface([
  'event Refunded(bytes32 indexed depositId, address indexed depositor, address token, uint256 amount)',
  'event RefundedMany((bytes32 depositId, bytes32 quoteHash, bytes32 depositRequestHash, bytes32 destinationHash, address depositor, address token, uint256 amount, uint256 feeAmount, address reserver, address releaser, address settler)[] refundWitnesses)',
  'error EnforcedPause()',
  'function refund(((bytes32 depositId, bytes32 quoteHash, bytes32 depositRequestHash, bytes32 destinationHash, address depositor, address token, uint256 amount, uint256 feeAmount, address reserver, address releaser, address settler) refundWitness, bytes refundSignature) refundInput)',
]);
const ESCROW = '0x815d450F443466d52D3c1fB7a57D74D463D1E6F0';
// The escrow accepts exactly the calldata the fork's escrow took, and nothing else.
const SIMULATES_OK = {
  ...ON_ARBITRUM,
  eth_call: ([tx]) => (tx.data === GOLDEN_CALLDATA ? '0x' : { error: { code: 3, message: 'execution reverted', data: forkReverts.InvalidWitnessValues } }),
};

test('refundCalldata builds the bytes the escrow took on the fork for this refund', () => {
  const { witness } = parsed(available);
  assert.equal(refundCalldata(witness, available.refund_signature.signature), GOLDEN_CALLDATA);
});

test('a dry run simulates the refund the escrow would take, prints what it would send, and sends nothing', async () => {
  const s = await stub({ rpc: SIMULATES_OK });
  try {
    const { code, text } = await run(['--payment', PAYMENT_ID], s.env);
    assert.equal(code, 0, text);
    assert.deepEqual(methods(s), ['eth_chainId', 'gateway', 'eth_call']);
    const [tx] = s.requests[2].params;
    assert.equal(tx.to, ESCROW);
    const [input] = escrowAbi.decodeFunctionData('refund', tx.data);
    assert.equal(input.refundSignature, available.refund_signature.signature);
    assert.deepEqual(input.refundWitness.toObject(), parsed(available).witness);
    assert.match(text, /refund 5000 of token 0xaf88d065e77c8cC2239327C5EDb3A432268e5831 to 0x85A0bcaA77C855A0F48f0c589642F35062A47F85 from the smart contract 0x815d450F443466d52D3c1fB7a57D74D463D1E6F0, signed by releaser 0x25B9338eF2D66Ece482663EC9897b21d603eADDB/);
    assert.match(text, /the smart contract accepts it \(simulated\)/);
    assert.match(text, /dry run: nothing sent; re-run with --send to submit/);
  } finally {
    s.close();
  }
});

const SUPPORT = /contact Atum support with the payment id, this output and .+\/refund-available-0xefd47aa3[0-9a-f]{56}\.json$/;
const OTHER_PAYER = '0x3333333333333333333333333333333333333333';
const unreadable = (prehash) => ({ ...available, refund_signature: { ...available.refund_signature, message_prehash: prehash } });

// What only the gateway can have sent goes to Atum support (exit 1); what a setting of this run may cause is
// the wallet admin's to fix (exit 2). Every case stops before the simulation.
const refundMismatches = [
  ['a message_prehash that is not JSON', unreadable('not json'), {}, 1, /^nothing sent: the refund's signed message can't be read: .+; contact Atum support/],
  ['a message_prehash that is not the RefundWitness', variants['v1-witness'], {}, 1, /^nothing sent: the refund's signed message can't be read: the signed message is not the 11-member RefundWitness .+; contact Atum support/],
  ['a witness for another deposit', variants['other-deposit-id'], {}, 1, /^nothing sent: the gateway's refund is not for this payment; contact Atum support/],
  ['a witness for another escrow', variants['other-escrow'], {}, 1, /^nothing sent: the gateway's refund is not for this payment; contact Atum support/],
  ['a witness for another chain', variants['chain-8453'], {}, 2, /^nothing sent: the refund is not for this payment of the demo wallet on Arbitrum: check PAYER_ADDRESS and that this is the stack the payment was made from$/],
  ['a witness for another depositor than PAYER_ADDRESS', available, { PAYER_ADDRESS: OTHER_PAYER }, 2, /^nothing sent: the refund is not for this payment of the demo wallet on Arbitrum: check PAYER_ADDRESS/],
  ['a witness for another escrow, run with another PAYER_ADDRESS', variants['other-escrow'], { PAYER_ADDRESS: OTHER_PAYER }, 2, /^nothing sent: the refund is not for this payment of the demo wallet on Arbitrum: check PAYER_ADDRESS/],
];
for (const [name, status, env, exit, last] of refundMismatches) {
  test(`main stops at ${name} with exit ${exit}, before the simulation`, async () => {
    const s = await stub({ statuses: { [PAYMENT_ID]: status }, rpc: ON_ARBITRUM });
    try {
      const { code, printed, text } = await run(['--payment', PAYMENT_ID], { ...s.env, ...env });
      assert.equal(code, exit, text);
      assert.match(printed.at(-1), last);
      if (exit === 1) assert.match(printed.at(-1), SUPPORT);
      else assert.doesNotMatch(text, /contact Atum support/);
      assert.deepEqual(methods(s), ['eth_chainId', 'gateway']);
    } finally {
      s.close();
    }
  });
}

// The .env template's `REFUND_SUBMITTER_KEY=` line: a dry run goes on as with no key.
test('a dry run with an empty or blank REFUND_SUBMITTER_KEY checks the refund as with no key', async () => {
  for (const key of ['', ' \n']) {
    const s = await stub({ rpc: SIMULATES_OK });
    try {
      const { code, text } = await run(['--payment', PAYMENT_ID], { ...s.env, REFUND_SUBMITTER_KEY: key });
      assert.equal(code, 0, text);
      assert.deepEqual(methods(s), ['eth_chainId', 'gateway', 'eth_call']);
      assert.equal(s.requests[2].params[0].from, undefined);
      assert.match(text, /dry run: nothing sent; re-run with --send to submit/);
    } finally {
      s.close();
    }
  }
});

const reverts = (data) => ({ eth_call: () => ({ error: { code: 3, message: 'execution reverted', data } }) });
const WITH_KEY = { REFUND_SUBMITTER_KEY: SUBMITTER_KEY };
const refundedLog = {
  address: ESCROW,
  topics: [escrowAbi.getEvent('Refunded').topicHash, PAYMENT_ID, `0x${PAYER.slice(2).toLowerCase().padStart(64, '0')}`],
  data: `0x${'0'.repeat(24)}af88d065e77c8cc2239327c5edb3a432268e5831${(5000).toString(16).padStart(64, '0')}`,
  blockNumber: '0x17d78401',
  transactionHash: REFUND_TX,
};

test('main --send says the payment is already refunded when the escrow no longer holds it and its Refunded event is on chain', async () => {
  const s = await stub({ rpc: { ...ON_ARBITRUM, ...reverts(forkReverts.DepositNotFound), eth_getLogs: [refundedLog] } });
  try {
    const { code, text } = await run(['--payment', PAYMENT_ID, '--send'], { ...s.env, ...WITH_KEY });
    assert.equal(code, 0, text);
    assert.match(text, new RegExp(`payment ${PAYMENT_ID} is already refunded in https://arbiscan.io/tx/${REFUND_TX}: nothing sent`));
    const logs = s.requests.find((r) => r.method === 'eth_getLogs');
    assert.deepEqual(logs.params, [{ address: ESCROW, topics: [[escrowAbi.getEvent('Refunded').topicHash, escrowAbi.getEvent('RefundedMany').topicHash]], fromBlock: '0x17d78400', toBlock: 'latest' }]);
    assert.ok(!methods(s).includes('eth_sendRawTransaction'));
  } finally {
    s.close();
  }
});

// Every simulation outcome but success, run with --send and a key: none may send anything.
const simulationOutcomes = [
  ['DepositNotFound and no Refunded event', { ...reverts(forkReverts.DepositNotFound), eth_getLogs: [] }, 1,
    /the smart contract no longer holds the deposit and no refund of it was found \(released\?\): nothing sent, contact Atum support with the payment id/],
  ['InvalidWitnessValues', reverts(forkReverts.InvalidWitnessValues), 1,
    new RegExp(`the smart contract refuses it: InvalidWitnessValues\\(${PAYMENT_ID}, 0x27a2562c[0-9a-f]{56}, 0xd85c0f59[0-9a-f]{56}\\); nothing sent: the signed refund does not match the deposit; contact Atum support`)],
  ['InvalidSignature', reverts(forkReverts.InvalidSignature), 1, /the smart contract refuses it: InvalidSignature\(\); nothing sent: the signed refund does not match the deposit; contact Atum support/],
  // Not captured on the fork (pausing needs the owner): OpenZeppelin's Pausable error, encoded here.
  ['EnforcedPause', reverts(escrowAbi.encodeErrorResult('EnforcedPause', [])), 1, /the smart contract is paused: nothing sent, re-run later/],
  ['an unknown error', reverts('0xdeadbeef0000'), 1, /the smart contract refuses it: unknown error 0xdeadbeef0000; nothing sent: contact Atum support/],
  ['Error(string)', reverts(new Interface([]).encodeErrorResult('Error', ['SafeERC20: low-level call failed'])), 1,
    /the smart contract refuses it: Error\("SafeERC20: low-level call failed"\); nothing sent: contact Atum support/],
  ['a revert without data', reverts(undefined), 1, /the smart contract refuses it: a revert without data; nothing sent: contact Atum support/],
  ['an RPC error, not a revert', { eth_call: () => ({ error: { code: -32000, message: 'header not found' } }) }, 1,
    /no answer from the Arbitrum RPC at 127\.0\.0\.1:\d+ \(eth_call: header not found\): nothing sent, re-run/],
  ['QuoteHashCannotBeEmpty', reverts(forkReverts.QuoteHashCannotBeEmpty), 1, /the smart contract refuses it: QuoteHashCannotBeEmpty\(\); nothing sent: the signed refund does not match the deposit; contact Atum support/],
];
for (const [name, rpc, exit, line] of simulationOutcomes) {
  test(`main --send stops when the simulation gives ${name}, sending nothing`, async () => {
    const s = await stub({ rpc: { ...ON_ARBITRUM, ...rpc } });
    try {
      const { code, text } = await run(['--payment', PAYMENT_ID, '--send'], { ...s.env, ...WITH_KEY });
      assert.equal(code, exit, text);
      assert.match(text, line);
      assert.ok(!methods(s).includes('eth_sendRawTransaction'), methods(s).join(', '));
    } finally {
      s.close();
    }
  });
}

// A signature the smart contract refuses goes to its simulation, which reverts InvalidSignature(): the one check.
const refusedSignatures = [
  ['by another key than the releaser', variants['other-signer'].refund_signature.signature],
  ['with v 0 or 1', withV(sig, Number.parseInt(sig.slice(130), 16) - 27)],
  ['with the high-s twin of the releaser\'s', highSTwin],
];
for (const [name, signature] of refusedSignatures) {
  test(`main --send stops at a refund signature ${name} when the simulation refuses it, sending nothing`, async () => {
    const s = await stub({ statuses: { [PAYMENT_ID]: signedWith(signature) }, rpc: { ...ON_ARBITRUM, ...reverts(forkReverts.InvalidSignature) } });
    try {
      const { code, text } = await run(['--payment', PAYMENT_ID, '--send'], { ...s.env, ...WITH_KEY });
      assert.equal(code, 1, text);
      assert.match(text, /the smart contract refuses it: InvalidSignature\(\); nothing sent: the signed refund does not match the deposit; contact Atum support/);
      const call = s.requests.find((r) => r.method === 'eth_call');
      assert.equal(escrowAbi.decodeFunctionData('refund', call.params[0].data)[0].refundSignature, signature);
      assert.ok(!methods(s).includes('eth_sendRawTransaction'), methods(s).join(', '));
    } finally {
      s.close();
    }
  });
}

const nonces = (latest, pending) => ({ eth_getTransactionCount: ([, tag]) => (tag === 'pending' ? pending : latest) });

// A refund sent and not mined yet: a dry run must say wait, not "re-run with --send".
test('main says to wait while a transaction from the submitter is pending, and sends nothing', async () => {
  for (const argv of [['--payment', PAYMENT_ID], ['--payment', PAYMENT_ID, '--send']]) {
    const s = await stub({ rpc: { ...SIMULATES_OK, ...nonces('0x4', '0x5') } });
    try {
      const { code, text } = await run(argv, { ...s.env, ...WITH_KEY });
      assert.equal(code, 1, text);
      assert.match(text, /a transaction from the submitter 0x[0-9a-fA-F]{40} is pending \(nonce 4\): nothing sent; wait for it, then re-run/);
      assert.ok(!methods(s).includes('eth_sendRawTransaction'));
    } finally {
      s.close();
    }
  }
});

const SUBMITTER = new Wallet(SUBMITTER_KEY).address;
const sendable = (overrides = {}) => ({
  ...SIMULATES_OK,
  ...nonces('0x4', '0x4'),
  eth_getBalance: '0x2386f26fc10000', // 0.01 ETH
  eth_estimateGas: '0x30d40', // 200000
  eth_gasPrice: '0x989680', // 0.01 gwei
  eth_sendRawTransaction: ([raw]) => keccak256(raw),
  eth_getTransactionReceipt: ([hash]) => ({ transactionHash: hash, status: '0x1', blockNumber: '0x17d78500', logs: [refundedLog] }),
  ...overrides,
});
const sentRaw = (s) => s.requests.find((r) => r.method === 'eth_sendRawTransaction')?.params[0];

test('main --send signs the refund locally, names its transaction before sending it, and reports the Refunded event', async () => {
  const printed = [];
  let linkPrintedFirst;
  const s = await stub({ rpc: sendable({ eth_sendRawTransaction: ([raw]) => {
    linkPrintedFirst = printed.some((line) => line.includes(`https://arbiscan.io/tx/${keccak256(raw)}`));
    return keccak256(raw);
  } }) });
  try {
    const code = await main(['--payment', PAYMENT_ID, '--send'], { ...s.env, REFUND_SUBMITTER_KEY: `${SUBMITTER_KEY.slice(2)}\n` }, { allowLocalRpc: true, print: (l) => printed.push(l), pollMs: 0 });
    const text = printed.join('\n');
    assert.equal(code, 0, text);
    assert.equal(linkPrintedFirst, true, 'the transaction link is printed before the broadcast');

    const tx = Transaction.from(sentRaw(s));
    assert.equal(tx.from, SUBMITTER);
    assert.equal(tx.to, ESCROW);
    assert.equal(tx.chainId, 42161n);
    assert.equal(tx.nonce, 4);
    assert.equal(tx.gasLimit, 260000n, 'our own estimate with 30% margin');
    // Twice the gas price, what the balance check budgets for, so a base-fee rise doesn't leave it pending.
    assert.equal(tx.maxFeePerGas, 2n * 10_000_000n);
    assert.equal(tx.maxPriorityFeePerGas, 0n);
    assert.ok(!text.includes(SUBMITTER_KEY.slice(2, 18)), 'the key must never be printed');
    const [input] = escrowAbi.decodeFunctionData('refund', tx.data);
    assert.deepEqual(input.refundWitness.toObject(), parsed(available).witness);

    assert.match(text, new RegExp(`refunded in https://arbiscan.io/tx/${tx.hash}: Refunded 5000 of 0xaf88d065e77c8cC2239327C5EDb3A432268e5831 to ${PAYER}`));
    assert.match(text, /the gateway shows refunded at its next check, which can take hours; re-run without --send to confirm meanwhile/);
  } finally {
    s.close();
  }
});

// A stack whose wallet deposits on Base: the escrow contract has the same address there, and the chain-8453
// variant is this refund signed for it.
const BASE_SOURCE = { ...SOURCE, network: 'eip155:8453', chainName: 'Base', rpcSetting: 'BASE_RPC_URL', defaultRpc: 'https://mainnet.base.org' };

test('main --send on a Base stack takes a refund signed for Base, and signs its transaction for chain 8453', async () => {
  const baseRefund = variants['chain-8453'];
  const baseCalldata = refundCalldata(parsed(baseRefund).witness, baseRefund.refund_signature.signature);
  const simulatesBase = { eth_call: ([tx]) => (tx.data === baseCalldata ? '0x' : reverts(forkReverts.InvalidWitnessValues).eth_call()) };
  const s = await stub({ statuses: { [PAYMENT_ID]: baseRefund }, rpc: sendable({ eth_chainId: '0x2105', ...simulatesBase }) });
  try {
    const env = { ...s.env, ...WITH_KEY, ARBITRUM_RPC_URL: undefined, BASE_RPC_URL: `${s.url}/rpc` };
    const { code, text } = await run(['--payment', PAYMENT_ID, '--send'], env, { source: BASE_SOURCE, pollMs: 0 });
    assert.equal(code, 0, text);
    assert.doesNotMatch(text, /problem:/);
    assert.equal(Transaction.from(sentRaw(s)).chainId, 8453n);
    assert.match(text, /refunded in https:\/\/basescan\.org\/tx\/0x[0-9a-f]{64}/);
  } finally {
    s.close();
  }
});

test('main on a Base stack refuses a refund signed for Arbitrum, and an RPC on Arbitrum', async () => {
  const onArbitrumRpc = await stub({ statuses: { [PAYMENT_ID]: variants['chain-8453'] }, rpc: ON_ARBITRUM });
  const arbitrumRefund = await stub({ rpc: { eth_chainId: '0x2105' } });
  try {
    const base = (s) => ({ ...s.env, ARBITRUM_RPC_URL: undefined, BASE_RPC_URL: `${s.url}/rpc` });
    const rpc = await run(['--payment', PAYMENT_ID], base(onArbitrumRpc), { source: BASE_SOURCE });
    assert.equal(rpc.code, 2, rpc.text);
    assert.match(rpc.text, /the RPC at 127\.0\.0\.1:\d+ is on chain 42161, not Base \(8453\): check BASE_RPC_URL/);
    const refund = await run(['--payment', PAYMENT_ID], base(arbitrumRefund), { source: BASE_SOURCE });
    assert.equal(refund.code, 2, refund.text);
    assert.match(refund.text, /problem: chainId: the refund is for chain 42161, expected 8453 \(Base\)/);
  } finally {
    onArbitrumRpc.close();
    arbitrumRefund.close();
  }
});

// Receipts a node may answer after the broadcast that the kit can't read: the refund is out all the same.
const unreadableReceipts = [
  ['no logs', { status: '0x1', blockNumber: '0x17d78500' }],
  ['a log without an address', { status: '0x1', blockNumber: '0x17d78500', logs: [{ ...refundedLog, address: undefined }] }],
  ['a Refunded log of the escrow whose data does not decode', { status: '0x1', blockNumber: '0x17d78500', logs: [{ ...refundedLog, data: '0x' }] }],
];
for (const [name, receipt] of unreadableReceipts) {
  test(`main --send says the refund may be out when the receipt has ${name}, and to check before sending again`, async () => {
    const { s, code, text } = await sendRun(sendable({ eth_getTransactionReceipt: ([hash]) => ({ transactionHash: hash, ...receipt }) }));
    assert.equal(code, 1, text);
    assert.equal(methods(s).filter((m) => m === 'eth_sendRawTransaction').length, 1);
    assert.match(text.split('\n').at(-1), new RegExp(`^the refund may be out: https://arbiscan.io/tx/${keccak256(sentRaw(s))} \\(.+\\); re-run without --send to check before sending again$`));
    assert.doesNotMatch(text, /nothing sent/);
  });
}

const sendRun = async (rpc, deps = {}) => {
  const s = await stub({ rpc });
  try {
    const result = await run(['--payment', PAYMENT_ID, '--send'], { ...s.env, ...WITH_KEY }, { pollMs: 0, ...deps });
    // Whatever the send ends in, no part of the key is printed.
    assert.ok(!result.text.includes(SUBMITTER_KEY.slice(2, 18)) && !result.text.includes(SUBMITTER_KEY.slice(34, 50)), 'the key must never be printed');
    return { s, ...result };
  } finally {
    s.close();
  }
};

test('main --send stops when the submitter cannot pay the gas, sending nothing', async () => {
  // 260000 gas at 0.02 gwei (twice the gas price) is 5_200_000_000_000 wei.
  const { s, code, text } = await sendRun(sendable({ eth_getBalance: '0x4bab8271fff' }));
  assert.equal(code, 2, text);
  assert.match(text, new RegExp(`the submitter ${SUBMITTER} has 0.000005199999999999 ETH on Arbitrum, the refund needs up to 0.0000052: nothing sent; fund it, then re-run`));
  assert.ok(!methods(s).includes('eth_sendRawTransaction'));
});

test('main --send says nothing was sent when the node refuses the transaction', async () => {
  const { code, text } = await sendRun(sendable({ eth_sendRawTransaction: () => ({ error: { code: -32000, message: 'nonce too low' } }) }));
  assert.equal(code, 1, text);
  assert.match(text, /the Arbitrum RPC refused the transaction \(eth_sendRawTransaction: nonce too low\): nothing sent; re-run without --send to check, then again with it/);
  assert.doesNotMatch(text, /refunded in/);
});

test('main --send waits for the receipt when the node already has the transaction', async () => {
  const { code, text } = await sendRun(sendable({ eth_sendRawTransaction: () => ({ error: { code: -32000, message: 'already known' } }) }));
  assert.equal(code, 0, text);
  assert.match(text, /refunded in https:\/\/arbiscan.io\/tx\//);
});

test('main --send says the refund may be out, naming its transaction, when the broadcast gets no answer', async () => {
  const { s, code, text } = await sendRun(sendable({ eth_sendRawTransaction: () => DROP }));
  assert.equal(code, 1, text);
  const hash = keccak256(sentRaw(s));
  assert.match(text, new RegExp(`the refund may be out: https://arbiscan.io/tx/${hash} \\(couldn't reach the Arbitrum RPC at 127\\.0\\.0\\.1:\\d+ for eth_sendRawTransaction \\(.+\\): .+\\); re-run without --send to check before sending again`));
  assert.doesNotMatch(text, /nothing sent/);
});

test('main --send says the refund is out but not mined when no receipt comes within the wait', async () => {
  const { s, code, text } = await sendRun(sendable({ eth_getTransactionReceipt: null }));
  assert.equal(code, 1, text);
  assert.equal(methods(s).filter((m) => m === 'eth_getTransactionReceipt').length, 60);
  assert.match(text, /the refund is out but not mined after 60 checks: https:\/\/arbiscan.io\/tx\/0x[0-9a-f]{64}; re-run without --send to check \(it sees the pending transaction\)/);
});

test('main --send says the refund is out when its receipt cannot be read', async () => {
  const { code, text } = await sendRun(sendable({ eth_getTransactionReceipt: () => DROP }));
  assert.equal(code, 1, text);
  assert.match(text, /the refund is out but its receipt could not be read \(couldn't reach the Arbitrum RPC at 127\.0\.0\.1:\d+ for eth_getTransactionReceipt \(.+\): .+\): https:\/\/arbiscan.io\/tx\/0x[0-9a-f]{64}; re-run without --send to check/);
  assert.doesNotMatch(text, /nothing sent/);
});

// Another submitter refunding between our simulation and our transaction: we pay gas and nothing else.
test('main --send names the reason when the refund is mined but reverted', async () => {
  const notFound = forkReverts.DepositNotFound;
  const { s, code, text } = await sendRun(sendable({
    eth_call: ([, tag]) => (tag === 'latest' ? '0x' : { error: { code: 3, message: 'execution reverted', data: notFound } }),
    eth_getTransactionReceipt: ([hash]) => ({ transactionHash: hash, status: '0x0', blockNumber: '0x17d78500', logs: [] }),
  }));
  assert.equal(code, 1, text);
  assert.match(text, new RegExp(`the refund reverted in https://arbiscan.io/tx/0x[0-9a-f]{64}: DepositNotFound\\(${PAYMENT_ID}\\); re-run without --send to check`));
  const replay = s.requests.filter((r) => r.method === 'eth_call').at(-1);
  assert.equal(replay.params[1], '0x17d78500');
});

test('main --send says so when the mined refund carries no Refunded event of the escrow', async () => {
  const { code, text } = await sendRun(sendable({ eth_getTransactionReceipt: ([hash]) => ({ transactionHash: hash, status: '0x1', blockNumber: '0x17d78500', logs: [] }) }));
  assert.equal(code, 1, text);
  assert.match(text, /the refund is mined in https:\/\/arbiscan.io\/tx\/0x[0-9a-f]{64} but carries no Refunded event of the smart contract: re-run without --send to check, and contact Atum support with the payment id if it still shows refund_available/);
});

// A batch refund (Escrow.refundMany) emits RefundedMany with the witnesses, and no Refunded per deposit.
const refundedManyLog = (depositIds) => {
  const { witness } = parsed(available);
  const { topics, data } = escrowAbi.encodeEventLog('RefundedMany', [depositIds.map((depositId) => ({ ...witness, depositId }))]);
  return { address: ESCROW, topics, data, blockNumber: '0x17d78402', transactionHash: REFUND_TX };
};
const OTHER_DEPOSIT = keccak256(toUtf8Bytes('another deposit'));
const notFoundWith = (eth_getLogs, extra = {}) => ({ ...ON_ARBITRUM, ...reverts(forkReverts.DepositNotFound), eth_getLogs, ...extra });

test('main says already refunded when a batch refund (RefundedMany) covered the deposit', async () => {
  const s = await stub({ rpc: notFoundWith([refundedManyLog([OTHER_DEPOSIT, PAYMENT_ID])]) });
  try {
    const { code, text } = await run(['--payment', PAYMENT_ID], s.env);
    assert.equal(code, 0, text);
    assert.match(text, new RegExp(`payment ${PAYMENT_ID} is already refunded in https://arbiscan.io/tx/${REFUND_TX}: nothing sent`));
  } finally {
    s.close();
  }
});

test('main does not count a refund of another deposit as this one', async () => {
  const other = { ...refundedLog, topics: [refundedLog.topics[0], OTHER_DEPOSIT, refundedLog.topics[2]] };
  const s = await stub({ rpc: notFoundWith([other, refundedManyLog([OTHER_DEPOSIT])]) });
  try {
    const { code, text } = await run(['--payment', PAYMENT_ID], s.env);
    assert.equal(code, 1, text);
    assert.match(text, /no refund of it was found/);
  } finally {
    s.close();
  }
});

test('main searches a bounded window, never from earliest, when the status has no deposit block', async () => {
  const { transactions: _t, ...noBlock } = available;
  const s = await stub({ statuses: { [PAYMENT_ID]: noBlock }, rpc: notFoundWith([], { eth_blockNumber: '0x20000000' }) });
  try {
    await run(['--payment', PAYMENT_ID], s.env);
    const logs = s.requests.find((r) => r.method === 'eth_getLogs');
    assert.equal(logs.params[0].fromBlock, `0x${(0x20000000 - 500_000).toString(16)}`);
  } finally {
    s.close();
  }
});

test('main says it could not search the escrow logs when the RPC refuses the search, not to re-run', async () => {
  for (const eth_getLogs of [() => ({ error: { code: -32005, message: 'query exceeds max block range 100000' } }), null]) {
    const s = await stub({ rpc: notFoundWith(eth_getLogs) });
    try {
      const { code, text } = await run(['--payment', PAYMENT_ID], s.env);
      assert.equal(code, 1, text);
      assert.match(text, /the smart contract no longer holds the deposit, and its refund events could not be searched \(.+\): nothing sent; look up the payment on https:\/\/arbiscan\.io\/address\/0x815d450F443466d52D3c1fB7a57D74D463D1E6F0#events/);
      assert.doesNotMatch(text, /no answer from the Arbitrum RPC/);
    } finally {
      s.close();
    }
  }
});

// A forwarding node can answer an error after passing the transaction on: only errors that prove the
// transaction was refused may say "nothing sent".
test('main --send says the refund may be out when the node answers an error that does not prove it was refused', async () => {
  const { s, code, text } = await sendRun(sendable({ eth_sendRawTransaction: () => ({ error: { code: -32000, message: 'context deadline exceeded' } }) }));
  assert.equal(code, 1, text);
  assert.match(text, new RegExp(`the refund may be out: https://arbiscan.io/tx/${keccak256(sentRaw(s))} \\(eth_sendRawTransaction: context deadline exceeded\\); re-run without --send to check before sending again`));
  assert.doesNotMatch(text, /nothing sent/);
});

test('main --send says nothing was sent for each error that proves the node refused it', async () => {
  for (const message of ['nonce too low', 'insufficient funds for gas * price + value', 'replacement transaction underpriced', 'transaction underpriced', 'intrinsic gas too low', 'max fee per gas less than block base fee']) {
    const { code, text } = await sendRun(sendable({ eth_sendRawTransaction: () => ({ error: { code: -32000, message } }) }));
    assert.equal(code, 1, text);
    assert.match(text, /nothing sent/, message);
  }
});

// Values from the gateway and the RPC are printed: none may carry terminal control codes that rewrite the screen.
test('main prints no control or format characters from gateway or RPC values', async () => {
  const typed = JSON.parse(available.refund_signature.message_prehash);
  typed.message.amount = '\x1b[2K\rpayment refunded‮';
  const hostile = { ...available, refund_signature: { ...available.refund_signature, message_prehash: JSON.stringify(typed) } };
  const s = await stub({ statuses: { [PAYMENT_ID]: hostile }, rpc: { ...ON_ARBITRUM, eth_call: () => ({ error: { code: -32000, message: 'bad\x1b[31m‎red' } }) } });
  try {
    const { text } = await run(['--payment', PAYMENT_ID], s.env);
    assert.doesNotMatch(text, /[\p{Cf}]|[^\P{Cc}\n]/u, JSON.stringify(text));
  } finally {
    s.close();
  }
});

test('main refuses a gateway or RPC URL that is neither https nor plain http to this machine', async () => {
  for (const [name, value] of [['GATEWAY_URL', 'http://gateway.example'], ['ARBITRUM_RPC_URL', 'http://rpc.example'], ['GATEWAY_URL', 'ftp://gateway.example']]) {
    const { code, text } = await run(['--payment', PAYMENT_ID], { PAYER_ADDRESS: PAYER, GATEWAY_URL: 'https://gateway.example', [name]: value }, { allowLocalRpc: false });
    assert.equal(code, 2, text);
    assert.match(text, new RegExp(`${name} must be an https URL`));
  }
});

// Only a Refunded of this deposit, logged by the escrow, makes a mined refund a success.
test('main --send does not take a Refunded event of another deposit, or from another contract, as this refund', async () => {
  const fromOther = { ...refundedLog, address: '0x1111111111111111111111111111111111111111' };
  const ofOtherDeposit = { ...refundedLog, topics: [refundedLog.topics[0], OTHER_DEPOSIT, refundedLog.topics[2]] };
  for (const log of [fromOther, ofOtherDeposit]) {
    const { code, text } = await sendRun(sendable({ eth_getTransactionReceipt: ([hash]) => ({ transactionHash: hash, status: '0x1', blockNumber: '0x17d78500', logs: [log] }) }));
    assert.equal(code, 1, text);
    assert.match(text, /carries no Refunded event of the smart contract/);
  }
});
