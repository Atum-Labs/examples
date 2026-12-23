// Tests for the demo's limits: the per-payment cap, the wallet's limits, the Privy policy that enforces
// them, and the pinned fulfillment proxy. A change to any of them on a mainnet wallet must fail here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FULFILLMENT_PROXY, MAX_AMOUNT, MAX_SOURCE_AMOUNT, SOURCE, WALLET_LIMITS, purchaseConfig, walletAdmin } from './stack.mjs';
import { UsageError } from '../kit/runs/run-record.mjs';

const ARBITRUM_USDC = '0xaf88d065e77c8cC2239327C5EDb3A432268e5831';
const PERMIT2 = '0x000000000022D473030F116dDEE9F6B43aC78BA3';
const hex = (n) => `0x${n.toString(16)}`;
const policies = walletAdmin.policies();
const rule = (policy, method) => policies[policy].rules.find((r) => r.method === method);
const condition = (r, field) => r.conditions.find((c) => c.field === field);

test('a payment is capped at 0.10 USDC, and a deposit at the cap plus the 1% margin', () => {
  assert.equal(MAX_AMOUNT, 100_000n);
  assert.equal(MAX_SOURCE_AMOUNT, 101_000n);
});

test('the wallet is held to USDC on Arbitrum and the demo limits', () => {
  assert.equal(SOURCE.network, 'eip155:42161');
  assert.equal(SOURCE.token, ARBITRUM_USDC);
  assert.equal(WALLET_LIMITS.network, 'eip155:42161');
  assert.equal(WALLET_LIMITS.token, ARBITRUM_USDC);
  assert.equal(WALLET_LIMITS.maxDeposit, MAX_SOURCE_AMOUNT);
  assert.equal(WALLET_LIMITS.maxApprove, 2_000_000n);
  assert.equal(WALLET_LIMITS.maxBalance, 5_000_000n);
  assert.equal(WALLET_LIMITS.maxGas, 1_000_000_000_000_000n);
  assert.ok(WALLET_LIMITS.typicalDeposit <= WALLET_LIMITS.maxDeposit);
  assert.ok(Object.isFrozen(WALLET_LIMITS));
});

test("the agent key's Privy policy allows a deposit of at most one capped payment, and nothing else", () => {
  const deposit = rule('deposit', 'eth_signTypedData_v4');
  assert.equal(condition(deposit, 'chainId').value, '42161');
  assert.equal(condition(deposit, 'verifyingContract').value, PERMIT2);
  assert.equal(condition(deposit, 'permitted.token').value, ARBITRUM_USDC);
  assert.deepEqual(condition(deposit, 'permitted.amount'), { ...condition(deposit, 'permitted.amount'), operator: 'lte', value: hex(MAX_SOURCE_AMOUNT) });
  assert.deepEqual(policies.deposit.rules.map((r) => r.method), ['eth_signTypedData_v4']);
});

test("the wallet's Privy policy allows the approve of Permit2 up to 2 USDC, and nothing else", () => {
  const approve = rule('approve', 'eth_sendTransaction');
  assert.equal(condition(approve, 'to').value, ARBITRUM_USDC);
  assert.equal(condition(approve, 'approve.spender').value, PERMIT2);
  assert.deepEqual(condition(approve, 'approve.amount'), { ...condition(approve, 'approve.amount'), operator: 'lte', value: hex(2_000_000n) });
  assert.deepEqual(policies.approve.rules.map((r) => r.method), ['eth_sendTransaction']);
});

const env = { GATEWAY_URL: 'http://127.0.0.1:1', FULFILLMENT_PROXY };

test('purchaseConfig takes the pinned fulfillment proxy, in any letter case', () => {
  assert.equal(purchaseConfig(env, { wallet: {} }).proxy, FULFILLMENT_PROXY);
  assert.equal(purchaseConfig({ ...env, FULFILLMENT_PROXY: FULFILLMENT_PROXY.toLowerCase() }, { wallet: {} }).proxy, FULFILLMENT_PROXY);
});

test('purchaseConfig refuses any other fulfillment proxy, and a missing one', () => {
  const other = '0x1FaF7640110Fb09BaD288dBEf5B4f676b0eC1933';
  assert.throws(() => purchaseConfig({ ...env, FULFILLMENT_PROXY: other }, { wallet: {} }), (err) => err instanceof UsageError && err.message.includes(other));
  assert.throws(() => purchaseConfig({ GATEWAY_URL: env.GATEWAY_URL }, { wallet: {} }), /FULFILLMENT_PROXY is not set/);
});
