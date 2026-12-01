// A SenderSigner backed by a Privy server wallet: the SDK hands it the Permit2
// deposit message, and Privy's eth_signTypedData_v4 signs it. In Muse the credential is a
// surrogate that the egress proxy swaps for the real value, so it is sent exactly as given.

import { hashTypedData } from 'viem';
import { TypedDataEncoder, recoverAddress, getAddress } from 'ethers';

// The Permit2 domain fields in the order Privy has signed them.
const PERMIT2_DOMAIN_TYPE = [
  { name: 'name', type: 'string' },
  { name: 'chainId', type: 'uint256' },
  { name: 'verifyingContract', type: 'address' },
];

const PERMIT2 = '0x000000000022D473030F116dDEE9F6B43aC78BA3';

// The Permit2 deposit's types as the SDK builds them (SDK 6.0.0), in order. The signer sends only
// these, and Privy's policy (privy-policy.mjs) matches typed data only when its types are exactly
// the ones signed, EIP712Domain first.
const PERMIT2_DEPOSIT_TYPES = Object.freeze({
  PermitWitnessTransferFrom: [
    { name: 'permitted', type: 'TokenPermissions' },
    { name: 'spender', type: 'address' },
    { name: 'nonce', type: 'uint256' },
    { name: 'deadline', type: 'uint256' },
    { name: 'witness', type: 'DepositWitness' },
  ],
  TokenPermissions: [
    { name: 'token', type: 'address' },
    { name: 'amount', type: 'uint256' },
  ],
  DepositWitness: [
    { name: 'depositRequestHash', type: 'bytes32' },
    { name: 'destination', type: 'string' },
    { name: 'reserver', type: 'address' },
    { name: 'releaser', type: 'address' },
  ],
});
export const DEPOSIT_TYPED_DATA_TYPES = Object.freeze({ EIP712Domain: PERMIT2_DOMAIN_TYPE, ...PERMIT2_DEPOSIT_TYPES });
export const DEPOSIT_PRIMARY_TYPE = 'PermitWitnessTransferFrom';

// The deposit's parties per source chain, pinned here rather than taken from the gateway's /v1/defaults,
// which is where the SDK gets them: the escrow is the Permit2 spender, the reserver names the settler
// the escrow pays, and the releaser signs the release. With any of them the gateway's choice, a wrong
// or intercepted gateway could route the deposit to itself. These are production-mainnet's values,
// as its /v1/defaults returns them (recorded in fixtures/).
const PRODUCTION = Object.freeze({
  escrow: '0x815d450F443466d52D3c1fB7a57D74D463D1E6F0',
  reserver: '0xA8062A58adBF640D4eA994da355C124F5866720C',
  releaser: '0x27050EE47befC43F4dF7807a7AA8073039e5fa89',
});
export const DEPOSIT_PINS = Object.freeze({ 'eip155:42161': PRODUCTION, 'eip155:8453': PRODUCTION });

const sameAddress = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

/**
 * Refuses typed data that isn't a Permit2 deposit of the source token to the pinned escrow, reserver
 * and releaser, on the signer's own chain, for at most the payment's max amount.
 * Every expected value comes from the signer's own settings, never from the typed data.
 */
function checkDeposit({ domain, types, primaryType, message }, { network, token, maxAmount }) {
  if (primaryType !== DEPOSIT_PRIMARY_TYPE) throw new Error(`refusing to sign: ${primaryType} is not a Permit2 deposit`);
  if (JSON.stringify(types) !== JSON.stringify(PERMIT2_DEPOSIT_TYPES)) throw new Error("refusing to sign: the typed data's types are not the Permit2 deposit's");
  const chainId = Number(domain.chainId);
  if (`eip155:${chainId}` !== network) throw new Error(`refusing to sign: the deposit is for chain ${chainId}, this signer pays from ${network}`);
  if (!sameAddress(domain.verifyingContract, PERMIT2)) {
    throw new Error(`refusing to sign: the typed data is for ${domain.verifyingContract}, not Permit2`);
  }
  const pins = DEPOSIT_PINS[network];
  if (!pins) throw new Error(`refusing to sign: no settlement vault is pinned for ${network}`);
  if (!sameAddress(message?.spender, pins.escrow)) throw new Error(`refusing to sign: the deposit pays ${message?.spender}, not the settlement vault ${pins.escrow}`);
  if (!sameAddress(message.witness?.reserver, pins.reserver)) {
    throw new Error(`refusing to sign: the deposit's reserver is ${message.witness?.reserver}, not ${pins.reserver}`);
  }
  if (!sameAddress(message.witness?.releaser, pins.releaser)) {
    throw new Error(`refusing to sign: the deposit's releaser is ${message.witness?.releaser}, not ${pins.releaser}`);
  }
  if (!sameAddress(message.permitted?.token, token)) throw new Error(`refusing to sign: the deposit moves ${message.permitted?.token}, not ${token}`);
  if (BigInt(message.permitted.amount) > maxAmount) throw new Error(`refusing to sign: the deposit takes ${message.permitted.amount}, more than the payment's max ${maxAmount}`);
}

