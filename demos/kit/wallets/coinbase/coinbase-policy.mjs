// The demo account's CDP policy: what Coinbase itself lets the account sign or send, on top of the
// signer's own checks, so a caller holding the keys without the purchase flow still gets only Permit2
// deposits to the settlement vault and the one approve. CDP accepts an operation no rule names, so the
// policy rejects every other operation outright. Whoever holds the API key and wallet secret can still
// change the policy: it narrows what the keys do, it doesn't replace keeping them.
//
// CDP can't match the typed data's domain chainId; pinning the token does it, since the source token's
// address is that chain's.
import { PERMIT2_DEPOSIT_TYPES, DEPOSIT_PRIMARY_TYPE, DEPOSIT_PINS, PERMIT2 } from '../../atum/deposit-check.mjs';

/** CDP's names for the chains a demo account sends its approve on. */
export const CDP_NETWORKS = Object.freeze({ 'eip155:42161': 'arbitrum', 'eip155:8453': 'base', 'eip155:1': 'ethereum', 'eip155:10': 'optimism', 'eip155:137': 'polygon' });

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

export const POLICY_DESCRIPTION = 'Atum demo, Permit2 deposits and the approve';

/**
 * The account-scope policy body for POST /v2/policy-engine/policies: accept only a Permit2 deposit of
 * `token` to the pinned settlement vault, reserver and releaser, of at most `maxDeposit`, and the
 * approve of Permit2 for at most `maxApprove` on `network`; reject message, hash and user-operation signing.
 */
export function coinbaseWalletPolicy({ network, token, maxDeposit, maxApprove }) {
  const pins = DEPOSIT_PINS[network];
  const cdpNetwork = CDP_NETWORKS[network];
  if (!pins || !cdpNetwork) throw new Error(`no Coinbase demo policy for ${network}`);
  const approveCriteria = [
    { type: 'evmAddress', addresses: [token], operator: 'in' },
    { type: 'ethValue', ethValue: '0', operator: '==' },
    {
      type: 'evmData',
      abi: APPROVE_ABI,
      conditions: [
        {
          function: 'approve',
          params: [
            { name: 'spender', operator: 'in', values: [PERMIT2] },
            { name: 'amount', operator: '<=', value: String(maxApprove) },
          ],
        },
      ],
    },
  ];
  const any = [{ type: 'ethValue', ethValue: '0', operator: '>=' }];
  return {
    scope: 'account',
    description: POLICY_DESCRIPTION,
    rules: [
      {
        action: 'accept',
        operation: 'signEvmTypedData',
        criteria: [
          { type: 'evmTypedDataVerifyingContract', addresses: [PERMIT2], operator: 'in' },
          {
            type: 'evmTypedDataField',
            types: { primaryType: DEPOSIT_PRIMARY_TYPE, types: PERMIT2_DEPOSIT_TYPES },
            conditions: [
              { path: 'spender', operator: 'in', addresses: [pins.escrow] },
              { path: 'permitted.token', operator: 'in', addresses: [token] },
              { path: 'permitted.amount', operator: '<=', value: String(maxDeposit) },
              { path: 'witness.reserver', operator: 'in', addresses: [pins.reserver] },
              { path: 'witness.releaser', operator: 'in', addresses: [pins.releaser] },
            ],
          },
        ],
      },
      { action: 'accept', operation: 'sendEvmTransaction', criteria: [{ type: 'evmNetwork', networks: [cdpNetwork], operator: 'in' }, ...approveCriteria] },
      { action: 'accept', operation: 'signEvmTransaction', criteria: approveCriteria },
      { action: 'reject', operation: 'signEvmMessage', criteria: [{ type: 'evmMessage', match: '.*' }] },
      { action: 'reject', operation: 'signEvmHash' },
      { action: 'reject', operation: 'prepareUserOperation', criteria: any },
      { action: 'reject', operation: 'sendUserOperation', criteria: any },
    ],
  };
}

// A rule as CDP stores it, with object keys sorted and hex strings in lower case: whether CDP keeps key
// order or address case is not documented. Array order stays, since a type's field order is part of it.
function canonical(v) {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical(v[k])]));
  return typeof v === 'string' && /^0x[0-9a-fA-F]+$/.test(v) ? v.toLowerCase() : v;
}
const ruleKey = (rule) => JSON.stringify(canonical(rule));

/** What is wrong with `policy` (as GET /v2/policy-engine/policies/<id> answers it) against `expected`. */
export function policyProblems(policy, expected) {
  const fix = 'run coinbase-wallet-admin policy';
  const problems = [];
  if (policy.scope !== 'account') problems.push(`the account's policy ${policy.id} is ${policy.scope}-scope, not account-scope; ${fix}`);
  if (policy.status && policy.status !== 'active') problems.push(`the account's policy ${policy.id} is ${policy.status}: resume it`);
  const want = expected.rules.map(ruleKey);
  const got = (policy.rules ?? []).map(ruleKey);
  if (want.length !== got.length || want.some((key, i) => key !== got[i])) problems.push(`the account's policy ${policy.id} is not the demo policy; ${fix}`);
  return problems;
}
