// Tests for nextStep: the one step the agent is told to take after a run, read from the run's record.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nextStep } from './run-rules.mjs';
import { statusOutcome, statusStep as gatewayStatusStep } from '../atum/atum-gateway.mjs';
import { formatReceipt } from '../merchants/x402-standard-scheme/x402-merchant.mjs';
import { TEST_DESTINATION } from '../test/test-support.mjs';

const statusStep = (status) => gatewayStatusStep(status, { merchantChain: TEST_DESTINATION.chainName });

const at = (i) => `2026-11-23T10:00:${String(i).padStart(2, '0')}.000Z`;
/** A run record from event names and fields, in order. */
const run = (...events) => events.map((e, i) => ({ t: at(i), ...(typeof e === 'string' ? { event: e } : e) }));
const START = { event: 'start', url: 'https://merchant.example/item', paying: true };

test('a run that submitted and has no final outcome is resumed', () => {
  assert.equal(nextStep(run(START, { event: 'submit', requestId: 'r1' })), 'resume');
});

test('a paid run is done', () => {
  assert.equal(nextStep(run(START, 'submit', { event: 'payment', paymentId: '0xp' }, 'sending', { event: 'result', kind: 'paid' })), 'done');
});

test('a run that ended before it submitted anything can be bought again', () => {
  assert.equal(nextStep(run(START, { event: 'outcome', kind: 'not-submitted' })), 'buy-again-ok');
});

// A resume can write not-submitted while the first process is still alive and about to submit.
test('a not-submitted outcome that a later submit overtook says nothing', () => {
  assert.equal(nextStep(run(START, { event: 'outcome', kind: 'not-submitted' }, 'submit')), 'resume');
});

test('a run whose deposit waits for its refund to be submitted goes to the wallet admin', () => {
  assert.equal(nextStep(run(START, 'submit', { event: 'payment', paymentId: '0xp' }, { event: 'outcome', kind: 'refund-available' })), 'tell-wallet-admin');
});

test('a run whose deposit was refunded can be bought again', () => {
  assert.equal(nextStep(run(START, 'submit', { event: 'payment', paymentId: '0xp' }, { event: 'outcome', kind: 'refunded' })), 'buy-again-ok');
});

test('a payment the gateway refused at submit took nothing and can be bought again', () => {
  assert.equal(nextStep(run(START, 'submit', { event: 'outcome', kind: 'refused' })), 'buy-again-ok');
});

// pay-x402 records the same kind when the merchant's 402 has nothing it can pay: no submit then.
test('a merchant entry that cannot be paid says so, not buy again', () => {
  assert.equal(nextStep(run(START, { event: 'outcome', kind: 'refused', refused: 'amount above the cap' })), 'cannot-pay');
});

test('a payment that failed before any deposit can be bought again', () => {
  assert.equal(nextStep(run(START, 'submit', { event: 'payment', paymentId: '0xp' }, { event: 'outcome', kind: 'not-taken' })), 'buy-again-ok');
});

test('a run whose deposit is being refunded waits', () => {
  assert.equal(nextStep(run(START, 'submit', { event: 'payment', paymentId: '0xp' }, { event: 'outcome', kind: 'refunding' })), 'wait');
});

// failed is final at the gateway: waiting would loop, so a human checks where the deposit went.
test('a payment that failed after its deposit goes to the wallet admin', () => {
  assert.equal(nextStep(run(START, 'submit', { event: 'payment', paymentId: '0xp' }, { event: 'outcome', kind: 'failed' })), 'tell-wallet-admin');
});

test('an authorization held and never sent leaves a deposit that comes back after the deadline: wait', () => {
  assert.equal(nextStep(run(START, 'submit', { event: 'payment', paymentId: '0xp' }, { event: 'result', kind: 'held' })), 'wait');
});

