// Tests for the demo wallet's Privy policies.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { approvePolicy, depositPolicy, policyProblems } from './privy-policy.mjs';
import { privySigner } from './privy-signer.mjs';
import { DEPOSIT_TYPED_DATA_TYPES } from '../../atum/deposit-check.mjs';
import { preparedFor, PRODUCTION_DEPOSIT_PINS, TEST_AGENT } from '../../test/test-support.mjs';
import { Interface } from 'ethers';

const ARBITRUM_USDC = '0xaf88d065e77c8cC2239327C5EDb3A432268e5831';
const PERMIT2 = '0x000000000022D473030F116dDEE9F6B43aC78BA3';
const PAYER = '0x4D1B67108f3055E5c878212B937ADE895f299A63';
const params = { network: 'eip155:42161', token: ARBITRUM_USDC, pins: PRODUCTION_DEPOSIT_PINS, maxDeposit: 101_000n, maxApprove: 2_000_000n };
const agent = () => depositPolicy(params);
const wallet = () => approvePolicy(params);
const depositRule = () => agent().rules[0];

// Privy matches a typed-data condition only when its types are exactly the ones signed.
test('the deposit rule names the typed data types the signer sends', () => {
  const messageConditions = depositRule().conditions.filter((c) => c.field_source === 'ethereum_typed_data_message');
  assert.ok(messageConditions.length > 0);
  for (const c of messageConditions) assert.deepEqual(c.typed_data, { types: DEPOSIT_TYPED_DATA_TYPES, primary_type: 'PermitWitnessTransferFrom' });
});

// A local stand-in for Privy's rule matching, as its docs describe it: a request is allowed when every
// condition of some ALLOW rule for its method holds. Fields are dot paths; eq compares the strings as
// given, lte the numbers. It checks the policy's paths and values against what this tool really sends;
// how the real Privy compares (address case, number formats) is for the live probe to confirm.
function allows(policy, method, request) {
  const read = (c) => {
    if (c.field_source === 'ethereum_typed_data_domain') return request.typed_data.domain[c.field];
    if (c.field_source === 'ethereum_typed_data_message') {
      if (JSON.stringify(c.typed_data) !== JSON.stringify({ types: request.typed_data.types, primary_type: request.typed_data.primary_type })) return undefined;
      return c.field.split('.').reduce((v, k) => v?.[k], request.typed_data.message);
    }
    if (c.field_source === 'ethereum_transaction') return c.field === 'chain_id' ? request.caip2.split(':')[1] : request.transaction[c.field];
    if (c.field_source === 'ethereum_calldata') {
      const [fn, input] = c.field.split('.');
      const iface = new Interface(c.abi);
      const decoded = iface.decodeFunctionData(fn, request.transaction.data);
      return decoded[input];
    }
    return undefined;
  };
  const holds = (c) => {
    const v = read(c);
    if (v === undefined) return false;
    if (c.operator === 'eq') return String(v) === c.value;
    if (c.operator === 'lte') return BigInt(v) <= BigInt(c.value);
    return false;
  };
  return policy.rules.some((r) => r.method === method && r.action === 'ALLOW' && r.conditions.every(holds));
}

// The typed data the Privy signer sends for a prepared deposit, captured from its request.
async function sentTypedData(prepared, over = {}) {
  let sent;
  const fetch = async (_url, init) => {
    sent = JSON.parse(init.body).params;
    return new Response(JSON.stringify({ error: 'captured' }), { status: 400 });
  };
  const signer = privySigner({ payer: PAYER, apiUrl: 'https://api.privy.io', appId: 'a', walletId: 'w', authorization: 'x', agent: TEST_AGENT, network: 'eip155:42161', token: ARBITRUM_USDC, pins: PRODUCTION_DEPOSIT_PINS, deadlineAt: Date.now() + 60_000, maxAmount: 1_000_000n, fetch, ...over });
  await signer.sign(prepared.sender_auth.signed_messages[0]).catch(() => {});
  return sent;
}

test('the agent\'s policy allows the deposit the Privy signer sends', async () => {
  const sent = await sentTypedData(await preparedFor('you', {}, { payer: PAYER }));
  assert.ok(sent, 'the signer sent typed data');
  assert.equal(allows(agent(), 'eth_signTypedData_v4', sent), true);
});

test('the agent\'s policy allows a deposit of exactly the cap', async () => {
  const sent = await sentTypedData(await preparedFor('you', {}, { payer: PAYER }));
  sent.typed_data.message.permitted.amount = '101000';
  assert.equal(allows(agent(), 'eth_signTypedData_v4', sent), true);
});

const tweaks = {
  'another spender': (td) => (td.message.spender = '0x000000000000000000000000000000000000dEaD'),
  'another token': (td) => (td.message.permitted.token = '0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9'),
  'more than the cap': (td) => (td.message.permitted.amount = '101001'),
  'another reserver': (td) => (td.message.witness.reserver = '0x000000000000000000000000000000000000bEEF'),
  'another releaser': (td) => (td.message.witness.releaser = '0x000000000000000000000000000000000000bEEF'),
  'another chain': (td) => (td.domain.chainId = 8453),
  'another contract': (td) => (td.domain.verifyingContract = '0x1111111111111111111111111111111111111111'),
  'other types': (td) => td.types.DepositWitness.reverse(),
};
for (const [what, tweak] of Object.entries(tweaks)) {
  test(`the agent's policy denies a deposit with ${what}`, async () => {
    const sent = await sentTypedData(await preparedFor('you', {}, { payer: PAYER }));
    tweak(sent.typed_data);
    assert.equal(allows(agent(), 'eth_signTypedData_v4', sent), false);
  });
}

