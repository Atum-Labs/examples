#!/usr/bin/env node
// pay-x402: pays an x402 merchant through Atum by requesting a transfer authorization. The payer deposits on
// its own chain; the settler signs an EIP-3009 transfer of its own Base USDC to the merchant, and
// this script hands that to the merchant as the x402 payment.
//
//   pay-x402 <url> --preview            the quote: what you pay, what the merchant gets, the fee
//   pay-x402 <url> [--signer raw|privy] pay the merchant and print its response
//   pay-x402 <url> --dry-run            prepare and check the payment, sign nothing
//   pay-x402 <url> --hold               pay the deposit but never send the authorization (refund demo)
//   pay-x402 <url> --new-purchase       pay even though an earlier run for this URL is unfinished
//   pay-x402 resume <run-dir>           continue a run that was cut off; never pays twice
//
// Config (env): GATEWAY_URL, FULFILLMENT_PROXY (required); PAYER_KEY_FILE (--signer raw) or
// PAYER_ADDRESS (--signer privy); optional SOURCE_ASSET, SOURCE_LABEL, BASE_RPC_URLS, PAY_X402_RUNS.
// Demo code: built for the agent payment demo, not a supported client.
import { readFileSync, writeFileSync, appendFileSync, mkdirSync, mkdtempSync, existsSync, readdirSync, openSync, closeSync, statSync, rmSync, realpathSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { Wallet } from 'ethers';
import { PaymentGatewayClient, ApiError, createSenderSigner } from '@atumlabs/payment-gateway-client';
import {
  selectEntry, paymentParams, preSignCheck, signRequest, classifySubmit, assertKeyOutside, formatQuote, formatStep,
  formatReceipt, resumePlan, parsePayerKey, decode402, depositOf, statusOutcome, unfinishedRun, merchantUrlProblem,
  cleanLine, units, sentBefore, signerFor, submitRefusal, REQUEST_TRANSFER_AUTHORIZATION, RESUME_COMMAND,
} from './pay-core.mjs';
import { privySigner, privyEnv } from './privy-signer.mjs';
import { sendAuthorization, baseChain } from './pay-send.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SEND_MARGIN_SECONDS = 120;
// Above Sentinel's approval prompt in Muse (one held a call 59 s); the SDK's default is 30 s.
const GATEWAY_TIMEOUT_MS = 90_000;
// Statuses after which no authorization will come. refunding is not one: it can still end
// refund_available, which the payer has to act on.
const TERMINAL = ['failed', 'refunded', 'completed', 'refund_available'];
const HEARTBEAT_MS = 5_000;
// The fulfillment deadline is at most 600 s; the wait covers it plus the deposit.
const AUTHORIZATION_WAIT_MS = 15 * 60_000;

// ---------------------------------------------------------------------------------------------
// Config and plumbing.

/**
 * A refusal to start or go on, as opposed to a failure. `reason` says whose problem it is: 'setup'
 * (config, credential, wallet), 'merchant' (the URL can't be paid as asked), 'busy' (another claim
 * holds the lock) or 'wallet-admin' (a run record a person has to look at); none for anything else.
 */
class UsageError extends Error {
  constructor(message, reason, runDir) {
    super(message);
    this.reason = reason;
    // The run a 'wallet-admin' refusal is about, for the person who looks at it.
    this.runDir = runDir;
  }
}

export function config(env = process.env) {
  const need = (name) => {
    if (!env[name]) throw new UsageError(`${name} is not set`);
    return env[name];
  };
  return {
    gateway: need('GATEWAY_URL'),
    proxy: need('FULFILLMENT_PROXY'),
    sourceAsset: env.SOURCE_ASSET ?? 'eip155:42161/erc20:0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
    sourceLabel: env.SOURCE_LABEL ?? 'USDC on Arbitrum',
    baseRpcs: (env.BASE_RPC_URLS ?? 'https://mainnet.base.org,https://base-rpc.publicnode.com').split(','),
    runsDir: env.PAY_X402_RUNS ?? path.join(HERE, 'runs'),
    resumeCommand: RESUME_COMMAND,
    env,
  };
}

export const gatewayClient = (cfg) => new PaymentGatewayClient({ BASE: cfg.gateway, timeoutMs: GATEWAY_TIMEOUT_MS });

/** The payer: who deposits, and the SenderSigner that signs for them. */
export function loadPayer(kind, cfg) {
  if (kind === 'raw') {
    const keyFile = cfg.env.PAYER_KEY_FILE;
    if (!keyFile) throw new UsageError('PAYER_KEY_FILE is not set');
    assertKeyOutside(keyFile, HERE);
    let content;
    try {
      content = readFileSync(keyFile, 'utf8');
    } catch (err) {
      throw new UsageError(`PAYER_KEY_FILE can't be read (${err.code})`);
    }
    let key;
    let address;
    try {
      key = parsePayerKey(content);
      address = new Wallet(key).address;
    } catch {
      // Never pass a parser's message on: it can carry the key.
      throw new UsageError('PAYER_KEY_FILE must hold only a 32-byte hex private key');
    }
    const sourceChain = cfg.sourceAsset.split('/')[0];
    return { address, signer: createSenderSigner(sourceChain, { provider: 'raw', privateKey: key, pinnedAddress: address }) };
  }
  if (kind === 'privy') {
    const env = cfg.env;
    if (!env.PAYER_ADDRESS) throw new UsageError('PAYER_ADDRESS is not set', 'setup');
    let privy;
    try {
      privy = privyEnv(env);
    } catch (err) {
      throw new UsageError(err.message, 'setup');
    }
    const [network, asset] = cfg.sourceAsset.split('/');
    const signer = privySigner({ ...privy, payer: env.PAYER_ADDRESS, network, token: asset?.split(':')[1] });
    return { address: env.PAYER_ADDRESS, signer };
  }
  throw new UsageError(`unknown signer ${kind}`);
}

export function payerAddress(kind, cfg) {
  if (kind === 'privy') {
    if (!cfg.env.PAYER_ADDRESS) throw new UsageError('PAYER_ADDRESS is not set');
    return cfg.env.PAYER_ADDRESS;
  }
  return loadPayer(kind, cfg).address;
}

/**
 * A run record: events.jsonl for the record, formatted step lines for the screen. The directory
 * gets a random suffix and is created exclusively: purchases of different URLs take different
 * locks, and two started in the same millisecond must not share a record.
 */
function newRun(cfg, label, url, paying) {
  mkdirSync(cfg.runsDir, { recursive: true });
  const dir = mkdtempSync(path.join(cfg.runsDir, `${new Date().toISOString().replace(/[:.]/g, '-')}-${label}-`));
  const run = openRun(dir);
  run.save('merchant.json', { url });
  // The gateway and proxy a run was made with: resume and status refuse a config that changed since.
  run.event('start', { url, paying, gateway: cfg.gateway, proxy: cfg.proxy });
  return run;
}

// A lock older than this belongs to a process that died inside the few milliseconds it is held.
const STALE_LOCK_MS = 30_000;

/**
 * Runs `fn` holding the lock named by `url` in the runs dir (a URL, or '*' for every URL), so
 * checking for an unfinished run and starting a new one are one step: two purchases started
 * together under one lock can't both pass the guard.
 */
async function withUrlLock(cfg, url, fn) {
  mkdirSync(cfg.runsDir, { recursive: true });
  return withLock(path.join(cfg.runsDir, `.lock-${createHash('sha256').update(url).digest('hex').slice(0, 16)}`), fn);
}

/**
 * Runs `fn` holding the run's own lock: the submit and a resume's release of the run each check the
 * record and write to it as one step, so a paused buy and a resume can't both act.
 */
function withRunLock(run, fn) {
  return withLock(path.join(run.dir, '.lock'), fn);
}

async function withLock(lock, fn) {
  for (let attempt = 0; ; attempt++) {
    try {
      closeSync(openSync(lock, 'wx'));
      break;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      try {
        if (Date.now() - statSync(lock).mtimeMs > STALE_LOCK_MS) rmSync(lock, { force: true });
      } catch {
        // Gone already: retry.
      }
      if (attempt >= 50) throw new UsageError('another purchase is starting; try again in a moment', 'busy');
      await sleep(100);
    }
  }
  try {
    return await fn();
  } finally {
    rmSync(lock, { force: true });
  }
}

/**
 * The events of the run record in `dir` (none before its first event). A record that can't be read
 * (cut off mid-line by a crash) is a person's to look at: skipping or rereading it could miss a
 * purchase that is still live.
 */
export function readRunEvents(dir) {
  const file = path.join(dir, 'events.jsonl');
  if (!existsSync(file)) return [];
  try {
    return readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch (err) {
    throw new UsageError(`the run record in ${dir} can't be read (${err.message}); nothing more was done`, 'wallet-admin', dir);
  }
}

function openRun(dir) {
  const started = Date.now();
  const file = (name) => path.join(dir, name);
  return {
    dir,
    event(name, data = {}) {
      appendFileSync(file('events.jsonl'), `${JSON.stringify({ t: new Date().toISOString(), event: name, ...data })}\n`);
    },
    events() {
      return readRunEvents(dir);
    },
    save(name, data) {
      writeFileSync(file(name), typeof data === 'string' ? data : JSON.stringify(data, null, 2));
    },
    read(name) {
      return JSON.parse(readFileSync(file(name), 'utf8'));
    },
    has(name) {
      return existsSync(file(name));
    },
    beat() {
      writeFileSync(file('heartbeat'), new Date().toISOString());
    },
    stopBeat() {
      rmSync(file('heartbeat'), { force: true });
    },
    lastBeatMs() {
      return existsSync(file('heartbeat')) ? statSync(file('heartbeat')).mtimeMs : undefined;
    },
    step(text, chain, tx) {
      console.log(formatStep({ elapsedMs: Date.now() - started, text, chain, tx }));
    },
  };
}

/** Appends one event to the run record in `dir`. */
export function recordEvent(dir, name, data) {
  openRun(dir).event(name, data);
}

/** Tells a resume started meanwhile that this run is being driven; returns the stop function. */
function startHeartbeat(run, intervalMs) {
  run.beat();
  const timer = setInterval(() => {
    try {
      run.beat();
    } catch {
      // A missed beat only makes the run look stopped sooner.
    }
  }, intervalMs);
  timer.unref();
  return () => {
    clearInterval(timer);
    run.stopBeat();
  };
}

/** Every run in `runsDir`: its dir, URL and events. A record that can't be read refuses ('wallet-admin'). */
export function readRuns(runsDir) {
  if (!existsSync(runsDir)) return [];
  return readdirSync(runsDir).flatMap((name) => {
    const run = openRun(path.join(runsDir, name));
    if (!run.has('merchant.json')) return [];
    let url;
    try {
      url = run.read('merchant.json').url;
    } catch (err) {
      throw new UsageError(`the run record in ${run.dir} can't be read (${err.message}); nothing more was done`, 'wallet-admin', run.dir);
    }
    return [{ dir: run.dir, url, events: run.events() }];
  });
}

const apiAnswer = (err) => (err instanceof ApiError ? { status: err.status, body: err.body } : { error: err });

async function fetch402(url) {
  const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(GATEWAY_TIMEOUT_MS) });
  const raw = { status: res.status, headers: Object.fromEntries(res.headers), body: await res.text() };
  if (res.status !== 402) throw new UsageError(`${url} answered ${res.status}, not 402: it isn't asking for an x402 payment`, 'merchant');
  return { raw, paymentRequired: decode402(raw) };
}

