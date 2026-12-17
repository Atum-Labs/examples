// The Atum side of a purchase, the same whatever the merchant's protocol: sign the prepared request,
// submit it without ever paying twice, wait for the settlement operator's transfer authorization, and
// read what a payment status means.
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { PaymentGatewayClient, ApiError, signPaymentRequest } from '@atumlabs/payment-gateway-client';
import { verifyPaymentRequestJSON } from '@atumlabs/payment-gateway-client/signing';
import { units, cleanLine } from '../text.mjs';

// An agent runtime may hold each outbound request until a person approves it, and one such hold took
// 59 s. The kit's network timeouts are 90 s to stay above that; the SDK's default is 30 s.
const GATEWAY_TIMEOUT_MS = 90_000;
// Statuses after which no authorization will come, as the job's waitForAuthorization stops on.
// refunding can still end refund_available; a later resume or status check reads that.
const TERMINAL = ['failed', 'refunding', 'refunded', 'completed', 'refund_available'];
// The fulfillment deadline is at most 600 s; the wait covers it plus the deposit.
const AUTHORIZATION_WAIT_MS = 15 * 60_000;

export const gatewayClient = (cfg) => new PaymentGatewayClient({ BASE: cfg.gateway, timeoutMs: GATEWAY_TIMEOUT_MS });

/** A gateway answer as the run saves it: the HTTP answer of an ApiError, or the error itself. */
export const apiAnswer = (err) => (err instanceof ApiError ? { status: err.status, body: err.body } : { error: err });

/**
 * The gateway request id of a new payment. The gateway deduplicates on (payer, request id) and
 * resolves a request id to the first payment it finds, so two purchases started in the same
 * millisecond must not share one: the random part keeps them apart.
 */
export function newRequestId() {
  return `pay-x402-${Date.now()}-${randomUUID()}`;
}

/** Time the submit needs after the sign, before the quote deadline. */
export const SUBMIT_MARGIN_MS = 5000;

/**
 * The signer for this payment, bound with its forPayment to the quote deadline less the submit
 * margin: the gateway refuses a payment submitted after its quote deadline, so a signature that
 * arrives later, say after an approval prompt in the agent, is no use. It is also bound to the
 * payment's max source amount, which the merchant adapter computes locally, so a deposit taking more
 * is refused before it is signed. A signer without forPayment is refused: it would sign unchecked.
 */
export function signerFor(signer, prepared) {
  if (typeof signer.forPayment !== 'function') throw new Error('refusing to sign: the wallet signer has no forPayment, so nothing checks the deposit');
  return signer.forPayment({ deadlineAt: Date.parse(prepared.quote_deadline) - SUBMIT_MARGIN_MS, maxAmount: BigInt(prepared.max_source_amount) });
}

/**
 * Signs the prepared request with whatever SenderSigner the caller passes (a raw key, a hosted
 * wallet's adapter), then checks the signature recovers to the request's depositor before anything is
 * sent: a signer for another wallet would otherwise be refused by the gateway after a round trip, or
 * fund nothing. Recovery fits EOA wallets; a contract-account depositor would need
 * verifyRequestCommitment instead.
 */
export async function signRequest(prepared, signer) {
  const signed = await signPaymentRequest(prepared, signer);
  try {
    verifyPaymentRequestJSON(JSON.stringify(signed));
  } catch (err) {
    throw new Error(`the signer does not sign for the depositor ${prepared.source?.account}: ${err.message}`);
  }
  return signed;
}

/**
 * What a POST /v1/payments answer means. Any answer naming a payment id is that payment, whatever
 * its status (a settlement operator failure inside the sync hold answers 4xx/5xx for a payment that
 * exists). A 400/401/403/422 without one is a refusal before anything was written only when the
 * gateway says the request id is unused (`request_id_reusable: true`; absent means undetermined).
 * Without that it is refused-unconfirmed, and everything else is unknown: resolve by request id,
 * never a new request id.
 */
export function classifySubmit({ status, body, error }) {
  if (body?.payment_id) return { kind: 'submitted', paymentId: body.payment_id };
  if (!error && [400, 401, 403, 422].includes(status)) return { kind: body?.request_id_reusable === true ? 'refused' : 'refused-unconfirmed' };
  return { kind: 'unknown' };
}

/** The preview lines for a quote request answer: what the payer pays, what the merchant gets, the fee. */
export function formatQuote(answer, { source, destination, decimals }) {
  const quote = answer.quotes?.[0]?.fulfillment_quote;
  if (!quote) {
    const reasons = (answer.decline_summary ?? []).map((d) => `${d.reason} x${d.count}`).join(', ') || 'no reason given';
    return [`no settler quoted this payment (${reasons}); nothing was signed or paid`];
  }
  const sourceAmount = quote.source_amount;
  const fee = BigInt(sourceAmount) - BigInt(answer.fulfillment_amount);
  return [
    `you pay        ${units(sourceAmount, decimals)} ${source}`,
    `merchant gets  ${units(answer.fulfillment_amount, decimals)} ${destination}`,
    `fee            ${units(fee, decimals)}`,
  ];
}

