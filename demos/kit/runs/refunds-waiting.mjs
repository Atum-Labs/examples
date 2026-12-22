// The refunds waiting for the purchase flow's runs: which payments are refund_available, where status
// saves each one's refund signature, and the lines status prints. It reads run records and the gateway,
// never the wallet, so every wallet admin in the kit uses it the same way.
import path from 'node:path';

/**
 * The payments whose status is refund_available, each with its run dir (if it has one here) and that
 * status, which carries the refund signature. `runs` are the purchase flow's run records ({ dir, events });
 * `paymentIds` are payments made elsewhere (in the agent), checked too, each once.
 */
export async function refundsWaiting(runs, getStatus, paymentIds = []) {
  const targets = runDirs(runs);
  for (const paymentId of paymentIds) if (!targets.has(paymentId)) targets.set(paymentId, undefined);
  const waiting = [];
  const unknown = [];
  for (const [paymentId, dir] of targets) {
    let status;
    try {
      status = await getStatus(paymentId);
    } catch (err) {
      if (err.status === 404) {
        unknown.push(paymentId);
        continue;
      }
      throw new Error(`reading payment ${paymentId}: ${err.message}`);
    }
    if (status?.status === 'refund_available') waiting.push({ paymentId, dir, status });
  }
  return { waiting, unknown };
}

/**
 * The refund part of status: the lines to print and the problems, saving each waiting refund's
 * status (it carries the refund signature) through `write(file, text)`.
 */
export async function statusRefunds({ runs, getStatus, paymentIds, runsDir, gateway, write }) {
  if (!gateway) {
    // A scan that didn't run is a problem: status must not read as ok with refunds unchecked.
    const problems = paymentIds.length ? [`--payment needs GATEWAY_URL: ${paymentIds.join(', ')} ${paymentIds.length === 1 ? 'was' : 'were'} not checked`] : ['set GATEWAY_URL: refunds waiting were not checked'];
    return { lines: ['GATEWAY_URL is not set: refunds waiting were not checked'], problems };
  }
  const { waiting, unknown } = await refundsWaiting(runs, getStatus, paymentIds);
  const problems = [];
  for (const refund of waiting) {
    const { file, problem } = refundFile(refund, runsDir);
    write(file, JSON.stringify(refund.status, null, 2));
    problems.push(problem);
  }
  for (const paymentId of unknown) problems.push(`payment ${paymentId} is not known to ${gateway}: check the id`);
  return { lines: [`refunds waiting: ${waiting.length} (${runs.length} runs in ${runsDir}, ${paymentIds.length} payments given)`], problems };
}

/** Each payment of `runs` and the dir of the first run that made it. */
export function runDirs(runs) {
  const dirs = new Map();
  for (const run of runs) {
    const paymentId = run.events.find((e) => e.event === 'payment')?.paymentId;
    if (paymentId && !dirs.has(paymentId)) dirs.set(paymentId, run.dir);
  }
  return dirs;
}

/** Where status and refund-admin save a waiting refund's status, and the problem line that names it. */
export function refundFile({ paymentId, dir }, runsDir) {
  const file = dir ? path.join(dir, 'refund-available.json') : path.join(runsDir, `refund-available-${paymentId}.json`);
  return { file, problem: `payment ${paymentId} is refund_available: check its refund with node refund-admin.mjs --payment ${paymentId}, then submit it with --send (status with the refund signature saved in ${file})` };
}
