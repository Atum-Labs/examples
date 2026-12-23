// The one command an agent skill runs, for any stack: it reads its settings from a config file next to
// it, pays through the purchase flow, and ends every outcome with one `next:` line that says what the
// agent does next. The skill's instructions (a SKILL.md or the like) say what the agent does for each step.
//
//   <command> balance              the wallet's funds, and every purchase left unfinished
//   <command> preview <url>        the quote: what you pay, what the merchant gets, the fee
//   <command> buy <url>            pay the merchant
//   <command> resume <run-dir>     continue a purchase that was cut off; never pays twice
//   <command> status <run-dir>     where a purchase stands
import { readFileSync, existsSync, appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { readRuns, readRunEvents, recordEvent } from '../runs/run-record.mjs';
import { nextStep } from '../runs/run-rules.mjs';
import { pay, resume, assertSameConfig } from '../atum/purchase.mjs';
import { gatewayClient, statusStep } from '../atum/atum-gateway.mjs';
import { cleanLine } from '../text.mjs';

// Every step a `next:` line can name; the skill's instructions say what the agent does for each.
export const STEPS = ['done', 'ask-then-buy', 'buy-again-ok', 'resume', 'wait', 'status', 'retry-in-a-minute', 'cannot-pay', 'fix-setup', 'tell-wallet-admin'];
export const COMMANDS = ['balance', 'preview', 'buy', 'resume', 'status'];

/**
 * The `next:` line for a step, the only place one is written: the step, and what it needs (resume,
 * wait and status take the run dir; tell-wallet-admin the payment id, or the run dir without one).
 */
export function stepLine(step, { runDir, paymentId } = {}) {
  if (!STEPS.includes(step)) throw new Error(`no guidance for step ${step}`);
  if (step === 'resume' || step === 'wait' || step === 'status') {
    if (!runDir) throw new Error(`next: ${step} needs a run dir`);
    return `next: ${step} ${runDir}`;
  }
  if (step === 'tell-wallet-admin') {
    if (!paymentId && !runDir) throw new Error('next: tell-wallet-admin needs a payment id or a run dir');
    return `next: tell-wallet-admin ${paymentId ?? runDir}`;
  }
  return `next: ${step}`;
}

/**
 * The step for a thrown error, by whose problem it was. For buy and preview it came before any run
 * existed, so nothing was deposited; for resume and status a run exists and its deposit may be
 * out, so an unknown error only says to try again.
 */
function stepForThrow(err, command) {
  // A host the agent's sandbox may not reach doesn't answer a retry either. Before a payment exists
  // nothing is at stake, so balance and preview hand it to the user instead of looping.
  if (isUnreachable(err) && (command === 'balance' || command === 'preview')) return 'fix-setup';
  const known = { setup: 'fix-setup', merchant: 'cannot-pay', busy: 'retry-in-a-minute', 'wallet-admin': 'tell-wallet-admin' }[err.reason];
  return known ?? (command === 'buy' || command === 'preview' ? 'buy-again-ok' : 'retry-in-a-minute');
}

const NETWORK_CODES = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET']);

/** Whether a thrown error is a request that never reached its host. */
export function isUnreachable(err) {
  return Boolean(err?.unreachable) || err?.message === 'fetch failed' || NETWORK_CODES.has(err?.cause?.code);
}

const paymentIdOf = (events) => events.find((e) => e.event === 'payment')?.paymentId;

/** The `next:` line for a run, from its record. */
function nextLine(runDir) {
  const events = readRunEvents(runDir);
  return stepLine(nextStep(events), { runDir, paymentId: paymentIdOf(events) });
}

/**
 * The runs that submitted a payment (a deposit may be out from then on) and haven't reached a final
 * outcome, oldest first, each with the step it needs.
 */
function unfinishedPayments(runsDir) {
  return readRuns(runsDir)
    .filter(({ events }) => events.some((e) => e.event === 'submit'))
    .map((run) => ({ ...run, step: nextStep(run.events), checked: run.events.some((e) => e.event === 'status') }))
    .filter(({ step }) => ['resume', 'wait', 'tell-wallet-admin'].includes(step))
    .sort((a, b) => Date.parse(a.events[0].t) - Date.parse(b.events[0].t));
}

// The steps a gateway status gives once nothing more will happen without a person or a new purchase.
const FINAL_STATUS_STEPS = ['done', 'buy-again-ok', 'tell-wallet-admin'];

/** Why `dir` is not a run the skill may continue or read: it must be a run in the runs dir. */
export function runDirProblem(dir, runsDir) {
  const resolved = path.resolve(String(dir ?? ''));
  if (path.dirname(resolved) !== path.resolve(runsDir) || !existsSync(path.join(resolved, 'merchant.json'))) {
    return `${dir ?? '(none)'} is not a run in ${runsDir}: use the run dir a buy printed`;
  }
  return undefined;
}

/**
 * The skill command for one stack. `stack` says everything that differs between stacks:
 *   name                          the skill's name, which its log in the runs dir is named for
 *   command                       the command as the agent runs it, for the usage line
 *   resumeCommand                 what the agent runs to continue a purchase; every line the purchase prints names it
 *   configPath                    where the settings file is by default
 *   settingsProblems(settings)    what is wrong with the settings, empty when nothing is; checked before any call
 *   envProblems(env, settings)    environment values that would override the settings
 *   buyProblems(env)              what a buy additionally needs from the environment (a credential, say)
 *   runsDir(settings)             where the run records are
 *   purchaseConfig(settings, env, command)  the purchase flow's cfg (atum/purchase.mjs)
 *   walletReport(settings)        async { heading, lines, problems }: the wallet as balance shows it
 *   hosts(settings)               optional: the hosts the skill reaches, named when a request doesn't get through
 *   extraCommands                 optional: { name: async (settings, out) => exit code }, commands of the stack's own
 *                                 (the install's, say), run once the settings are checked; each prints its own next: line
 */
export function skillCommand(stack) {
  /**
   * balance: the wallet's funds, every purchase left unfinished, and the one thing to do first: a run
   * that may still move money, then a wallet-admin case nobody has read yet, then the wallet's own
   * problems, then a wallet-admin case already reported (read again, to see it settled).
   */
  async function balance(settings, out) {
    const report = await stack.walletReport(settings);
    out(report.heading);
    for (const line of report.lines) out(line);
    for (const problem of report.problems) out(`problem: ${problem}`);
    const unfinished = unfinishedPayments(stack.runsDir(settings));
    for (const { dir } of unfinished) out(`unfinished: ${dir}`);
    const newest = (match) => unfinished.filter(match).at(-1);
    const moving = newest(({ step }) => step === 'resume' || step === 'wait');
    const unread = newest(({ step, checked }) => step === 'tell-wallet-admin' && !checked);
    const reported = newest(({ step, checked }) => step === 'tell-wallet-admin' && checked);
    if (moving ?? unread) out(stepLine('status', { runDir: (moving ?? unread).dir }));
    else if (report.problems.length) out(stepLine('fix-setup'));
    // Read again: once the wallet admin settles it, status records that and it drops off this list.
    else if (reported) out(stepLine('status', { runDir: reported.dir }));
    else out(stepLine('done'));
    return report.problems.length ? 1 : 0;
  }

  /** status <run-dir>: the gateway's word on the run's payment, or the run's own record without one. */
  async function status(runDir, cfg, out) {
    const events = readRunEvents(runDir);
    assertSameConfig(events, cfg);
    const paymentId = paymentIdOf(events);
    if (!paymentId) {
      out('this run has no payment id');
      out(nextLine(runDir));
      return 0;
    }
    const answer = await gatewayClient(cfg).payments.getPaymentStatus({ paymentId });
    const { step, lines } = statusStep(answer, { merchantChain: cfg.merchant.destination.chainName });
    // A final answer settles the run for balance and later reads; one still moving is not recorded.
    if (FINAL_STATUS_STEPS.includes(step)) recordEvent(runDir, 'status', { status: answer.status, step });
    out(`payment ${paymentId}`);
    for (const line of lines) out(line);
    // The merchant adapter saves the merchant's answer as it arrives; a buy cut off before that never printed it.
    if (step === 'done' && !existsSync(path.join(runDir, 'retry-answer.json'))) {
      out("the merchant's response wasn't saved in this run: fetching the URL again pays again");
    }
    out(stepLine(step, { runDir, paymentId }));
    return 0;
  }

  /** The settings, or why the file can't be read. */
  function readSettings(configPath) {
    try {
      return { settings: JSON.parse(readFileSync(configPath, 'utf8')) };
    } catch (err) {
      return { unreadable: `${configPath} can't be read (${err.code ?? err.message}): re-run the install message` };
    }
  }

  /** Appends one line to the runs dir's log of invocations. */
  function logInvocation(runsDir, entry) {
    try {
      mkdirSync(runsDir, { recursive: true });
      appendFileSync(path.join(runsDir, `${stack.name}.log`), `${JSON.stringify({ t: new Date().toISOString(), ...entry })}\n`);
    } catch {
      // A runs dir it can't write: the printed lines are all there is.
    }
  }

  async function runCommand(argv, { env, settings, unreadable, out }) {
    if (unreadable) {
      out(unreadable);
      out(stepLine('fix-setup'));
      return 2;
    }
    const [command, target] = argv;
    const problems = stack.settingsProblems(settings);
    // The environment is compared with the settings' values, so only once those are sound.
    if (!problems.length) problems.push(...stack.envProblems(env, settings));
    if (!problems.length && (command === 'resume' || command === 'status')) {
      const problem = runDirProblem(target, stack.runsDir(settings));
      if (problem) problems.push(problem);
    }
    if (command === 'buy') problems.push(...stack.buyProblems(env));
    if (problems.length) {
      for (const problem of problems) out(problem);
      out(stepLine('fix-setup'));
      return 2;
    }

    const extra = stack.extraCommands && Object.hasOwn(stack.extraCommands, command) ? stack.extraCommands[command] : undefined;
    if (extra) {
      try {
        return await extra(settings, out);
      } catch (err) {
        out(cleanLine(err.message, 600));
        out(stepLine('fix-setup'));
        return 2;
      }
    }

    let result;
    try {
      const cfg = { ...stack.purchaseConfig(settings, env, command), resumeCommand: stack.resumeCommand };
      if (command === 'preview' || command === 'buy') result = await pay(target, { preview: command === 'preview', anyUrl: true }, cfg);
      else if (command === 'resume') result = await resume(target, cfg);
      else if (command === 'status') return await status(target, cfg, out);
      else if (command === 'balance') return await balance(settings, out);
      else {
        out(`usage: ${stack.command} ${['balance', 'preview <url>', 'buy <url>', 'resume <run-dir>', 'status <run-dir>', ...Object.keys(stack.extraCommands ?? {})].join(' | ')}`);
        out(stepLine('fix-setup'));
        return 2;
      }
      // Refused for an earlier purchase that could still pay: continue that one. Its own record may hold
      // a step about itself (done, say) that is no answer for this buy. Read inside the try: a record
      // that can't be read still ends on a next: line.
      out(result.earlier ? stepLine('resume', { runDir: result.runDir }) : nextLine(result.runDir));
      return result.code;
    } catch (err) {
      out(cleanLine(err.message, 600));
      if (isUnreachable(err) && !err.unreachable && stack.hosts) out(`a request didn't reach its host: allow network access to ${stack.hosts(settings).join(', ')} and the merchant's host`);
      out(stepLine(stepForThrow(err, command), { runDir: err.runDir }));
      return 2;
    }
  }

  /**
   * Runs one command; returns the exit code. `out` prints a line. Each invocation is logged in the runs
   * dir with the `next:` line it ended on, once the settings are valid.
   */
  async function main(argv, { env = process.env, configPath = stack.configPath, out = console.log } = {}) {
    const { settings, unreadable } = readSettings(configPath);
    let next;
    const code = await runCommand(argv, { env, settings, unreadable, out: (line) => {
      if (String(line).startsWith('next: ')) next = line;
      out(line);
    } });
    if (!unreadable && !stack.settingsProblems(settings).length) logInvocation(stack.runsDir(settings), { command: argv[0], target: argv[1], next, code });
    return code;
  }

  return { main };
}