/** The SDK's prehash in the shape Privy takes: snake-case primary_type, number chainId, explicit domain type. */
function privyTypedData(prehash) {
  return {
    domain: { ...prehash.domain, chainId: Number(prehash.domain.chainId) },
    types: { EIP712Domain: PERMIT2_DOMAIN_TYPE, ...prehash.types },
    primary_type: prehash.primaryType,
    message: prehash.message,
  };
}

/**
 * Refuses typed data that doesn't hash to the deposit digest. Hashed twice, as Privy might: viem
 * honors the explicit domain type, ethers derives its own.
 */
function checkDigest(td, digest) {
  const { EIP712Domain: _, ...types } = td.types;
  const hashes = [
    hashTypedData({ domain: td.domain, types: td.types, primaryType: td.primary_type, message: td.message }),
    TypedDataEncoder.hash(td.domain, types, td.message),
  ];
  for (const hash of hashes) {
    if (hash.toLowerCase() !== String(digest).toLowerCase()) {
      throw new Error(`refusing to sign: the typed data hashes to ${hash}, not the deposit digest ${digest}`);
    }
  }
}

const NOTHING_OUT = 'nothing was signed or submitted';

/** An error the payer's setup (credential, app id, wallet) causes: re-running won't fix it. */
function setupError(message) {
  return Object.assign(new Error(message), { reason: 'setup' });
}

/** The error for a Privy answer that isn't a signature. */
function privyError(status, body) {
  const text = String(body.error);
  const said = `${status}${body.code ? ` ${body.code}` : ''}: ${text.length > 300 ? `${text.slice(0, 300)}...` : text}`;
  if (body.code === 'missing_or_invalid_privy_app_id') return setupError(`Privy did not accept the app id: check PRIVY_APP_ID (${said}); ${NOTHING_OUT}`);
  // Privy answers a past privy-request-expiry with a bare 401 (recorded 2026-11-20).
  if (/privy-request-expiry/.test(text)) return new Error('the quote window ran out before Privy signed; nothing was submitted, re-run and approve sooner');
  if (/invalid wallet id/i.test(text)) return setupError(`Privy does not know the wallet: check PRIVY_WALLET_ID (${said}); ${NOTHING_OUT}`);
  // The demo wallet's policy (privy-policy.mjs) denies what it doesn't allow; Privy's answer for that
  // is undocumented, so any 4xx naming a policy is read as one rather than as a bad credential.
  if (status < 500 && /polic/i.test(`${text} ${body.code ?? ''}`)) return setupError(`Privy's policy refused the deposit (${said}): the wallet admin checks the wallet's Privy policy; ${NOTHING_OUT}`);
  if (status >= 500) return new Error(`Privy is failing (${said}): re-run; ${NOTHING_OUT}`);
  if (status === 401 || status === 403) {
    return setupError(`Privy refused the credential (${said}): fetch a fresh surrogate for the Privy credential into PRIVY_AUTHORIZATION; ${NOTHING_OUT}`);
  }
  return new Error(`Privy refused the request (${said}); ${NOTHING_OUT}`);
}

/**
 * A SenderSigner for the Privy wallet at `payer`, paying `token` from `network`. Bind it per payment
 * with forPayment: `deadlineAt` (ms since epoch) bounds each sign, since a late signature is refused
 * anyway, and `maxAmount` is the most the deposit may take.
 */
