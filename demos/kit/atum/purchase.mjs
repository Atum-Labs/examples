// A purchase through Atum by requesting a transfer authorization: the payer deposits on its own chain,
// the settlement operator authorizes a transfer of its own tokens to the merchant, and the merchant
// adapter hands that to the merchant as its payment. This file runs the purchase and its resume; it
// doesn't know the wallet. x402 is the only merchant protocol so far, and a few of its details still
// live outside the adapter: the send text, retry-answer.json and a result's authorizationUsed here and
// in runs/run-rules.mjs, and the pay-x402- request id prefix in atum-gateway.mjs. A second protocol
// would move those behind the adapter first.
//
// `cfg` is what a stack puts together:
//   gateway, proxy        the Atum gateway URL and the fulfillment proxy that can authorize
//   sourceAsset, sourceLabel  the CAIP-19 asset the payer deposits, and how to name it on screen
//   depositPins           { escrow, reserver, releaser } on the source chain, which the wallet checks the
//                         deposit against (atum/deposit-check.mjs); never the gateway's
//   runsDir, resumeCommand    where run records go, and the command that continues one (as printed)
//   merchant              a merchant adapter (merchants/x402-standard-scheme/x402-merchant.mjs has the shape)
//   wallet                { address(cfg), load(cfg) -> { address, signer } }: who pays, and the SenderSigner
//   env                   what the wallet reads its settings from
import path from 'node:path';
import { UsageError, openRun, claimRun, driveRun, withRunLock } from '../runs/run-record.mjs';
import { resumePlan, sentBefore, submitRefusal } from '../runs/run-rules.mjs';
import { merchantUrlProblem, cleanLine } from '../text.mjs';
import { gatewayClient, apiAnswer, newRequestId, signerFor, signRequest, formatQuote, depositOf, statusOutcome, submit, waitForAuthorization } from './atum-gateway.mjs';

const SEND_MARGIN_SECONDS = 120;
const HEARTBEAT_MS = 5_000;

/** Pays the merchant at `url`, or previews the quote; returns { code, runDir } (and `earlier` when refused for one). */
export async function pay(url, { preview, dryRun, hold, newPurchase, anyUrl = false, heartbeatMs = HEARTBEAT_MS }, cfg) {
  const problem = merchantUrlProblem(url);
  if (problem) throw new UsageError(problem, 'merchant');
  const client = gatewayClient(cfg);

  // An agent that re-runs after its tool call was cut off must resume, not pay a second time.
  const run = await claimRun(cfg, url, { paying: !preview && !dryRun, newPurchase, anyUrl, label: preview ? 'preview' : 'pay' });
  if (run.earlier) {
    console.log(`an earlier purchase${anyUrl ? '' : ' from this URL'} is unfinished; continue it with: ${cfg.resumeCommand} ${run.earlier.dir}`);
    console.log("don't pay again");
    return { code: 1, runDir: run.earlier.dir, earlier: true };
  }
  return driveRun(run, heartbeatMs, () => payRun(run, { url, cfg, client, preview, dryRun, hold }), { release: true });
}

