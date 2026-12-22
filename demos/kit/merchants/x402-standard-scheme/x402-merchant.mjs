// The merchant adapter for x402 merchants on the standard scheme (exact). The payment itself is the job
// x402-make-payments-standard-scheme, imported from jobs/ (Node runs its TypeScript as is); a demo's bundler
// ships those files beside this one, so keep these imports relative. This file binds the job to one
// merchant chain and token, a cap, and a pinned fulfillment proxy.
//
// The purchase flow (atum/purchase.mjs) calls the merchant through the shape x402Merchant returns. It is
// the only adapter so far, and the flow still knows some x402 details (see its header).
import { entryProblems, selectEntry as selectPayableEntry } from '../../../../jobs/x402-make-payments-standard-scheme/src/entry.ts';
import { MIN_DEADLINE_SECONDS, maxSourceFor, paymentParams as jobPaymentParams, preparedProblems, REQUEST_TRANSFER_AUTHORIZATION } from '../../../../jobs/x402-make-payments-standard-scheme/src/authorization.ts';
import { UsageError } from '../../runs/run-record.mjs';
import { cleanLine, cleanText, units, txLink } from '../../text.mjs';
import { sendAuthorization, evmChain, readCapped } from './x402-send.mjs';

export { REQUEST_TRANSFER_AUTHORIZATION, authorizationProblems, buildPayment, signedTransfer } from '../../../../jobs/x402-make-payments-standard-scheme/src/authorization.ts';

// Above an approval hold, as GATEWAY_TIMEOUT_MS in atum/atum-gateway.mjs says.
const MERCHANT_TIMEOUT_MS = 90_000;
// An x402 payment request is a few KB; a body past this is refused before it is decoded or saved.
const PAYMENT_REQUEST_MAX_BYTES = 64 * 1024;

/**
 * The job bound to `destination` ({ network, token, decimals }) and `maxAmount`, the most a payment
 * may give the merchant in the token's atomic units.
 */
export function x402Binding({ destination, maxAmount }) {
  const entryContext = (token) => ({ network: destination.network, asset: destination.token, token, minTimeoutSeconds: MIN_DEADLINE_SECONDS, maxAmount });
  return {
    /** The most any payment takes from the payer (a wallet policy caps a deposit at it). */
    maxSourceAmount: maxSourceFor(maxAmount),
    /** The accept entry of a merchant's 402 that can be paid, or why there is none. `token` is the token's signing domain. */
    selectEntry(paymentRequired, { token }) {
      return selectPayableEntry(paymentRequired, entryContext(token));
    },
    /**
     * preparePaymentRequest parameters that pay `entry` from `sourceAsset` by requesting a transfer
     * authorization, naming `proxy`. Throws for an entry selectEntry would refuse.
     */
    paymentParams(entry, { payer, requestId, token, proxy, sourceAsset }) {
      // Never fall back to the gateway's default proxy: a payment naming one that can't authorize takes the
      // deposit with no automatic refund.
      if (!proxy) throw new Error('FULFILLMENT_PROXY is not set: name the fulfillment proxy that can authorize');
      if (!sourceAsset) throw new Error('no source asset: name the asset the payer deposits');
      const rejected = entryProblems(entry, entryContext(token));
      if (rejected.length) throw new Error(`entry rejected: ${rejected.join('; ')}`);
      return jobPaymentParams(entry, { depositor: payer, requestId, sourceAsset, fulfillmentProxy: proxy });
    },
    /**
     * Why the prepared request for `entry` should not be signed, or an empty list. With a proxy that
     * can't authorize, the deposit lands on a path with no automatic refund, so it must name `proxy`.
     */
    preSignCheck(prepared, entry, { proxy }) {
      return preparedProblems(prepared, entry, { fulfillmentProxy: proxy });
    },
  };
}

const decodeHeader = (value) => JSON.parse(Buffer.from(value, 'base64').toString('utf8'));

/** The PaymentRequired of a merchant's 402: the PAYMENT-REQUIRED header, else the JSON body. */
export function decode402({ headers, body }) {
  return headers['payment-required'] ? decodeHeader(headers['payment-required']) : JSON.parse(body);
}

/** The merchant's 402 for `url`, as saved and as decoded. Anything but a 402 isn't asking for an x402 payment. */
export async function fetch402(url) {
  const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(MERCHANT_TIMEOUT_MS) });
  if (res.status !== 402) {
    await res.body?.cancel().catch(() => {});
    throw new UsageError(`${url} answered ${res.status}, not 402: it isn't asking for an x402 payment`, 'merchant');
  }
  const { text, over } = await readCapped(res, PAYMENT_REQUEST_MAX_BYTES);
  if (over) throw new UsageError(`${url} answered 402 with more than ${PAYMENT_REQUEST_MAX_BYTES / 1024} KiB, more than an x402 payment request holds`, 'merchant');
  const raw = { status: res.status, headers: Object.fromEntries(res.headers), body: text };
  try {
    return { raw, request: decode402(raw) };
  } catch {
    // The parser's message would echo merchant text; re-running won't change the merchant's answer.
    throw new UsageError(`${url} answered 402, but its payment request can't be read as x402`, 'merchant');
  }
}

const RESPONSE_EXCERPT_CHARS = 2048;
const REASON_CHARS = 200;