// ---------------------------------------------------------------------------------------------
// pay and preview.

export async function pay(url, { signerKind, preview, dryRun, hold, newPurchase, anyUrl = false, heartbeatMs = HEARTBEAT_MS }, cfg = config()) {
  const problem = merchantUrlProblem(url);
  if (problem) throw new UsageError(problem, 'merchant');
  const client = gatewayClient(cfg);
  const chain = baseChain(cfg.baseRpcs);

  // An agent that re-runs after its tool call was cut off must resume, not pay a second time.
  const run = await claimRun(cfg, url, { paying: !preview && !dryRun, newPurchase, anyUrl, label: preview ? 'preview' : 'pay' });
  if (run.earlier) {
    console.log(`an earlier purchase${anyUrl ? '' : ' from this URL'} is unfinished; continue it with: ${cfg.resumeCommand} ${run.earlier.dir}`);
    console.log("don't pay again");
    return { code: 1, runDir: run.earlier.dir, earlier: true };
  }
  return driveRun(run, heartbeatMs, () => payRun(run, { url, cfg, client, chain, signerKind, preview, dryRun, hold }), { release: true });
}

/**
 * Drives a claimed run with a heartbeat and returns { code, runDir }. It never throws: once a run is
 * claimed a deposit may be out, and a throw would reach the caller as an error from before any run.
 * That holds when recording the failure or cleaning up fails too (a full disk, a read-only runs dir).
 * With `release`, a run that stopped before submitting releases the one-purchase guard.
 */