/** The deposit transaction a payment status reports, if any. */
export function depositOf(status) {
  const deposit = status?.transactions?.deposit;
  return deposit?.transaction_hash ? { tx: deposit.transaction_hash, chain: deposit.chain_id } : undefined;
}

// Retry classifications the gateway gives only to failures that end before any deposit (the error
// catalog's INSUFFICIENT_FUNDS, MISSING_TOKEN_APPROVAL, NO_QUOTES_RECEIVED, ...); a failure that
// may follow a deposit is RECONCILE_THEN_DECIDE.
const BEFORE_DEPOSIT = new Set(['RETRY_WITH_NEW_IDENTIFIER', 'NOT_RETRYABLE_FIX_REQUEST']);

/**
 * What the payment status means once the wait for the settlement operator's authorization ends. Only
 * a failure the gateway itself classifies as before any deposit says nothing was taken.
 */
export function statusOutcome(status, { runDir, resumeCommand }) {
  // The gateway keeps an issued authorization on every later status. The settlement operator signs a
  // refund only once that authorization expired unused, so these two final states come first: there
  // is nothing left to send, and the payer may have to submit the refund.
  switch (status?.status) {
    case 'refund_available':
      return { kind: 'refund-available', lines: [
        'the settlement operator signed a refund: the deposit stays in the settlement vault until the refund signature is submitted to it',
        `don't pay again; the refund signature is in ${runDir}/status-at-authorization.json`,
      ] };
    case 'refunded':
      return { kind: 'refunded', lines: ['the deposit was refunded', 'a new purchase is fine'] };
  }
  const error = status?.error;
  const code = error?.code ? ` (${error.code})` : '';
  // A failed payment's authorization is never sent, as statusStep says: the wallet admin checks it.
  if (status?.status === 'failed' && status.fulfillment_authorization) {
    return { kind: 'failed', lines: [`the payment failed${code}, but an authorization was issued that the merchant may still use; it was not sent`, `don't pay again: the wallet admin checks it; check it with: ${resumeCommand} ${runDir}`] };
  }
  if (status?.fulfillment_authorization) return { kind: 'authorized' };
  switch (status?.status) {
    case 'refunding':
      // Not final: it can still end refund_available, which needs the payer to submit the refund.
      return { kind: 'refunding', lines: ["no authorization was issued; a refund is in progress; don't pay again", `check it with: ${resumeCommand} ${runDir}`] };
    case 'failed':
      if (BEFORE_DEPOSIT.has(error?.retry_classification)) {
        return { kind: 'not-taken', lines: [`the payment failed before any deposit${code}; nothing was taken`] };
      }
      return { kind: 'failed', lines: [`the payment failed${code}`, `don't pay again: a deposit, if taken, is refunded; check it with: ${resumeCommand} ${runDir}`] };
    default:
      return { kind: 'pending', lines: [`no authorization yet (status ${status?.status ?? 'unknown'}); don't pay again`, `continue with: ${resumeCommand} ${runDir}`] };
  }
}

/**
 * Where a payment stands once its run has ended, from the gateway's status: the lines to show and
 * the one step that follows. Read on its own, without the run that made it, so no line names a
 * command or a path. `merchantChain` names the chain the merchant is paid on.
 */
export function statusStep(status, { merchantChain }) {
  const code = status.error?.code ? ` (${status.error.code})` : '';
  switch (status.status) {
    case 'completed':
      return { step: 'done', lines: ['the payment is complete: the merchant was paid and the deposit released'] };
    case 'finalizing':
      return { step: 'done', lines: [`the merchant was paid; the payment completes once ${merchantChain} finalizes, usually within tens of minutes`] };
    case 'refunding':
      return { step: 'wait', lines: ['no authorization was used; the deposit is being refunded'] };
    case 'refund_available':
      return { step: 'tell-wallet-admin', lines: ['the deposit waits in the settlement vault for its refund to be submitted, which the wallet admin does'] };
    case 'refunded':
      return { step: 'buy-again-ok', lines: ['the deposit was refunded'] };
    case 'failed':
      if (BEFORE_DEPOSIT.has(status.error?.retry_classification)) {
        // An authorization the merchant may still use is never "nothing was taken".
        if (status.fulfillment_authorization) {
          return { step: 'tell-wallet-admin', lines: [`the payment failed${code}, but an authorization was issued that the merchant may still use; the wallet admin checks it`] };
        }
        return { step: 'buy-again-ok', lines: [`the payment failed before any deposit${code}; nothing was taken`] };
      }
      return { step: 'tell-wallet-admin', lines: [`the payment failed${code} after its deposit; the wallet admin checks where the deposit went`] };
    default:
      return { step: 'resume', lines: [`the payment is still ${status.status ?? 'unknown'}; it isn't finished`] };
  }
}

