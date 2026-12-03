// A SenderSigner backed by a Coinbase CDP server account: the SDK hands it the Permit2 deposit message,
// and CDP's sign/typed-data endpoint signs it. The account is a plain account whose key CDP holds, so
// its signature is an ordinary one that Permit2 recovers.
import { randomUUID } from 'node:crypto';
import { hashTypedData } from 'viem';
import { TypedDataEncoder, recoverAddress, getAddress } from 'ethers';
import { PERMIT2_DOMAIN_TYPE, checkDeposit } from '../../atum/deposit-check.mjs';
import { cdpHeaders, cdpSaid, sortKeys } from './cdp-auth.mjs';

/** The SDK's prehash as CDP takes it: number chainId and the explicit domain type. */
function cdpTypedData(prehash) {
  return {
    domain: { ...prehash.domain, chainId: Number(prehash.domain.chainId) },
    types: { EIP712Domain: PERMIT2_DOMAIN_TYPE, ...prehash.types },
    primaryType: prehash.primaryType,
    message: prehash.message,
  };
}

/** Refuses typed data that doesn't hash to the deposit digest, hashed with viem and with ethers. */
function checkDigest(td, digest) {
  const { EIP712Domain: _, ...types } = td.types;
  for (const hash of [hashTypedData(td), TypedDataEncoder.hash(td.domain, types, td.message)]) {
    if (hash.toLowerCase() !== String(digest).toLowerCase()) {
      throw new Error(`refusing to sign: the typed data hashes to ${hash}, not the deposit digest ${digest}`);
    }
  }
}

const NOTHING_OUT = 'nothing was signed or submitted';

/** An error the payer's setup (keys, account, policy) causes: re-running won't fix it. */
function setupError(message) {
  return Object.assign(new Error(message), { reason: 'setup' });
}

/** The error for a CDP answer that isn't a signature. */
function cdpError(status, body) {
  const said = cdpSaid(status, body);
  if (status >= 500) return new Error(`Coinbase is failing (${said}): re-run; ${NOTHING_OUT}`);
  if (/polic/i.test(`${body.errorType} ${body.errorMessage}`)) {
    return setupError(`Coinbase's policy refused the deposit (${said}): the wallet admin checks the account's policy; ${NOTHING_OUT}`);
  }
  if (status === 401) return setupError(`Coinbase refused the API key or the wallet secret (${said}): check CDP_API_KEY_ID, CDP_API_KEY_SECRET and CDP_WALLET_SECRET; ${NOTHING_OUT}`);
  if (status === 403) return setupError(`Coinbase refused the request (${said}): check the API key's permissions for server wallets; ${NOTHING_OUT}`);
  if (status === 404) return setupError(`Coinbase has no server account at PAYER_ADDRESS in this API key's project (${said}); ${NOTHING_OUT}`);
  if (status === 429) return new Error(`Coinbase is rate limiting (${said}): wait a minute and re-run; ${NOTHING_OUT}`);
  return new Error(`Coinbase refused the request (${said}); ${NOTHING_OUT}`);
}

/**
 * A SenderSigner for the CDP account at `payer`, paying `token` from `network`. `cdp` is cdpEnv's
 * { apiUrl, apiKeyId, apiKey, walletKey }. Bind it per payment with forPayment: `deadlineAt` (ms since
 * epoch) bounds each sign, since a late signature is refused anyway, and `maxAmount` is the most the
 * deposit may take.
 */
export function coinbaseSigner(opts) {
  const { payer, cdp, network, token, deadlineAt, maxAmount, fetch = globalThis.fetch } = opts;
  return {
    network,
    forPayment: (bound) => coinbaseSigner({ ...opts, deadlineAt: bound.deadlineAt, maxAmount: bound.maxAmount }),
    async sign(signedMessage) {
      if (!deadlineAt) throw new Error('refusing to sign: no deadline (use forPayment)');
      if (typeof maxAmount !== 'bigint') throw new Error('refusing to sign: no max amount (use forPayment)');
      if (!signedMessage.message_prehash) throw new Error('refusing to sign: the signed message has no message_prehash');
      const prehash = JSON.parse(signedMessage.message_prehash);
      checkDeposit(prehash, { network, token, maxAmount });
      const typedData = cdpTypedData(prehash);
      checkDigest(typedData, signedMessage.message);
      const url = `${cdp.apiUrl}/v2/evm/accounts/${getAddress(payer)}/sign/typed-data`;
      const body = sortKeys(typedData);
      let res;
      try {
        res = await fetch(url, {
          method: 'POST',
          headers: { ...cdpHeaders(cdp, 'POST', url, body), 'x-idempotency-key': randomUUID() },
          body: JSON.stringify(body),
          redirect: 'error',
          signal: AbortSignal.timeout(Math.max(0, deadlineAt - Date.now())),
        });
      } catch (err) {
        if (err.name === 'TimeoutError') throw new Error(`the quote window ran out waiting for Coinbase; ${NOTHING_OUT}, re-run`);
        if (/redirect/i.test(err.cause?.message ?? '')) throw new Error(`Coinbase answered with a redirect, not followed with the signed request; ${NOTHING_OUT}`);
        throw new Error(`could not reach Coinbase (${err.message}${err.cause ? `: ${err.cause.message}` : ''}): re-run; ${NOTHING_OUT}`);
      }
      const answer = await res.json().catch(() => undefined);
      if (!res.ok) {
        if (typeof answer?.errorType !== 'string') throw new Error(`Coinbase or the network is failing (${res.status}): re-run; ${NOTHING_OUT}`);
        throw cdpError(res.status, answer);
      }
      const signature = answer?.signature;
      if (typeof signature !== 'string') throw new Error(`Coinbase answered without a signature (${res.status}); ${NOTHING_OUT}, re-run`);
      const signer = recoverAddress(signedMessage.message, signature);
      if (signer !== getAddress(payer)) {
        throw setupError(`Coinbase's signature recovers to ${signer}, not PAYER_ADDRESS ${getAddress(payer)}: check that PAYER_ADDRESS is the server account's address`);
      }
      return { signature };
    },
  };
}