test('a held result after an earlier send is resumed: the merchant may still use the authorization', () => {
  assert.equal(nextStep(run(START, 'submit', { event: 'payment', paymentId: '0xp' }, 'sending', { event: 'result', kind: 'unclear' }, { event: 'result', kind: 'held' })), 'resume');
});

test('a run stopped before submitting by its setup (credential, wallet) says fix the setup', () => {
  assert.equal(nextStep(run(START, { event: 'outcome', kind: 'not-submitted', reason: 'setup' })), 'fix-setup');
});

test('a run stopped before submitting by the merchant (not a 402, no quote) says it cannot be paid', () => {
  assert.equal(nextStep(run(START, { event: 'outcome', kind: 'not-submitted', reason: 'merchant' })), 'cannot-pay');
});

const PREVIEW = { event: 'start', url: 'https://merchant.example/item', paying: false };

test('a preview that showed its quote says ask the user, then buy', () => {
  assert.equal(nextStep(run(PREVIEW, { event: 'outcome', kind: 'not-submitted' })), 'ask-then-buy');
});

// The lines that name a command must name one the agent can run.
const SKILL_RESUME = 'node atum-pay.mjs resume';

// status records the step a final gateway status gives; it outranks what the run saw when it ended.
test('a final status read later settles the step, whatever the run ended on', () => {
  const stuck = [START, 'submit', { event: 'payment', paymentId: '0xp' }, { event: 'outcome', kind: 'refund-available' }];
  assert.equal(nextStep(run(...stuck, { event: 'status', status: 'refunded', step: 'buy-again-ok' })), 'buy-again-ok');
  const cutOff = [START, 'submit', { event: 'payment', paymentId: '0xp' }];
  assert.equal(nextStep(run(...cutOff, { event: 'status', status: 'completed', step: 'done' })), 'done');
});

// An authorization the merchant may still use is never "nothing was taken".
test('a failure the gateway calls before any deposit, but carrying an authorization, goes to the wallet admin', () => {
  const failed = { status: 'failed', error: { retry_classification: 'RETRY_WITH_NEW_IDENTIFIER' } };
  assert.equal(statusStep(failed).step, 'buy-again-ok');
  assert.equal(statusStep({ ...failed, fulfillment_authorization: { evidence: {} } }).step, 'tell-wallet-admin');
});

// A resume after a status read can still pay (the authorization was out): its result is the later word.
test('a result or outcome recorded after a status read outranks it', () => {
  const read = [START, 'submit', { event: 'payment', paymentId: '0xp' }, { event: 'status', status: 'failed', step: 'tell-wallet-admin' }];
  assert.equal(nextStep(run(...read, { event: 'result', kind: 'held', authorizationUsed: true })), 'done');
  assert.equal(nextStep(run(...read, { event: 'outcome', kind: 'refunded' })), 'buy-again-ok');
});

test('a failure classed before any deposit that carries an authorization says so, not "after its deposit"', () => {
  const { lines } = statusStep({ status: 'failed', fulfillment_authorization: { evidence: {} }, error: { retry_classification: 'RETRY_WITH_NEW_IDENTIFIER' } });
  assert.match(lines.join(' '), /an authorization was issued that the merchant may still use/);
  assert.doesNotMatch(lines.join(' '), /after its deposit/);
});