/**
 * The closing lines of a run. Once a deposit is out, nothing here ever suggests paying again: a
 * held authorization comes back as a refund, and an unclear one is checked with resume, which
 * reads the chain before it sends anything. Every line of the merchant's response is prefixed, so
 * none of it can pass for one of the tool's own lines, which always come last.
 */
export function formatReceipt({ result, answer, runDir, sentBefore = false, resumeCommand, destination, atum }) {
  const reason = result.reason ? cleanLine(result.reason, REASON_CHARS) : '';
  const quoted = result.quoted ? cleanLine(String(result.quoted), REASON_CHARS) : '';
  if (result.kind === 'paid' || result.authorizationUsed === true) {
    // The settle hash comes from the merchant: link only a well-formed one, keep anything else on this line.
    const tx = result.transaction;
    const link = !tx ? '' : /^0x[0-9a-fA-F]{64}$/.test(tx) && txLink(destination.network, tx) ? `  ${txLink(destination.network, tx)}` : ` (settle tx ${cleanLine(tx, 80)})`;
    const body = typeof answer?.body === 'string' ? cleanText(answer.body, RESPONSE_EXCERPT_CHARS) : '';
    return [
      `paid: the merchant settled on ${destination.chainName}${link}`,
      ...(body
        ? ['merchant response (untrusted):', ...body.split(/[\n\u2028\u2029]/).map((line) => `| ${line}`)]
        : ["the merchant's response wasn't captured; fetching it again pays again"]),
      `the settlement operator is reimbursed from your deposit once ${destination.chainName} makes the payout final; nothing left to do`,
    ];
  }
  if (result.kind === 'held' && !sentBefore) {
    return [
      `not paid: ${reason}`,
      'the authorization was never sent, so your deposit is refunded after the deadline',
      "don't pay again for this purchase",
    ];
  }
  if (result.authorizationUsed === false && result.settle) {
    // What each party returned, verbatim, then what it means. Only the first lines quote anyone.
    const { errorReason, details } = result.settle;
    const outOfGas = /out of gas|gas required exceeds|insufficient funds/i.test(details ?? '');
    return [
      `merchant's facilitator answered (untrusted, relayed by the merchant): success false, errorReason ${cleanLine(String(errorReason), 80)}${details ? `, details "${cleanLine(details, REASON_CHARS)}"` : ''}`,
      ...(atum?.status ? [`Atum gateway: payment ${atum.paymentId} status ${cleanLine(String(atum.status), 40)} (no error)`] : []),
      `${destination?.chainName ?? 'merchant chain'}: the transfer authorization is unused`,
      `not paid yet: the merchant's facilitator didn't submit the transfer${outOfGas ? ', because its own wallet is out of gas' : ''}. The merchant can retry until the authorization expires; if it doesn't, your deposit is refunded after the fulfillment deadline`,
      "don't pay again for this purchase",
      `check it with: ${resumeCommand} ${runDir}`,
    ];
  }
  return [
    `outcome unclear${reason ? `: ${reason}` : ''}`,
    ...(quoted ? [`the merchant said (untrusted): ${quoted}`] : []),
    "the merchant may still use the authorization until it expires; don't pay again",
    `check it with: ${resumeCommand} ${runDir}`,
  ];
}

/**
 * The merchant adapter: x402 merchants on `destination` ({ network, token, label, chainName, decimals })
 * that take its token through `exact`, paid at most `maxAmount`. `rpcs` read that chain; `chain` and
 * `fetchImpl` are the test seams.
 *
 * A selection (what select returns) is opaque to the purchase flow: it only reads `refused` and
 * `asks`, and hands the selection back to params, preSignCheck and pay.
 */
export function x402Merchant({ destination, maxAmount, rpcs, chain = evmChain({ network: destination.network, chainName: destination.chainName, token: destination.token, rpcs }), fetchImpl = (...args) => fetch(...args) }) {
  const binding = x402Binding({ destination, maxAmount });
  return {
    protocol: 'x402',
    title: 'x402 payer · standard scheme',
    destination,
    executor: REQUEST_TRANSFER_AUTHORIZATION,
    maxSourceAmount: binding.maxSourceAmount,
    /** The merchant's payment request for `url`: { raw } to save, { request } to select from. */
    read: fetch402,
    /** A saved request, read again (resume). */
    decode: decode402,
    async select(request) {
      const token = await chain.tokenDomain();
      const { entry, refused } = binding.selectEntry(request, { token });
      if (refused) return { refused };
      return { entry, token, request, asks: `The merchant requests ${units(entry.amount, destination.decimals)} ${destination.label}` };
    },
    params: (selection, opts) => binding.paymentParams(selection.entry, { ...opts, token: selection.token }),
    preSignCheck: (prepared, selection, opts) => binding.preSignCheck(prepared, selection.entry, opts),
    /** Where the authorization shows on chain, for the progress line. */
    authorizedAt: (fa) => ({ chain: destination.network, tx: fa.evidence?.transaction_id }),
    pay: ({ fa, selection, url, hold, marginSeconds, deadlineSeconds, run }) =>
      sendAuthorization({ fa, paymentRequired: selection.request, entry: selection.entry, url, hold, marginSeconds, deadlineSeconds, chain, fetchImpl, run }),
    receipt: (opts) => formatReceipt({ ...opts, destination }),
  };
}
