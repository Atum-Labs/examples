// pay-x402: the pure core. Everything here is unit tested; the I/O shell is pay-x402.mjs.
//
// The payment itself is the job x402-pay-non-atum-merchants, imported from jobs/ (Node runs its
// TypeScript as is). bundle.mjs ships those files beside this one, so keep these imports relative.
// This file binds the job to the demo: USDC on Base mainnet, the demo's cap, and a pinned proxy.
import path from 'node:path';
import { signPaymentRequest } from '@atumlabs/payment-gateway-client';
import { verifyPaymentRequestJSON } from '@atumlabs/payment-gateway-client/signing';
import { entryProblems, selectEntry as selectPayableEntry } from '../../jobs/x402-pay-non-atum-merchants/src/entry.ts';
import { MIN_DEADLINE_SECONDS, maxSourceFor, paymentParams as jobPaymentParams, preparedProblems } from '../../jobs/x402-pay-non-atum-merchants/src/authorization.ts';

export { REQUEST_TRANSFER_AUTHORIZATION, authorizationProblems, buildPayment, signedTransfer } from '../../jobs/x402-pay-non-atum-merchants/src/authorization.ts';

export const BASE_USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const ARBITRUM_USDC = 'eip155:42161/erc20:0xaf88d065e77c8cC2239327C5EDb3A432268e5831';
// Demo cap: 0.10 USDC per payment.
const MAX_AMOUNT = 100000n;
/** The most any demo payment takes from the payer (the demo wallet's Privy policy caps a deposit at it). */
export const MAX_SOURCE_AMOUNT = maxSourceFor(MAX_AMOUNT);

const entryContext = (token) => ({ network: 'eip155:8453', asset: BASE_USDC, token, minTimeoutSeconds: MIN_DEADLINE_SECONDS, maxAmount: MAX_AMOUNT });

/** The accept entry of a merchant's 402 that pay-x402 can pay, or why there is none. `token` is Base USDC's signing domain. */
export function selectEntry(paymentRequired, { token }) {
  return selectPayableEntry(paymentRequired, entryContext(token));
}

/**
 * preparePaymentRequest parameters that pay `entry` from `sourceAsset` by requesting a transfer authorization,
 * naming `proxy`. Throws for an entry selectEntry would refuse.
 */
export function paymentParams(entry, { payer, requestId, token, proxy, sourceAsset = ARBITRUM_USDC }) {
  // Never fall back to the gateway's default proxy: a payment naming one that can't authorize takes the
  // deposit with no automatic refund.
  if (!proxy) throw new Error('FULFILLMENT_PROXY is not set: name the fulfillment proxy that can authorize');
  const rejected = entryProblems(entry, entryContext(token));
  if (rejected.length) throw new Error(`entry rejected: ${rejected.join('; ')}`);
  return jobPaymentParams(entry, { depositor: payer, requestId, sourceAsset, fulfillmentProxy: proxy });
}

/** Time the submit needs after the sign, before the quote deadline. */
export const SUBMIT_MARGIN_MS = 5000;

/**
 * The signer for this payment. A hosted-wallet signer (one with forPayment) is bound to the quote
 * deadline less the submit margin: the gateway refuses a payment submitted after its quote deadline,
 * so a signature that arrives later, say after an approval prompt in the agent, is no use. It is also
 * bound to the payment's max source amount, which paymentParams computes locally, so a deposit
 * taking more is refused before it is signed.
 */
export function signerFor(signer, prepared) {
  if (typeof signer.forPayment !== 'function') return signer;
  return signer.forPayment({ deadlineAt: Date.parse(prepared.quote_deadline) - SUBMIT_MARGIN_MS, maxAmount: BigInt(prepared.max_source_amount) });
}

/**
 * Signs the prepared request with whatever SenderSigner the caller passes (a raw key, the Privy
 * adapter), then checks the signature recovers to the request's depositor before anything is sent:
 * a signer for another wallet would otherwise be refused by the gateway after a round trip, or fund
 * nothing. Recovery fits the demo's EOA wallets; a contract-account depositor would need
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
 * Why the prepared request for `entry` should not be signed, or an empty list. With a proxy that
 * can't authorize, the deposit lands on a path with no automatic refund, so it must name `proxy`.
 * The one-purchase guard and the authorization check both bound the run by its fulfillment deadline.
 */
