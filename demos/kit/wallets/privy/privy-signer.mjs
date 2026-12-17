// A SenderSigner backed by a Privy server wallet: the SDK hands it the Permit2
// deposit message, and Privy's eth_signTypedData_v4 signs it. In a sandboxed agent runtime the credential can be a
// surrogate that the egress proxy swaps for the real value, so it is sent exactly as given.

import { hashTypedData } from 'viem';
import { TypedDataEncoder, recoverAddress, getAddress } from 'ethers';
import { PERMIT2_DOMAIN_TYPE, checkDeposit } from '../../atum/deposit-check.mjs';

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
  // The real Privy API answers a past privy-request-expiry with a bare 401 that names it.
  if (/privy-request-expiry/.test(text)) return new Error('the quote window ran out before Privy signed; nothing was submitted, re-run and approve sooner');
  if (/invalid wallet id/i.test(text)) return setupError(`Privy does not know the wallet: check PRIVY_WALLET_ID (${said}); ${NOTHING_OUT}`);
  // A Privy wallet policy denies what it doesn't allow; Privy's answer for that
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
  const { payer, apiUrl, appId, walletId, authorization, network, token, pins, deadlineAt, maxAmount, fetch = globalThis.fetch } = opts;
  return {
    network,
    forPayment: (bound) => privySigner({ ...opts, deadlineAt: bound.deadlineAt, maxAmount: bound.maxAmount }),
    async sign(signedMessage) {
      if (!deadlineAt) throw new Error('refusing to sign: no deadline (use forPayment)');
      if (typeof maxAmount !== 'bigint') throw new Error('refusing to sign: no max amount (use forPayment)');
      if (!signedMessage.message_prehash) throw new Error('refusing to sign: the signed message has no message_prehash');
      const prehash = JSON.parse(signedMessage.message_prehash);
      checkDeposit(prehash, { network, token, maxAmount, pins });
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
 * The Privy settings from the env: PRIVY_APP_ID, PRIVY_WALLET_ID, the credential, and PRIVY_API_URL,
 * which gets the credential, so only https, or plain http on loopback for a fake. The credential is
 * PRIVY_AUTHORIZATION as sent (in a sandboxed agent runtime, possibly a surrogate), or else built from PRIVY_APP_SECRET.
 */
export function privyEnv(env) {
  for (const name of ['PRIVY_APP_ID', 'PRIVY_WALLET_ID']) {
    if (!env[name]) throw new Error(`${name} is not set`);
  }
  if (!env.PRIVY_AUTHORIZATION && !env.PRIVY_APP_SECRET) throw new Error('PRIVY_APP_SECRET is not set');
  // PRIVY_AUTHORIZATION wins when both are set, so a stale one left in a shell would silently replace the secret.
  if (env.PRIVY_AUTHORIZATION && env.PRIVY_APP_SECRET) throw new Error('PRIVY_AUTHORIZATION and PRIVY_APP_SECRET are both set: unset PRIVY_AUTHORIZATION to use the app secret');
  const apiUrl = env.PRIVY_API_URL ?? 'https://api.privy.io';
  if (!/^https:\/\//.test(apiUrl) && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/.test(apiUrl)) {
    throw new Error('PRIVY_API_URL must be https (or http on 127.0.0.1 / localhost)');
  }
  const authorization = env.PRIVY_AUTHORIZATION || `Basic ${Buffer.from(`${env.PRIVY_APP_ID}:${env.PRIVY_APP_SECRET}`).toString('base64')}`;
  return { apiUrl, appId: env.PRIVY_APP_ID, walletId: env.PRIVY_WALLET_ID, authorization };
}