async function payRun(run, { url, cfg, client, preview, dryRun, hold }) {
  const { merchant, wallet } = cfg;
  console.log(`⚡  ATUM · ${merchant.title ?? merchant.protocol}${preview ? ' · preview' : dryRun ? ' · dry run' : ''}`);
  console.log(`run: ${run.dir}`);
  if (!preview && !dryRun) console.log(`if this gets cut off, continue with: ${cfg.resumeCommand} ${run.dir}  (never pay again)`);

  const { raw, request } = await merchant.read(url);
  run.save('402.json', raw);
  const selection = await merchant.select(request);
  if (selection.refused) {
    // Capped as printed: every claim parses every run's events under one lock.
    run.event('outcome', { kind: 'refused', refused: cleanLine(selection.refused, 500) });
    // The reasons quote the merchant's offer fields, which can carry any words: labelled and prefixed,
    // with the tool's own line last, as in the receipt.
    console.log("why no offer in the merchant's 402 can be paid (quotes the merchant, untrusted):");
    console.log(`| ${cleanLine(selection.refused, 500)}`);
    console.log('nothing was signed or paid');
    return 1;
  }
  run.step(selection.asks, undefined, undefined, '🧾');

  // The preview only needs who would pay; signing waits for the real payment.
  const payer = preview ? { address: wallet.address(cfg) } : wallet.load(cfg);
  const requestId = newRequestId();
  const params = merchant.params(selection, { payer: payer.address, requestId, proxy: cfg.proxy, sourceAsset: cfg.sourceAsset });
  // A wallet that waits for a person to approve needs a longer quote window: the deposit must be signed before it ends.
  if (cfg.quoteWindowSeconds) params.quoteDeadlineSeconds = cfg.quoteWindowSeconds;

  if (preview) return previewQuote(client, params, cfg, run);

  const prepared = await client.preparePaymentRequest(params);
  run.save('prepared.json', prepared);
  run.event('prepared', { deadline: prepared.fulfillment_deadline });
  const presign = merchant.preSignCheck(prepared, selection, { proxy: cfg.proxy });
  if (presign.length) throw new Error(`refusing to sign: ${presign.join('; ')}`);
  if (dryRun) {
    run.step('Prepared and checked the payment; dry run, nothing signed', undefined, undefined, '🧪');
    return 0;
  }

  const signed = await signRequest(prepared, signerFor(payer.signer, prepared));
  run.save('signed-request.json', signed);
  // A process paused long enough may have been released (by a resume, or by the guard's own clock),
  // and a new purchase may have passed the guard since: submit only if nothing released it.
  const refusal = await withRunLock(run, () => {
    const reason = submitRefusal(run.events(), Date.now());
    if (!reason) run.event('submit', { requestId });
    return reason;
  });
  if (refusal) {
    run.event('outcome', { kind: 'not-submitted' });
    console.log(`${refusal}: nothing was submitted or deposited; start a new purchase if you still want to buy`);
    return 1;
  }
  run.step(`Deposit signed by ${payer.address}`, undefined, undefined, '✍️');
  const paymentId = await submit(client, signed, requestId, run, cfg.resumeCommand);
  if (!paymentId) return 3;
  return finish(client, run, { url, merchant, selection, paymentId, hold, resumeCommand: cfg.resumeCommand });
}

async function previewQuote(client, params, cfg, run) {
  const body = await client.prepareQuoteRequest({ ...params, quoteDeadlineSeconds: 10 });
  // prepareQuoteRequest takes neither field; the request is unsigned, so set them on it.
  body.executor = { ...cfg.merchant.executor };
  body.fulfillment_proxy = cfg.proxy;
  let answer;
  try {
    answer = await client.quoteRequests.createQuoteRequest({ requestBody: body, wait: true });
  } catch (err) {
    run.save('quote-answer.json', apiAnswer(err));
    throw new Error(`the gateway refused the quote request: ${err.status ?? ''} ${JSON.stringify(err.body ?? err.message)}`);
  }
  run.save('quote-answer.json', answer);
  const { label, decimals } = cfg.merchant.destination;
  for (const line of formatQuote(answer, { source: cfg.sourceLabel, destination: label, decimals })) console.log(line);
  console.log('preview only: nothing was signed or paid');
  // No settlement operator would fulfill it: a buy would be refused the same way.
  if (!answer.quotes?.[0]?.fulfillment_quote) {
    run.event('outcome', { kind: 'not-submitted', reason: 'merchant' });
    return 1;
  }
  return 0;
}

/** Waits for the settlement operator's authorization, pays the merchant with it, prints the receipt. */
async function finish(client, run, { url, merchant, selection, paymentId, hold, resumeCommand }) {
  // On a resume the authorization may already have gone to the merchant: the receipt must not say
  // "never sent". Read before this run adds its own events.
  const wasSent = sentBefore(run.events());
  let depositShown = false;
  const status = await waitForAuthorization(client, paymentId, run, (s) => {
    const deposit = depositOf(s);
    if (deposit && !depositShown) {
      depositShown = true;
      run.step('Deposit moved onchain into the settlement smart contract', deposit.chain, deposit.tx, '🏦');
    }
  });
  run.save('status-at-authorization.json', status ?? {});
  const outcome = statusOutcome(status, { runDir: run.dir, resumeCommand });
  if (outcome.kind !== 'authorized') {
    run.event('outcome', { kind: outcome.kind, status: status?.status, error: status?.error });
    for (const line of outcome.lines) console.log(line);
    return outcome.kind === 'not-taken' || outcome.kind === 'refunded' ? 1 : 3;
  }
  const fa = status.fulfillment_authorization;
  const at = merchant.authorizedAt(fa);
  run.step('The settlement operator signed a transfer authorization to the merchant', at.chain, at.tx, '🔏');
  if (hold) run.step('Holding the transfer authorization (--hold)', undefined, undefined, '✋');
  else run.step('Sending the transfer authorization to the merchant as the x402 payment', undefined, undefined, '📨');
  const deadlineSeconds = Math.floor(Date.parse(run.read('prepared.json').fulfillment_deadline) / 1000);
  const result = await merchant.pay({ fa, selection, url, hold, marginSeconds: SEND_MARGIN_SECONDS, deadlineSeconds, run });
  run.event('result', result);
  const answer = run.has('retry-answer.json') ? run.read('retry-answer.json') : undefined;
  // The gateway's status now, for the receipt to quote; the one read at authorization if that fails.
  const now = await client.payments.getPaymentStatus({ paymentId }).catch(() => status);
  const atum = { paymentId, status: now?.status };
  for (const line of merchant.receipt({ result, answer, runDir: run.dir, sentBefore: wasSent, resumeCommand, atum })) console.log(line);
  return result.kind === 'paid' || result.authorizationUsed === true ? 0 : 3;
}