export function preSignCheck(prepared, entry, { proxy }) {
  return preparedProblems(prepared, entry, { fulfillmentProxy: proxy });
}

/**
 * What a POST /v1/payments answer means. Any answer naming a payment id is that payment, whatever
 * its status (a settler failure inside the sync hold answers 4xx/5xx for a payment that exists).
 * Only 400/401/403/422 without one is a refusal before anything was written. Everything else is
 * unknown: resolve by request id, never a new request id.
 */
export function classifySubmit({ status, body, error }) {
  if (body?.payment_id) return { kind: 'submitted', paymentId: body.payment_id };
  if (!error && [400, 401, 403, 422].includes(status)) return { kind: 'refused' };
  return { kind: 'unknown' };
}

const decodeHeader = (value) => JSON.parse(Buffer.from(value, 'base64').toString('utf8'));

/** The PaymentRequired of a merchant's 402: the PAYMENT-REQUIRED header, else the JSON body. */
export function decode402({ headers, body }) {
  return headers['payment-required'] ? decodeHeader(headers['payment-required']) : JSON.parse(body);
}

/**
 * The merchant's answer to the paid retry: paid when its PAYMENT-RESPONSE says the settle
 * succeeded, otherwise unclear with the merchant's own reason. Whether the authorization was used
 * is then read from the chain, which decides what the receipt says.
 */
export function classifyRetry({ status, headers }) {
  const paymentResponse = headers['payment-response'] ?? headers['x-payment-response'];
  if (paymentResponse) {
    const settle = decodeHeader(paymentResponse);
    if (settle.success) return { kind: 'paid', transaction: settle.transaction };
    return { kind: 'unclear', reason: `settle failed: ${settle.errorReason}` };
  }
  const required = headers['payment-required'];
  const error = required ? decodeHeader(required).error : undefined;
  return { kind: 'unclear', reason: `HTTP ${status}${error ? `: ${error}` : ''}` };
}

/**
 * Runs the real facilitator verify (one function per RPC) on the payment about to be sent. A read
 * failure moves to the next RPC; a refusal is about the payment itself and is final. Every RPC
 * failing leaves the payment unverified, which the caller holds rather than sends.
 */
export async function preSendVerify(verifiers) {
  const attempts = [];
  for (const verify of verifiers) {
    let result;
    try {
      result = await verify();
    } catch (err) {
      attempts.push(err instanceof Error ? err.message : String(err));
      continue;
    }
    return result.isValid ? { ok: true, attempts } : { ok: false, reason: result.invalidReason, attempts };
  }
  return { ok: false, unverified: true, attempts };
}

/**
 * The payer's private key from the contents of PAYER_KEY_FILE, as 0x-prefixed hex. A malformed file
 * gets a fixed message: a parser's own error (ethers' "invalid BytesLike value ...") echoes its
 * input, and this output lands in an agent's transcript.
 */
export function parsePayerKey(content) {
  const key = String(content).trim();
  if (!/^(0x)?[0-9a-fA-F]{64}$/.test(key)) throw new Error('PAYER_KEY_FILE must hold only a 32-byte hex private key');
  return key.startsWith('0x') ? key : `0x${key}`;
}

/** The payer key must live outside the app dir, which gets copied into the skill and shared. */
export function assertKeyOutside(keyPath, appDir) {
  const rel = path.relative(path.resolve(appDir), path.resolve(keyPath));
  const outside = rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
  // Names the variable, not its value: a key path is not for the agent's transcript.
  if (!outside) throw new Error('PAYER_KEY_FILE is inside the pay-x402 directory, which gets shared; keep the key outside');
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

/**
 * Why a merchant URL can't be paid, if it can't: over plain http, anyone on the path could rewrite
 * the 402's payTo and take the settler's transfer. Loopback http stays allowed for rehearsals.
 */
export function merchantUrlProblem(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return `${url} is not a URL`;
  }
  if (parsed.protocol === 'https:') return undefined;
  if (parsed.protocol === 'http:' && LOOPBACK.has(parsed.hostname)) return undefined;
  return 'only https merchant URLs can be paid';
}