/** A gateway answer for one line of output: its status and a capped body, or the error's message. */
const describeAnswer = (answer) => cleanLine(answer.status ? `${answer.status} ${JSON.stringify(answer.body)}` : answer.error?.message, 300);

/**
 * Submits the signed request and returns the payment id, resolved by request id while the submit holds.
 * A refusal that doesn't say the request id is unused leaves the run open for a resume. With
 * `resubmit` (a resume sending the saved request again) a refusal says nothing about the first send,
 * which may have created the payment, so the lookup by request id must also answer 404.
 */
export async function submit(client, signed, requestId, run, resumeCommand, { resubmit = false } = {}) {
  let verdict;
  let lookupFailure;
  const lookup = async () => {
    try {
      const { payment_id: paymentId } = await client.payments.resolvePayment({ requestId });
      if (paymentId) return paymentId;
    } catch (err) {
      lookupFailure = apiAnswer(err);
    }
    return undefined;
  };
  const submitted = client.payments.submitPayment({ requestBody: signed }).then(
    (body) => ({ status: 200, body }),
    (err) => apiAnswer(err),
  ).then((answer) => {
    // Nothing awaits this promise on every exit, so a failed save must not reject it; the file is only kept for diagnosis.
    try {
      run.save('submit-answer.json', { status: answer.status, body: answer.body, error: answer.error?.message });
    } catch {}
    verdict = { ...classifySubmit(answer), answer };
    return verdict;
  });
  for (let i = 0; i < 120; i++) {
    if (verdict?.paymentId) return recordPayment(run, verdict.paymentId);
    if (verdict?.kind === 'refused' || verdict?.kind === 'refused-unconfirmed') {
      // A 401/403 is about this setup's access, and buying again would only meet it again.
      const setup = [401, 403].includes(verdict.answer.status);
      const unconfirmed = verdict.kind === 'refused-unconfirmed';
      if (resubmit || unconfirmed) {
        lookupFailure = undefined;
        const paymentId = await lookup();
        if (paymentId) return recordPayment(run, paymentId);
        if (unconfirmed || lookupFailure?.status !== 404) {
          const why = unconfirmed ? "without saying its request id is unused" : `and it could not be looked up (${lookupFailure ? describeAnswer(lookupFailure) : 'no payment id'})`;
          console.log(`the gateway refused the ${resubmit ? 're-sent ' : ''}payment (${describeAnswer(verdict.answer)}) ${why}; a deposit may exist: don't pay again, ${setup ? 'fix the gateway access, then ' : ''}continue with: ${resumeCommand} ${run.dir}`);
          run.event('outcome', { kind: 'error', ...(setup ? { reason: 'setup' } : {}), error: describeAnswer(verdict.answer) });
          return undefined;
        }
      }
      if (setup) {
        console.log(`the gateway refused the payment (${describeAnswer(verdict.answer)}); nothing was deposited; fix the gateway access, then buy again`);
        run.event('outcome', { kind: 'not-submitted', reason: 'setup' });
        return undefined;
      }
      console.log(`the gateway refused the payment (${describeAnswer(verdict.answer)}); nothing was deposited`);
      run.event('outcome', { kind: 'refused' });
      return undefined;
    }
    const paymentId = await lookup();
    if (paymentId) return recordPayment(run, paymentId);
    await sleep(1000);
  }
  await submitted;
  const lookedUp = lookupFailure ? ` (the lookup by request id answered ${describeAnswer(lookupFailure)})` : '';
  console.log(`no payment id yet${lookedUp}; don't pay again, continue with: ${resumeCommand} ${run.dir}`);
  return undefined;
}

function recordPayment(run, paymentId) {
  run.event('payment', { paymentId });
  run.step(`Payment ${paymentId} submitted; settlement operators offer quotes`, undefined, undefined, '📤');
  return paymentId;
}

/** Polls the payment's status until the authorization arrives or no authorization will come. */
export async function waitForAuthorization(client, paymentId, run, onStatus) {
  const end = Date.now() + AUTHORIZATION_WAIT_MS;
  let last;
  while (Date.now() < end) {
    try {
      last = await client.payments.getPaymentStatus({ paymentId });
      onStatus(last);
      if (last.fulfillment_authorization || TERMINAL.includes(last.status)) return last;
    } catch (err) {
      run.event('status-unreadable', { error: err instanceof ApiError ? `HTTP ${err.status}` : err.message });
    }
    await sleep(2000);
  }
  return last;
}