async function driveRun(run, heartbeatMs, body, { release = false } = {}) {
  let stopBeating = () => {};
  try {
    stopBeating = startHeartbeat(run, heartbeatMs);
    return { code: await body(), runDir: run.dir };
  } catch (err) {
    return { code: recordFailure(run, err), runDir: run.dir };
  } finally {
    // A heartbeat left behind only makes resume wait a little; a run left unreleased keeps the guard.
    try {
      stopBeating();
    } catch {}
    if (release) {
      try {
        releaseIfNotSubmitted(run);
      } catch {}
    }
  }
}

/**
 * A new run for `url`, or the earlier one that could still pay the merchant ({ earlier }). The
 * check and the start happen under one lock (this URL's, or every URL's with anyUrl), so two
 * claims at once can't both start.
 */
export async function claimRun(cfg, url, { paying, newPurchase = false, anyUrl = false, label = 'pay', beforeCreate = async () => {} }) {
  // With anyUrl every claim takes the same lock and any unfinished paying run blocks: one purchase at
  // a time, however the URL is spelled.
  return withUrlLock(cfg, anyUrl ? '*' : url, async () => {
    const earlier = paying && !newPurchase && unfinishedRun(readRuns(cfg.runsDir), { url, nowMs: Date.now(), anyUrl });
    if (earlier) return { earlier };
    // Test seam: widens the gap between the check and the start, which only the lock closes.
    await beforeCreate();
    return newRun(cfg, label, url, paying);
  });
}