// The purchase flow (statusOutcome, then nextStep) and a status read afterwards (statusStep) must give
// one answer for one gateway status: a failed payment's authorization is never sent by one and held by the other.
test('statusOutcome and statusStep agree on every final status they share', () => {
  const fa = { evidence: {} };
  const statuses = [
    { status: 'failed', fulfillment_authorization: fa, error: { retry_classification: 'RETRY_WITH_NEW_IDENTIFIER' } },
    { status: 'failed', fulfillment_authorization: fa, error: { retry_classification: 'RECONCILE_THEN_DECIDE' } },
    { status: 'failed', error: { retry_classification: 'RETRY_WITH_NEW_IDENTIFIER' } },
    { status: 'failed', error: { retry_classification: 'RECONCILE_THEN_DECIDE' } },
    { status: 'refunding' },
    { status: 'refund_available', fulfillment_authorization: fa },
    { status: 'refunded', fulfillment_authorization: fa },
  ];
  for (const status of statuses) {
    const outcome = statusOutcome(status, { runDir: '/r/x', resumeCommand: SKILL_RESUME });
    const flowStep = outcome.kind === 'authorized' ? 'send' : nextStep(run(START, 'submit', { event: 'outcome', kind: outcome.kind }));
    assert.equal(flowStep, statusStep(status).step, JSON.stringify(status));
  }
});

test('statusOutcome names the resume command it is given', () => {
  for (const status of [{ status: 'pending' }, { status: 'refunding' }, { status: 'failed', error: { retry_classification: 'RECONCILE_THEN_DECIDE' } }]) {
    const text = statusOutcome(status, { runDir: '/r/x', resumeCommand: SKILL_RESUME }).lines.join('\n');
    assert.match(text, /node atum-pay\.mjs resume \/r\/x/, status.status);
    assert.doesNotMatch(text, /pay-x402/, status.status);
  }
});

test('formatReceipt names the resume command it is given', () => {
  const text = formatReceipt({ result: { kind: 'unclear', reason: 'no answer' }, runDir: '/r/x', resumeCommand: SKILL_RESUME, destination: TEST_DESTINATION }).join('\n');
  assert.match(text, /node atum-pay\.mjs resume \/r\/x/);
  assert.doesNotMatch(text, /pay-x402/);
});

// status <run-dir> after the run ended: one step per public payment status.
test('statusStep maps each payment status to one step, with lines that never name a command or undefined', () => {
  const fa = { evidence: {} };
  const cases = [
    [{ status: 'pending' }, 'resume'],
    [{ status: 'pending', fulfillment_authorization: fa }, 'resume'],
    [{ status: 'finalizing', fulfillment_authorization: fa }, 'done'],
    [{ status: 'completed', fulfillment_authorization: fa }, 'done'],
    [{ status: 'failed', error: { code: 'X', retry_classification: 'RETRY_WITH_NEW_IDENTIFIER' } }, 'buy-again-ok'],
    [{ status: 'failed', error: { code: 'X', retry_classification: 'RECONCILE_THEN_DECIDE' } }, 'tell-wallet-admin'],
    [{ status: 'refunding' }, 'wait'],
    [{ status: 'refund_available', fulfillment_authorization: fa }, 'tell-wallet-admin'],
    [{ status: 'refunded', fulfillment_authorization: fa }, 'buy-again-ok'],
  ];
  for (const [status, step] of cases) {
    const out = statusStep(status);
    assert.equal(out.step, step, JSON.stringify(status));
    assert.ok(out.lines.length > 0, status.status);
    assert.doesNotMatch(out.lines.join('\n'), /undefined|pay-x402|resume /, status.status);
  }
  assert.match(statusStep({ status: 'finalizing', fulfillment_authorization: fa }).lines.join('\n'), /merchant was paid/);
  assert.match(statusStep({ status: 'completed', fulfillment_authorization: fa }).lines.join('\n'), /complete/);
});

// releaseIfNotSubmitted closes a preview that worked; recordFailure adds the error when it didn't.
test('a preview that failed says retry, not ask then buy', () => {
  assert.equal(nextStep(run(PREVIEW, { event: 'outcome', kind: 'not-submitted', error: 'the gateway refused the quote request: 500' })), 'retry-in-a-minute');
});

test('a run whose authorization was used by the merchant is done, whatever the result was called', () => {
  assert.equal(nextStep(run(START, 'submit', { event: 'payment', paymentId: '0xp' }, 'sending', { event: 'result', kind: 'unclear', authorizationUsed: true })), 'done');
});
