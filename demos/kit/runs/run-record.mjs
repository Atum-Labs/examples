// Run records: one directory per purchase, with events.jsonl as its record, the locks that keep two
// purchases (or a purchase and a resume) from acting at once, and the heartbeat that says a process
// is still driving it. Nothing here knows the merchant's protocol or the wallet.
import { readFileSync, writeFileSync, appendFileSync, mkdirSync, mkdtempSync, existsSync, readdirSync, openSync, closeSync, statSync, rmSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { cleanLine, formatStep } from '../text.mjs';
import { unfinishedRun, HEARTBEAT_STALE_MS, SENDING_EVENT } from './run-rules.mjs';

/**
 * A refusal to start or go on, as opposed to a failure. `reason` says whose problem it is: 'setup'
 * (config, credential, wallet), 'merchant' (the URL can't be paid as asked), 'busy' (another claim
 * holds the lock) or 'wallet-admin' (a run record a person has to look at); none for anything else.
 */
export class UsageError extends Error {
  constructor(message, reason, runDir) {
    super(message);
    this.reason = reason;
    // The run a 'wallet-admin' refusal is about, for the person who looks at it.
    this.runDir = runDir;
  }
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
export function withRunLock(run, fn) {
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

/** The run record in `dir`, to read and write. */
export function openRun(dir) {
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
    /**
     * Saves `data` as `name` unless `keepSaved` says the file already there must stay, and returns
     * whether it saved. The check and the write happen under the run's lock: two processes may write it.
     */
    async saveUnless(name, data, keepSaved) {
      return withRunLock(this, () => {
        let saved;
        try {
          saved = this.has(name) ? this.read(name) : undefined;
        } catch {
          // Unreadable: nothing worth keeping.
        }
        if (saved !== undefined && keepSaved(saved)) return false;
        this.save(name, data);
        return true;
      });
    },
    /** The process driving this run (set by takeRun), written into its heartbeat. */
    driver: undefined,
    beat() {
      writeFileSync(file('heartbeat'), this.driver ?? '');
    },
    /** Whether the heartbeat is this driver's, or there is none. */
    ownsBeat() {
      return !existsSync(file('heartbeat')) || readFileSync(file('heartbeat'), 'utf8') === (this.driver ?? '');
    },
    stopBeat() {
      if (this.ownsBeat()) rmSync(file('heartbeat'), { force: true });
    },
    /**
     * Records that the payment is going to the merchant, but only while this process still drives the
     * run: one that stalled while a resume took over must not send beside it.
     */
    async markSending(data) {
      return withRunLock(this, () => {
        const drivers = this.events().filter((e) => e.event === 'driver');
        if (this.driver && drivers.at(-1)?.driver !== this.driver) {
          throw new UsageError("another process took this run over; let it finish, don't pay again", 'taken-over', dir);
        }
        this.event(SENDING_EVENT, data);
      });
    },
    lastBeatMs() {
      return existsSync(file('heartbeat')) ? statSync(file('heartbeat')).mtimeMs : undefined;
    },
    step(text, chain, tx, emoji) {
      console.log(formatStep({ elapsedMs: Date.now() - started, text, chain, tx, emoji }));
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
      // A process that stalled while another took the run over stops beating for it.
      if (run.ownsBeat()) run.beat();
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

/**
 * Drives a claimed run with a heartbeat and returns { code, runDir }. It never throws: once a run is
 * claimed a deposit may be out, and a throw would reach the caller as an error from before any run.
 * That holds when recording the failure or cleaning up fails too (a full disk, a read-only runs dir).
 * With `release`, a run that stopped before submitting releases the one-purchase guard.
 */
export async function driveRun(run, heartbeatMs, body, { release = false } = {}) {
  let stopBeating = () => {};
  try {
    if (!run.driver && !(await takeRun(run))) throw new UsageError("that run is being driven by another process; let it finish, don't pay again", 'taken-over', run.dir);
    stopBeating = startHeartbeat(run, heartbeatMs);
    return { code: await body(), runDir: run.dir };
  } catch (err) {
    // The run is another process's now: this one leaves its record alone.
    if (err.reason === 'taken-over') {
      console.error(err.message);
      return { code: 1, runDir: run.dir };
    }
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
 * Makes this process the run's driver, unless another one's heartbeat is fresh; returns whether it
 * did. The check and the claim happen under the run's lock, so two resumes at once can't both drive.
 */
export async function takeRun(run, driver = randomUUID()) {
  return withRunLock(run, () => {
    const beat = run.lastBeatMs();
    if (beat !== undefined && Date.now() - beat <= HEARTBEAT_STALE_MS) return false;
    run.driver = driver;
    run.event('driver', { driver });
    run.beat();
    return true;
  });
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
 * Records a failure that ended a run and prints it; returns the exit code. Before the submit nothing
 * was deposited (the reason says whose problem it was); after it the run stays open to resume.
 */
export function recordFailure(run, err) {
  // Printed first, so a record that can't be written doesn't swallow it. One line: the text can come
  // from the wallet or the gateway.
  const text = cleanLine(err.message, 600);
  console.error(err instanceof UsageError ? text : `error: ${text}`);
  try {
    const submitted = run.events().some((e) => e.event === 'submit');
    if (submitted) run.event('outcome', { kind: 'error', reason: err.reason, error: text });
    else run.event('outcome', { kind: 'not-submitted', reason: err.reason, error: text });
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