export function privySigner(opts) {
  const { payer, apiUrl, appId, walletId, authorization, network, token, deadlineAt, maxAmount, fetch = globalThis.fetch } = opts;
  return {
    network,
    forPayment: (bound) => privySigner({ ...opts, deadlineAt: bound.deadlineAt, maxAmount: bound.maxAmount }),
    async sign(signedMessage) {
      if (!deadlineAt) throw new Error('refusing to sign: no deadline (use forPayment)');
      if (typeof maxAmount !== 'bigint') throw new Error('refusing to sign: no max amount (use forPayment)');
      if (!signedMessage.message_prehash) throw new Error('refusing to sign: the signed message has no message_prehash');
      const prehash = JSON.parse(signedMessage.message_prehash);
      checkDeposit(prehash, { network, token, maxAmount });
      const typedData = privyTypedData(prehash);
      checkDigest(typedData, signedMessage.message);
      let res;
      try {
        res = await fetch(`${apiUrl}/v1/wallets/${walletId}/rpc`, {
          method: 'POST',
          headers: { authorization, 'privy-app-id': appId, 'privy-request-expiry': String(deadlineAt), 'content-type': 'application/json' },
          body: JSON.stringify({ method: 'eth_signTypedData_v4', params: { typed_data: typedData } }),
          redirect: 'error',
          signal: AbortSignal.timeout(Math.max(0, deadlineAt - Date.now())),
        });
      } catch (err) {
        if (err.name === 'TimeoutError') {
          throw new Error('the quote window ran out waiting for Privy (an approval prompt?); nothing was submitted, re-run and approve sooner');
        }
        if (/redirect/i.test(err.cause?.message ?? '')) throw new Error(`Privy answered with a redirect, not followed with the credential; ${NOTHING_OUT}`);
        throw new Error(`could not reach Privy (${err.message}${err.cause ? `: ${err.cause.message}` : ''}): re-run; ${NOTHING_OUT}`);
      }
      const body = await res.json().catch(() => undefined);
      if (!res.ok) {
        // Privy answers errors as { error, code? }; anything else came from the egress proxy in front of it.
        if (typeof body?.error !== 'string' && res.status >= 500) {
          throw new Error(`Privy or the network is failing (${res.status}): re-run; ${NOTHING_OUT}`);
        }
        if (typeof body?.error !== 'string') {
          throw new Error(`the network gate answered instead of Privy (${res.status}): approve the request to api.privy.io and re-run; ${NOTHING_OUT}`);
        }
        throw privyError(res.status, body);
      }
      const signature = body?.data?.signature;
      if (typeof signature !== 'string') throw new Error(`Privy answered without a signature (${res.status}); ${NOTHING_OUT}, re-run`);
      const signer = recoverAddress(signedMessage.message, signature);
      if (signer !== getAddress(payer)) {
        throw setupError(
          `Privy's signature recovers to ${signer}, not PAYER_ADDRESS ${getAddress(payer)}: check that PRIVY_WALLET_ID is the wallet at PAYER_ADDRESS`,
        );
      }
      return { signature };
    },
  };
}

/**
 * The Privy settings from the env: PRIVY_APP_ID, PRIVY_WALLET_ID, PRIVY_AUTHORIZATION, and
 * PRIVY_API_URL, which gets the credential, so only https, or plain http on loopback for a fake.
 */
export function privyEnv(env) {
  for (const name of ['PRIVY_APP_ID', 'PRIVY_WALLET_ID', 'PRIVY_AUTHORIZATION']) {
    if (!env[name]) throw new Error(`${name} is not set`);
  }
  const apiUrl = env.PRIVY_API_URL ?? 'https://api.privy.io';
  if (!/^https:\/\//.test(apiUrl) && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/.test(apiUrl)) {
    throw new Error('PRIVY_API_URL must be https (or http on 127.0.0.1 / localhost)');
  }
  return { apiUrl, appId: env.PRIVY_APP_ID, walletId: env.PRIVY_WALLET_ID, authorization: env.PRIVY_AUTHORIZATION };
}