/** Atomic units as a decimal string with every decimal shown, so amounts line up on screen. */
export function units(atomic, decimals) {
  const value = BigInt(atomic);
  const scale = 10n ** BigInt(decimals);
  return `${value / scale}.${(value % scale).toString().padStart(decimals, '0')}`;
}

/** The --preview lines for a quote request answer: what the payer pays, what the merchant gets, the fee. */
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

const EXPLORERS = {
  'eip155:1': 'https://etherscan.io',
  'eip155:42161': 'https://arbiscan.io',
  'eip155:8453': 'https://basescan.org',
  'eip155:84532': 'https://sepolia.basescan.org',
};

/** One progress line for the screen: elapsed time, what happened, and an explorer link when there is a tx. */
export function formatStep({ elapsedMs, text, chain, tx }) {
  const seconds = (elapsedMs / 1000).toFixed(1).padStart(5);
  const link = tx && EXPLORERS[chain] ? `  ${EXPLORERS[chain]}/tx/${tx}` : '';
  return `[${seconds}s] ${text}${link}`;
}

const RESPONSE_EXCERPT_CHARS = 2048;
const REASON_CHARS = 200;

/**
 * Merchant-supplied text made safe to print to an agent or a terminal: control and escape
 * characters removed (newline and tab kept), capped at `max` characters.
 */
export function cleanText(text, max) {
  return String(text).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '').slice(0, max);
}

/** Merchant-supplied text kept on one line: line breaks and tabs become spaces, then cleanText. */
export function cleanLine(text, max) {
  return cleanText(String(text).replace(/[\r\n\t\u2028\u2029]/g, ' '), max);
}

// The command that continues a run, as printed. The skill passes its own.
export const RESUME_COMMAND = 'pay-x402 resume';

/**
 * The closing lines of a run. Once a deposit is out, nothing here ever suggests paying again: a
 * held authorization comes back as a refund, and an unclear one is checked with resume, which
 * reads the chain before it sends anything. Every line of the merchant's response is prefixed, so
 * none of it can pass for one of the tool's own lines, which always come last.
 */
export function formatReceipt({ result, answer, runDir, sentBefore = false, resumeCommand = RESUME_COMMAND }) {
  const reason = result.reason ? cleanLine(result.reason, REASON_CHARS) : '';
  if (result.kind === 'paid' || result.authorizationUsed === true) {
    // The settle hash comes from the merchant: link only a well-formed one, keep anything else on this line.
    const tx = result.transaction;
    const link = !tx ? '' : /^0x[0-9a-fA-F]{64}$/.test(tx) ? `  ${EXPLORERS['eip155:8453']}/tx/${tx}` : ` (settle tx ${cleanLine(tx, 80)})`;
    const body = typeof answer?.body === 'string' ? cleanText(answer.body, RESPONSE_EXCERPT_CHARS) : '';
    return [
      `paid: the merchant settled on Base${link}`,
      ...(body
        ? ['merchant response (untrusted):', ...body.split(/[\n\u2028\u2029]/).map((line) => `| ${line}`)]
        : ["the merchant's response wasn't captured; fetching it again pays again"]),
      'the settler is reimbursed from your deposit once Base finalizes; nothing left to do',
    ];
  }
  if (result.kind === 'held' && !sentBefore) {
    return [
      `not paid: ${reason}`,
      'the authorization was never sent, so your deposit is refunded after the deadline',
      "don't pay again for this purchase",
    ];
  }
  return [
    `outcome unclear${reason ? `: ${reason}` : ''}`,
    "the merchant may still use the authorization until it expires; don't pay again",
    `check it with: ${resumeCommand} ${runDir}`,
  ];
}

// A running pay-x402 (or resume) refreshes its heartbeat every few seconds and removes it when it
// ends; one older than this belongs to a process that stopped. A heartbeat, not a pid: a pid can be
// reused, or live in a process namespace resume can't see.
export const HEARTBEAT_STALE_MS = 20_000;