/**
 * The gateway request id of a new payment. The gateway deduplicates on (payer, request id) and
 * resolves a request id to the first payment it finds, so two purchases started in the same
 * millisecond must not share one: the random part keeps them apart.
 */
export function newRequestId() {
  return `pay-x402-${Date.now()}-${randomUUID()}`;
}

/**
 * Records a failure that ended a run and prints it; returns the exit code. Before the submit nothing
 * was deposited (the reason says whose problem it was); after it the run stays open to resume.
 */
export function recordFailure(run, err) {
  // Printed first, so a record that can't be written doesn't swallow it. One line: the text can come
  // from Privy or the gateway.
  const text = cleanLine(err.message, 600);
  console.error(err instanceof UsageError ? text : `error: ${text}`);
  try {
    const submitted = run.events().some((e) => e.event === 'submit');
    if (submitted) run.event('outcome', { kind: 'error', error: err.message });
    else run.event('outcome', { kind: 'not-submitted', reason: err.reason, error: err.message });
  } catch (writeErr) {
    // The record stays as it was: open after a submit, so it still reads as one to resume.
    console.error(`error: the run record can't be written (${cleanLine(writeErr.message, 300)})`);
    return 3;
  }
  return err instanceof UsageError ? 2 : 3;
}

/** Any exit before the payment was submitted leaves nothing to resume: release the guard. */
export function releaseIfNotSubmitted(run) {
  if (!run.events().some((e) => e.event === 'submit' || e.event === 'outcome')) run.event('outcome', { kind: 'not-submitted' });
}

