// The rules a run record answers to: what resume does with it, the one step that follows it, and
// whether it still blocks a new purchase. Pure: every rule reads the run's events and nothing else.

// A running purchase (or resume) refreshes its heartbeat every few seconds and removes it when it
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

// Outcomes after which no deposit is held: none was taken, or it came back.
const NOTHING_DEPOSITED = new Set(['not-submitted', 'refused', 'not-taken', 'refunded']);

// A nothing-deposited outcome followed by a payment id was wrong: the payment exists after all.
const overtakenByPayment = (events, at) => NOTHING_DEPOSITED.has(events[at].kind) && events.slice(at + 1).some((e) => e.event === 'payment');

/**
 * The one step the agent takes after a run, read from the run's record (never from the exit code or
 * the printed text, which can't tell a failure before the deposit from one after it).
 */
export function nextStep(events) {
  // A final status read from the gateway after the run ended (the skill's status records only those)
  // is the latest word on the payment, unless a resume recorded a result or outcome after it.
  const readAt = events.findLastIndex((e) => e.event === 'status');
  if (readAt !== -1 && !events.slice(readAt + 1).some((e) => e.event === 'result' || e.event === 'outcome')) return events[readAt].step;
  if (events.some((e) => e.event === 'result' && (e.kind === 'paid' || e.authorizationUsed === true))) return 'done';
  // Only what happened after the last submit counts: an outcome written before it was overtaken.
  const lastSubmit = events.findLastIndex((e) => e.event === 'submit');
  const after = events.slice(lastSubmit + 1);
  const lastAt = after.findLastIndex((e) => e.event === 'outcome');
  const last = lastAt === -1 || overtakenByPayment(after, lastAt) ? undefined : after[lastAt];
  const outcome = last?.kind;
  // After a submit a deposit may exist, so a setup error there stays open: fix it, then resume.
  if ((outcome === 'not-submitted' || outcome === 'error') && last.reason === 'setup') return 'fix-setup';
  if (outcome === 'refund-available' || outcome === 'failed') return 'tell-wallet-admin';
  if ((outcome === 'refused' && lastSubmit === -1) || (outcome === 'not-submitted' && last.reason === 'merchant')) return 'cannot-pay';
  if (!events.find((e) => e.event === 'start')?.paying) return last?.error ? 'retry-in-a-minute' : 'ask-then-buy';
  if (NOTHING_DEPOSITED.has(outcome)) return 'buy-again-ok';
  if (outcome === 'refunding') return 'wait';
  if (events.some((e) => e.event === 'result' && e.kind === 'held') && !sentBefore(events)) return 'wait';
  return 'resume';
}

// Before a run is prepared it has no deadline of its own: it counts as live this long from its start.
const UNPREPARED_WINDOW_MS = 15 * 60_000;
// After the fulfillment deadline the authorization can't be used. The deadline is judged on the
// merchant chain's time and compared here with the local clock, so the slack covers a sandbox clock
// that runs fast.
const DEADLINE_SLACK_MS = 5 * 60_000;
const FINAL_OUTCOMES = new Set(['refused', 'not-submitted', 'not-taken', 'refunded', 'refund-available']);

// The event a merchant adapter records right before the authorization goes to the merchant.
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
    if (e.event === 'outcome') return FINAL_OUTCOMES.has(e.kind) && !overtakenByPayment(events, i);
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