// The approve wallet-admin sends through eth_sendTransaction (privy-wallet-admin.mjs approve).
const approveRequest = (amount, over = {}) => ({
  caip2: 'eip155:42161',
  transaction: { to: ARBITRUM_USDC, data: new Interface(['function approve(address,uint256)']).encodeFunctionData('approve', [PERMIT2, amount]) },
  ...over,
});

test('the wallet\'s policy allows the approve of Permit2 from 0, a revoke, up to 2 USDC, and nothing past it', () => {
  assert.equal(allows(wallet(), 'eth_sendTransaction', approveRequest(0n)), true);
  assert.equal(allows(wallet(), 'eth_sendTransaction', approveRequest(2_000_000n)), true);
  assert.equal(allows(wallet(), 'eth_sendTransaction', approveRequest(2_000_001n)), false);
});

test('the wallet\'s policy denies an approve to another spender, of another token, on another chain, and any other method', () => {
  const other = new Interface(['function approve(address,uint256)']).encodeFunctionData('approve', ['0x000000000000000000000000000000000000dEaD', 1n]);
  assert.equal(allows(wallet(), 'eth_sendTransaction', approveRequest(1n, { transaction: { to: ARBITRUM_USDC, data: other } })), false);
  assert.equal(allows(wallet(), 'eth_sendTransaction', approveRequest(1n, { transaction: { ...approveRequest(1n).transaction, to: '0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9' } })), false);
  assert.equal(allows(wallet(), 'eth_sendTransaction', approveRequest(1n, { caip2: 'eip155:8453' })), false);
  assert.equal(allows(wallet(), 'personal_sign', approveRequest(1n)), false);
});

// The split is the point of the owner-key setup: the agent's key can deposit but not approve, and the
// wallet's policy, which holds for the owner, allows the approve but no deposit.
test('the agent\'s policy denies the approve, and the wallet\'s policy denies the deposit', async () => {
  const sent = await sentTypedData(await preparedFor('you', {}, { payer: PAYER }));
  assert.equal(allows(agent(), 'eth_sendTransaction', approveRequest(1n)), false);
  assert.equal(allows(wallet(), 'eth_signTypedData_v4', sent), false);
  assert.deepEqual([agent().rules.length, wallet().rules.length], [1, 1]);
});

test('the wallet\'s policy needs no pins, and the agent\'s refuses to be built without them', () => {
  assert.equal(approvePolicy({ ...params, pins: undefined }).rules.length, 1);
  assert.throws(() => depositPolicy({ ...params, pins: undefined }), /pins no settlement vault/);
});

const LABEL = 'the agent\'s policy';

// What Privy answers for the policy it stored: the body as sent, plus ids and a timestamp.
const stored = (body = agent()) => ({ ...body, id: 'tb54eps4z44ed0jepousxi4n', owner_id: null, created_at: 1741833088894, rules: body.rules.map((r, i) => ({ id: `rule${i}`, ...r })) });

test('policyProblems: the policy as created has none', () => {
  assert.deepEqual(policyProblems(stored(), agent(), LABEL), []);
});

test('policyProblems: a policy whose rules differ is a problem', () => {
  const loose = agent();
  loose.rules[0].conditions = loose.rules[0].conditions.filter((c) => c.field !== 'spender');
  assert.deepEqual(policyProblems(stored(loose), agent(), LABEL), ['the agent\'s policy tb54eps4z44ed0jepousxi4n is not the demo\'s: its rule "Permit2 deposit to the Atum escrow" differs; run wallet-admin setup']);
});

test('policyProblems: an extra rule is a problem', () => {
  const extra = agent();
  extra.rules.push({ name: 'anything', method: '*', conditions: [], action: 'ALLOW' });
  assert.match(policyProblems(stored(extra), agent(), LABEL)[0], /has a rule "anything" the demo's does not/);
});

test('policyProblems: a broad rule with a demo rule\'s name, placed before it, is a problem', () => {
  const shadowed = agent();
  shadowed.rules.unshift({ name: 'Permit2 deposit to the Atum escrow', method: '*', action: 'ALLOW', conditions: [] });
  assert.deepEqual(policyProblems(stored(shadowed), agent(), LABEL), ['the agent\'s policy tb54eps4z44ed0jepousxi4n has a rule "Permit2 deposit to the Atum escrow" the demo\'s does not; run wallet-admin setup']);
});

test('policyProblems: a policy for another chain type is a problem', () => {
  assert.deepEqual(policyProblems(stored({ ...agent(), chain_type: 'solana' }), agent(), LABEL), ['the agent\'s policy tb54eps4z44ed0jepousxi4n is for chain type "solana", not "ethereum"; run wallet-admin setup']);
});

test('policyProblems: keys in another order and addresses in lower case are the same policy', () => {
  const reorder = (v) => (Array.isArray(v) ? v.map(reorder) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).reverse().map(([k, x]) => [k, reorder(x)])) : typeof v === 'string' && v.startsWith('0x') ? v.toLowerCase() : v);
  assert.deepEqual(policyProblems(reorder(stored()), agent(), LABEL), []);
});
