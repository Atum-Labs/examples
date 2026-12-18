// The demo wallet's Privy policy: what Privy itself lets the wallet sign or send, on top of the
// signer's own checks: only Permit2 deposits to the pinned settlement vault, and the approve of Permit2.
// It guards against mistakes (a bug here, a wrong address, an oversized deposit), not against a
// compromised agent: the wallet has no owner, so the app credential the agent's requests carry can also
// detach the policy. What a compromised agent can spend is the wallet's balance, so fund it with only
// what the demo needs. Giving the wallet an owner key closes this: examples#73.
import { DEPOSIT_TYPED_DATA_TYPES, DEPOSIT_PRIMARY_TYPE, PERMIT2 } from '../../atum/deposit-check.mjs';
const APPROVE_ABI = [
  {
    type: 'function',
    name: 'approve',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'spender', type: 'address' },
      { name: 'amount', type: 'uint256' },
    ],
    outputs: [{ name: '', type: 'bool' }],
  },
];

const hex = (n) => `0x${n.toString(16)}`;
const policyOf = (name, rule) => ({ version: '1.0', name, chain_type: 'ethereum', rules: [rule] });

/**
 * The agent's policy, a body for POST /v1/policies: allow only a Permit2 deposit of `token` from
 * `network` to the stack's pinned escrow, reserver and releaser (`pins`, as checkDeposit takes them), of
 * at most `maxDeposit`. Privy denies whatever no rule allows, the approve included.
 */
export function depositPolicy({ network, token, pins, maxDeposit }) {
  if (!pins?.escrow || !pins.reserver || !pins.releaser) throw new Error(`the stack pins no settlement vault, reserver and releaser for ${network}`);
  const typedData = { types: DEPOSIT_TYPED_DATA_TYPES, primary_type: DEPOSIT_PRIMARY_TYPE };
  const message = (field, operator, value) => ({ field_source: 'ethereum_typed_data_message', typed_data: typedData, field, operator, value });
  return policyOf('Atum demo agent: Permit2 deposits only', {
    name: 'Permit2 deposit to the Atum escrow',
    method: 'eth_signTypedData_v4',
    action: 'ALLOW',
    conditions: [
      { field_source: 'ethereum_typed_data_domain', field: 'chainId', operator: 'eq', value: network.split(':')[1] },
      { field_source: 'ethereum_typed_data_domain', field: 'verifyingContract', operator: 'eq', value: PERMIT2 },
      message('spender', 'eq', pins.escrow),
      message('permitted.token', 'eq', token),
      message('permitted.amount', 'lte', hex(maxDeposit)),
      message('witness.reserver', 'eq', pins.reserver),
      message('witness.releaser', 'eq', pins.releaser),
    ],
  });
}

/**
 * The wallet's own policy, a body for POST /v1/policies: allow only the USDC approve of Permit2 on
 * `network` for at most `maxApprove`. Privy denies whatever no rule allows, a deposit included.
 */
export function approvePolicy({ network, token, maxApprove }) {
  const calldata = (field, operator, value) => ({ field_source: 'ethereum_calldata', abi: APPROVE_ABI, field, operator, value });
  return policyOf('Atum demo wallet: the approve of Permit2 only', {
    name: 'USDC approve of Permit2',
    method: 'eth_sendTransaction',
    action: 'ALLOW',
    conditions: [
      { field_source: 'ethereum_transaction', field: 'to', operator: 'eq', value: token },
      { field_source: 'ethereum_transaction', field: 'chain_id', operator: 'eq', value: network.split(':')[1] },
      calldata('approve.spender', 'eq', PERMIT2),
      calldata('approve.amount', 'lte', hex(maxApprove)),
    ],
  });
}

/** Both rules in one policy, what `wallet-admin policy` puts on the wallet until the owner-key setup replaces it. */
export function demoWalletPolicy(params) {
  return { ...depositPolicy(params), name: 'Atum demo wallet: Permit2 deposits and the approve', rules: [...depositPolicy(params).rules, ...approvePolicy(params).rules] };
}

// A rule as Privy stores it, minus its id, with object keys sorted and hex strings in lower case: Privy
// echoes the rules as sent, but whether it keeps key order or address case is not documented. Array
// order stays, since the order of a type's fields is part of what Privy matches.
function canonical(v) {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical(v[k])]));
  return typeof v === 'string' && /^0x[0-9a-fA-F]+$/.test(v) ? v.toLowerCase() : v;
}
function ruleKey({ id: _, ...rule }) {
  return JSON.stringify(canonical(rule));
}

/**
 * What is wrong with `policy` (as GET /v1/policies/<id> answers it) against `expected` (demoWalletPolicy).
 * The rules are matched whole, never by name: a rule is only a name Privy stores, so a broad rule can
 * carry a demo rule's name.
 */
export function policyProblems(policy, expected) {
  const fix = 'run wallet-admin policy';
  const problems = [];
  if (policy.chain_type !== expected.chain_type) problems.push(`the Privy wallet's policy ${policy.id} is for chain type "${policy.chain_type}", not "${expected.chain_type}"; ${fix}`);
  const missing = [...expected.rules];
  const extra = [];
  for (const rule of policy.rules) {
    const i = missing.findIndex((r) => ruleKey(r) === ruleKey(rule));
    if (i >= 0) missing.splice(i, 1);
    else extra.push(rule);
  }
  for (const rule of extra) {
    const differs = missing.some((r) => r.name === rule.name);
    problems.push(differs
      ? `the Privy wallet's policy ${policy.id} is not the demo wallet's: its rule "${rule.name}" differs; ${fix}`
      : `the Privy wallet's policy ${policy.id} has a rule "${rule.name}" the demo wallet's does not; ${fix}`);
  }
  for (const rule of missing) if (!extra.some((r) => r.name === rule.name)) problems.push(`the Privy wallet's policy ${policy.id} has no rule "${rule.name}"; ${fix}`);
  return problems;
}