async function payRun(run, { url, cfg, client, chain, signerKind, preview, dryRun, hold }) {
  console.log(`run: ${run.dir}`);
  if (!preview && !dryRun) console.log(`if this gets cut off, continue with: ${cfg.resumeCommand} ${run.dir}  (never pay again)`);

  const { raw, paymentRequired } = await fetch402(url);
  run.save('402.json', raw);
  const token = await chain.usdcDomain();
  const { entry, refused } = selectEntry(paymentRequired, { token });
  if (refused) {
    run.event('outcome', { kind: 'refused', refused });
    console.log(cleanLine(refused, 500));
    return 1;
  }
  run.step(`the merchant asks for ${units(entry.amount, 6)} USDC on Base`);

  // The preview only needs who would pay; signing waits for the real payment.
  const payer = preview ? { address: payerAddress(signerKind, cfg) } : loadPayer(signerKind, cfg);
  const requestId = newRequestId();
  const params = paymentParams(entry, { payer: payer.address, requestId, token, proxy: cfg.proxy, sourceAsset: cfg.sourceAsset });

  if (preview) return previewQuote(client, params, cfg, run);

  const prepared = await client.preparePaymentRequest(params);
  run.save('prepared.json', prepared);
  run.event('prepared', { deadline: prepared.fulfillment_deadline });
  const presign = preSignCheck(prepared, entry, { proxy: cfg.proxy });
  if (presign.length) throw new Error(`refusing to sign: ${presign.join('; ')}`);
  if (dryRun) {
    run.step('prepared and checked the payment; dry run, nothing signed');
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
  run.step(`signed the deposit as ${payer.address}`);
  const paymentId = await submit(client, signed, requestId, run, cfg.resumeCommand);
  if (!paymentId) return 3;
  return finish(client, chain, run, { url, paymentRequired, entry, paymentId, hold, resumeCommand: cfg.resumeCommand });
}

async function previewQuote(client, params, cfg, run) {
  const body = await client.prepareQuoteRequest({ ...params, quoteDeadlineSeconds: 10 });
  // prepareQuoteRequest takes neither field; the request is unsigned, so set them on it.
  body.executor = { ...REQUEST_TRANSFER_AUTHORIZATION };
  body.fulfillment_proxy = cfg.proxy;
  let answer;
  try {
    answer = await client.quoteRequests.createQuoteRequest({ requestBody: body, wait: true });
  } catch (err) {
    run.save('quote-answer.json', apiAnswer(err));
    throw new Error(`the gateway refused the quote request: ${err.status ?? ''} ${JSON.stringify(err.body ?? err.message)}`);
  }
  run.save('quote-answer.json', answer);
  for (const line of formatQuote(answer, { source: cfg.sourceLabel, destination: 'USDC on Base', decimals: 6 })) console.log(line);
  console.log('preview only: nothing was signed or paid');
  // No settler would fulfill it: a buy would be refused the same way.
  if (!answer.quotes?.[0]?.fulfillment_quote) {
    run.event('outcome', { kind: 'not-submitted', reason: 'merchant' });
    return 1;
  }
  return 0;
}

/** Submits the signed request and returns the payment id, resolved by request id while the submit holds. */
async function submit(client, signed, requestId, run, resumeCommand) {
  let verdict;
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
    if (verdict?.kind === 'refused') {
      console.log(`the gateway refused the payment (${verdict.answer.status} ${JSON.stringify(verdict.answer.body)}); nothing was deposited`);
      run.event('outcome', { kind: 'refused' });
      return undefined;
    }
    try {
      return recordPayment(run, (await client.payments.resolvePayment({ requestId })).payment_id);
    } catch {
      await sleep(1000);
    }
  }
  await submitted;
  console.log(`no payment id yet; don't pay again, continue with: ${resumeCommand} ${run.dir}`);
  return undefined;
}