/**
 * What resume does with a run, from its events and its heartbeat. A run another process is still
 * driving is left to it, whatever phase it is in: two drivers would both send the authorization
 * and overwrite each other's merchant answer. Otherwise resume never builds a new payment: a run
 * cut off after signing re-submits the same saved request (same request id, so the gateway answers
 * with the original payment and the Permit2 nonce allows one deposit at most).
 */
export function resumePlan(events, { lastBeatMs, nowMs = Date.now() } = {}) {
  if (lastBeatMs !== undefined && nowMs - lastBeatMs <= HEARTBEAT_STALE_MS) return { action: 'still-running' };
  const paymentId = events.find((e) => e.event === 'payment')?.paymentId;
  if (paymentId) return { action: 'finish', paymentId };
  const requestId = events.find((e) => e.event === 'submit')?.requestId;
  if (requestId) return { action: 'resubmit', requestId };
  // A stalled process that wakes after this checks for the release under the run's lock before it
  // submits, so it never submits after this.
  return { action: 'nothing-deposited' };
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
 * What the payment status means once the wait for the settler's authorization ends. Only a
 * failure the gateway itself classifies as before any deposit says nothing was taken.
 */
export function statusOutcome(status, { runDir, resumeCommand = RESUME_COMMAND }) {
  // The gateway keeps an issued authorization on every later status. The settler signs a refund
  // only once that authorization expired unused, so these two final states come first: there is
  // nothing left to send, and the payer may have to submit the refund.
  switch (status?.status) {
    case 'refund_available':
      return { kind: 'refund-available', lines: [
        'the settlement operator signed a refund: the deposit stays in the settlement vault until the refund signature is submitted to it',
        `don't pay again; the refund signature is in ${runDir}/status-at-authorization.json`,
      ] };
    case 'refunded':
      return { kind: 'refunded', lines: ['the deposit was refunded', 'a new purchase is fine'] };
  }
  if (status?.fulfillment_authorization) return { kind: 'authorized' };
  const error = status?.error;
  const code = error?.code ? ` (${error.code})` : '';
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

// Outcomes after which no deposit is held: none was taken, or it came back.
const NOTHING_DEPOSITED = new Set(['not-submitted', 'refused', 'not-taken', 'refunded']);

/**
 * The one step the agent takes after a run, read from the run's record (never from the exit code or
 * the printed text, which can't tell a failure before the deposit from one after it).
 */
export function nextStep(events) {
  // A final status read from the gateway after the run ended (atum-pay status records only those)
  // is the latest word on the payment, unless a resume recorded a result or outcome after it.
  const readAt = events.findLastIndex((e) => e.event === 'status');
  if (readAt !== -1 && !events.slice(readAt + 1).some((e) => e.event === 'result' || e.event === 'outcome')) return events[readAt].step;
  if (events.some((e) => e.event === 'result' && (e.kind === 'paid' || e.authorizationUsed === true))) return 'done';
  // Only what happened after the last submit counts: an outcome written before it was overtaken.
  const lastSubmit = events.findLastIndex((e) => e.event === 'submit');
  const after = events.slice(lastSubmit + 1);
  const last = after.findLast((e) => e.event === 'outcome');
  const outcome = last?.kind;
  if (outcome === 'not-submitted' && last.reason === 'setup') return 'fix-setup';
  if (outcome === 'refund-available' || outcome === 'failed') return 'tell-wallet-admin';
  if ((outcome === 'refused' && lastSubmit === -1) || (outcome === 'not-submitted' && last.reason === 'merchant')) return 'cannot-pay';
  if (!events.find((e) => e.event === 'start')?.paying) return last?.error ? 'retry-in-a-minute' : 'ask-then-buy';
  if (NOTHING_DEPOSITED.has(outcome)) return 'buy-again-ok';
  if (outcome === 'refunding') return 'wait';
  if (events.some((e) => e.event === 'result' && e.kind === 'held') && !sentBefore(events)) return 'wait';
  return 'resume';
}

/**
 * Where a payment stands once its run has ended, from the gateway's status: the lines to show and
 * the one step that follows. Read on its own, without the run that made it, so no line names a
 * command or a path.
 */
export function statusStep(status) {
  const code = status.error?.code ? ` (${status.error.code})` : '';
  switch (status.status) {
    case 'completed':
      return { step: 'done', lines: ['the payment is complete: the merchant was paid and the deposit released'] };
    case 'finalizing':
      return { step: 'done', lines: ['the merchant was paid; the payment completes once Base finalizes, usually within tens of minutes'] };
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

// Before a run is prepared it has no deadline of its own: it counts as live this long from its start.
const UNPREPARED_WINDOW_MS = 15 * 60_000;
// After the fulfillment deadline the authorization can't be used. The deadline is judged on Base time
// and compared here with the local clock, so the slack covers a sandbox clock that runs fast.
const DEADLINE_SLACK_MS = 5 * 60_000;
const FINAL_OUTCOMES = new Set(['refused', 'not-submitted', 'not-taken', 'refunded', 'refund-available']);

// The event sendAuthorization records right before the authorization goes to the merchant.
export const SENDING_EVENT = 'sending';

/** Whether a run's authorization ever went to the merchant (it may then be used until it expires). */
export function sentBefore(events) {
  return events.some((e) => e.event === SENDING_EVENT);
}

/** Whether a run's events say it can no longer pay the merchant. */
function runFinished(events) {
  // A not-submitted outcome a later submit overtook (written by a resume while the run was alive)
  // says nothing.
  const submitAt = events.findIndex((e) => e.event === 'submit');
  // The last status read: done, or nothing taken with no authorization out. Only the last counts, since
  // finalizing can still turn into failed.
  const read = events.findLast((e) => e.event === 'status');
  if (read?.step === 'done' || read?.step === 'buy-again-ok') return true;
  return events.some((e, i) => {
    if (e.event === 'outcome' && e.kind === 'not-submitted' && submitAt > i) return false;
    if (e.event === 'outcome') return FINAL_OUTCOMES.has(e.kind);
    if (e.event !== 'result') return false;
    return e.kind === 'paid' || e.authorizationUsed === true;
  });
}

/**
 * An earlier paying run for the same URL (any URL with `anyUrl`) that could still pay the merchant: started, not finished,
 * and still inside its own fulfillment deadline (or, before it was prepared, a window from its
 * start). A new purchase while one exists could pay twice (an agent re-running after its tool call
 * was cut off), so such a run is resumed instead.
 */
export function unfinishedRun(runs, { url, nowMs, anyUrl = false }) {
  return runs.find((run) => {
    const start = run.events.find((e) => e.event === 'start');
    if ((!anyUrl && run.url !== url) || !start?.paying) return false;
    const deadline = run.events.find((e) => e.event === 'prepared')?.deadline;
    const liveUntil = deadline ? Date.parse(deadline) + DEADLINE_SLACK_MS : Date.parse(start.t) + UNPREPARED_WINDOW_MS;
    // A time that can't be read bounds nothing: the run stays live until it is finished.
    return (!Number.isFinite(liveUntil) || nowMs <= liveUntil) && !runFinished(run.events);
  });
}

/**
 * Why a run may no longer submit its payment, undefined while it may. The one-purchase guard must have
 * held it all along: a resume releases a run it finds stalled (it records an outcome), and the guard
 * lets an unprepared run go 15 minutes after its start. Either way another purchase may have started.
 */
export function submitRefusal(events, nowMs) {
  if (events.some((e) => e.event === 'outcome')) return 'this run was released while it was paused';
  const start = Date.parse(events.find((e) => e.event === 'start')?.t);
  if (!(nowMs <= start + UNPREPARED_WINDOW_MS)) return 'this run took more than 15 minutes to get to its submit, so another purchase may have started';
  return undefined;
}

// The facilitator refuses at settle once validBefore is closer than this.
const SETTLE_MIN_SECONDS = 6;
const MERCHANT_MIN_TIMEOUT_MS = 90_000;

/**
 * How long to wait for the merchant's answer: until its settle can no longer succeed, never less
 * than 90 s. Cutting it earlier would drop the response of a merchant that still gets paid.
 */
export function merchantTimeoutMs({ validBefore, blockTime }) {
  return Math.max(MERCHANT_MIN_TIMEOUT_MS, (Number(validBefore) - blockTime - SETTLE_MIN_SECONDS) * 1000);
}