// ---------------------------------------------------------------------------------------------
// resume: picks a cut-off run up where it stopped. It never builds a new payment.

/**
 * Refuses to go on with a run under another gateway or proxy than it was made with: the saved request
 * would go to a gateway that never saw it, or be checked against another proxy. Runs from before the
 * start event recorded them are not checked.
 */
export function assertSameConfig(events, cfg) {
  const start = events.find((e) => e.event === 'start') ?? {};
  const same = (a, b) => a === undefined || String(a).toLowerCase() === String(b).toLowerCase();
  if (!same(start.gateway, cfg.gateway) || !same(start.proxy, cfg.proxy)) {
    throw new UsageError(
      `this run was made with gateway ${start.gateway} and proxy ${start.proxy}; the config now says ${cfg.gateway} and ${cfg.proxy}`,
      'setup',
    );
  }
}

/** Continues the run in `runDir` where it stopped; returns { code, runDir }. */
export async function resume(runDir, cfg) {
  const run = openRun(path.resolve(runDir));
  assertSameConfig(run.events(), cfg);
  const client = gatewayClient(cfg);
  const plan = resumePlan(run.events(), { lastBeatMs: run.lastBeatMs() });
  if (plan.action === 'still-running') {
    console.log("that run is still in progress in another process; let it finish, don't pay again");
    console.log(`check it again in a minute with: ${cfg.resumeCommand} ${run.dir}`);
    return { code: 1, runDir: run.dir };
  }
  if (plan.action === 'nothing-deposited') {
    // Under the run's lock, the one its submit takes: a process waking now either submitted already
    // or will find this outcome and stop.
    const released = await withRunLock(run, () => {
      if (run.events().some((e) => e.event === 'submit')) return false;
      run.event('outcome', { kind: 'not-submitted' });
      return true;
    });
    if (released) {
      console.log('this run never submitted a payment, so nothing was deposited; start a new one if you still want to buy');
      return { code: 1, runDir: run.dir };
    }
    console.log("that run submitted its payment just now in another process; let it finish, don't pay again");
    console.log(`check it again in a minute with: ${cfg.resumeCommand} ${run.dir}`);
    return { code: 1, runDir: run.dir };
  }
  // driveRun claims the run under its lock first, so of two resumes at once only one drives it.
  return driveRun(run, HEARTBEAT_MS, async () => {
    // Read again now that this process drives the run: the one before may have got further.
    const now = resumePlan(run.events());
    const { merchant } = cfg;
    const { url } = run.read('merchant.json');
    const selection = await merchant.select(merchant.decode(run.read('402.json')));
    if (selection.refused) {
      throw new UsageError(`this setup no longer accepts the run's offer; a deposit may exist: don't pay again; restore the setup the run started with, then resume. Why, quoting the merchant's 402 (untrusted): ${selection.refused}`, 'setup');
    }
    const paymentId = now.paymentId ?? (await submit(client, run.read('signed-request.json'), now.requestId, run, cfg.resumeCommand, { resubmit: true }));
    if (!paymentId) return 3;
    console.log(`resuming payment ${paymentId}`);
    return finish(client, run, { url, merchant, selection, paymentId, hold: false, resumeCommand: cfg.resumeCommand });
  });
}