function recordPayment(run, paymentId) {
  run.event('payment', { paymentId });
  run.step(`payment ${paymentId} submitted`);
  return paymentId;
}

/** Waits for the settler's authorization, pays the merchant with it, prints the receipt. */
async function finish(client, chain, run, { url, paymentRequired, entry, paymentId, hold, resumeCommand }) {
  // On a resume the authorization may already have gone to the merchant: the receipt must not say
  // "never sent". Read before this run adds its own events.
  const wasSent = sentBefore(run.events());
  let depositShown = false;
  const status = await waitForAuthorization(client, paymentId, run, (s) => {
    const deposit = depositOf(s);
    if (deposit && !depositShown) {
      depositShown = true;
      run.step('deposit taken', deposit.chain, deposit.tx);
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
  run.step('settler authorized the payment', 'eip155:8453', fa.evidence?.transaction_id);
  run.step(hold ? 'holding the authorization (--hold)' : 'paying the merchant');
  const deadlineSeconds = Math.floor(Date.parse(run.read('prepared.json').fulfillment_deadline) / 1000);
  const result = await sendAuthorization({ fa, paymentRequired, entry, url, hold, marginSeconds: SEND_MARGIN_SECONDS, deadlineSeconds, chain, fetchImpl: fetch, run });
  run.event('result', result);
  const answer = run.has('retry-answer.json') ? run.read('retry-answer.json') : undefined;
  for (const line of formatReceipt({ result, answer, runDir: run.dir, sentBefore: wasSent, resumeCommand })) console.log(line);
  return result.kind === 'paid' || result.authorizationUsed === true ? 0 : 3;
}

async function waitForAuthorization(client, paymentId, run, onStatus) {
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

export async function resume(runDir, cfg = config()) {
  const run = openRun(path.resolve(runDir));
  assertSameConfig(run.events(), cfg);
  const client = gatewayClient(cfg);
  const chain = baseChain(cfg.baseRpcs);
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
  // Drive it with a heartbeat too, so a second resume backs off from this one.
  return driveRun(run, HEARTBEAT_MS, async () => {
    const { url } = run.read('merchant.json');
    const paymentRequired = decode402(run.read('402.json'));
    const { entry } = selectEntry(paymentRequired, { token: await chain.usdcDomain() });
    const paymentId = plan.paymentId ?? (await submit(client, run.read('signed-request.json'), plan.requestId, run, cfg.resumeCommand));
    if (!paymentId) return 3;
    console.log(`resuming payment ${paymentId}`);
    return finish(client, chain, run, { url, paymentRequired, entry, paymentId, hold: false, resumeCommand: cfg.resumeCommand });
  });
}

// ---------------------------------------------------------------------------------------------

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      preview: { type: 'boolean' },
      'dry-run': { type: 'boolean' },
      hold: { type: 'boolean' },
      'new-purchase': { type: 'boolean' },
      signer: { type: 'string', default: 'raw' },
    },
  });
  const [first, second] = positionals;
  if (first === 'resume' && second) return (await resume(second)).code;
  if (first && first !== 'resume') {
    return (await pay(first, { signerKind: values.signer, preview: values.preview, dryRun: values['dry-run'], hold: values.hold, newPurchase: values['new-purchase'] })).code;
  }
  throw new UsageError('usage: pay-x402 <url> [--preview | --dry-run | --hold] [--new-purchase] [--signer raw|privy] | pay-x402 resume <run-dir>');
}

// import.meta.url has its symlinks resolved and process.argv[1] doesn't: compare the real paths.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    process.exitCode = await main();
  } catch (err) {
    console.error(err instanceof UsageError ? err.message : `error: ${err.message}`);
    process.exitCode = err instanceof UsageError ? 2 : 3;
  }
}
