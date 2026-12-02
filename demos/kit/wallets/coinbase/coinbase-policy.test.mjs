// Tests for the demo account's CDP policy and the check of a stored policy against it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { coinbaseWalletPolicy, policyProblems, POLICY_DESCRIPTION } from './coinbase-policy.mjs';
import { DEPOSIT_PINS, PERMIT2 } from '../../atum/deposit-check.mjs';

const ARBITRUM_USDC = '0xaf88d065e77c8cC2239327C5EDb3A432268e5831';
const policy = coinbaseWalletPolicy({ network: 'eip155:42161', token: ARBITRUM_USDC, maxDeposit: 101_000n, maxApprove: 2_000_000n });
const rule = (operation) => policy.rules.find((r) => r.operation === operation);

// CDP accepts an operation no rule names (the policy engine's evaluation rules), so every EVM
// operation an API-key account can do must be named.
test('every EVM operation of an API-key account is named by a rule', () => {
  for (const operation of ['signEvmTransaction', 'sendEvmTransaction', 'signEvmMessage', 'signEvmTypedData', 'signEvmHash', 'prepareUserOperation', 'sendUserOperation']) {
    assert.ok(rule(operation), operation);
  }
  for (const operation of ['signEvmMessage', 'signEvmHash', 'prepareUserOperation', 'sendUserOperation']) assert.equal(rule(operation).action, 'reject', operation);
});

test('the deposit rule pins Permit2, the settlement vault, the token, the cap, the reserver and the releaser', () => {
  const pins = DEPOSIT_PINS['eip155:42161'];
  const [contract, fields] = rule('signEvmTypedData').criteria;
  assert.deepEqual(contract, { type: 'evmTypedDataVerifyingContract', addresses: [PERMIT2], operator: 'in' });
  assert.equal(fields.types.primaryType, 'PermitWitnessTransferFrom');
  assert.deepEqual(fields.conditions, [
    { path: 'spender', operator: 'in', addresses: [pins.escrow] },
    { path: 'permitted.token', operator: 'in', addresses: [ARBITRUM_USDC] },
    { path: 'permitted.amount', operator: '<=', value: '101000' },
    { path: 'witness.reserver', operator: 'in', addresses: [pins.reserver] },
    { path: 'witness.releaser', operator: 'in', addresses: [pins.releaser] },
  ]);
});

test('the approve rule allows only approve(Permit2) of the token, up to the cap, on Arbitrum, with no ETH', () => {
  const send = rule('sendEvmTransaction');
  assert.deepEqual(send.criteria[0], { type: 'evmNetwork', networks: ['arbitrum'], operator: 'in' });
  const [to, value, data] = send.criteria.slice(1);
  assert.deepEqual(to, { type: 'evmAddress', addresses: [ARBITRUM_USDC], operator: 'in' });
  assert.deepEqual(value, { type: 'ethValue', ethValue: '0', operator: '==' });
  assert.deepEqual(data.conditions, [{ function: 'approve', params: [{ name: 'spender', operator: 'in', values: [PERMIT2] }, { name: 'amount', operator: '<=', value: '2000000' }] }]);
  assert.deepEqual(rule('signEvmTransaction').criteria, send.criteria.slice(1));
});

test('the description fits what CDP takes', () => {
  assert.match(POLICY_DESCRIPTION, /^[A-Za-z0-9 ,.]{1,50}$/);
});

test('a chain without pinned parties or a CDP name gets no policy', () => {
  assert.throws(() => coinbaseWalletPolicy({ network: 'eip155:1', token: ARBITRUM_USDC, maxDeposit: 1n, maxApprove: 1n }), /no Coinbase demo policy for eip155:1/);
});

const stored = (over = {}) => ({ id: '11111111-2222-3333-4444-555555555555', scope: 'account', status: 'active', ...structuredClone(policy), ...over });

test('a stored policy that matches, with keys reordered and addresses in another case, has no problems', () => {
  const back = stored();
  back.rules = back.rules.map((r) => Object.fromEntries(Object.entries(JSON.parse(JSON.stringify(r).replace(/0x[0-9a-fA-F]{40}/g, (a) => a.toUpperCase().replace('0X', '0x')))).reverse()));
  assert.deepEqual(policyProblems(back, policy), []);
});

test('a stored policy with another cap, scope or status is not the demo policy', () => {
  const raised = stored();
  raised.rules[0].criteria[1].conditions[2].value = '999999999';
  assert.match(policyProblems(raised, policy).join(), /is not the demo policy/);
  assert.match(policyProblems(stored({ scope: 'project' }), policy).join(), /project-scope, not account-scope/);
  assert.match(policyProblems(stored({ status: 'paused' }), policy).join(), /is paused: resume it/);
  assert.match(policyProblems(stored({ rules: policy.rules.slice(0, 2) }), policy).join(), /is not the demo policy/);
});
