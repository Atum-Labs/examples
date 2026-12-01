#!/usr/bin/env node
// atum-pay: the one command the agent skill runs. It reads its config from config.json next to it,
// pays through pay-x402 with the Privy signer, and ends every outcome with one `next:` line that
// says what the agent does next.
//
//   node atum-pay.mjs balance              the wallet's funds and allowance
//   node atum-pay.mjs preview <url>        the quote: what you pay, what the merchant gets, the fee
//   node atum-pay.mjs buy <url>            pay the merchant (needs PRIVY_AUTHORIZATION)
//   node atum-pay.mjs resume <run-dir>     continue a purchase that was cut off; never pays twice
//   node atum-pay.mjs status <run-dir>     where a purchase stands
//
// Demo code: built for the agent payment demo, not a supported client.
import { readFileSync, existsSync, appendFileSync, mkdirSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { getAddress } from 'ethers';
import { config, pay, resume, assertSameConfig, recordEvent, readRuns, readRunEvents, gatewayClient } from './pay-x402.mjs';
import { nextStep, statusStep, cleanLine } from './pay-core.mjs';
import { readWallet, walletReport, jsonRpc } from './wallet-admin.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// The authorization-capable fulfillment proxy on EVM mainnets. A typo here costs a deposit (the
// gateway accepts a proxy that can't authorize), so the config must name exactly this one.
export const FULFILLMENT_PROXY = '0x1FaF7640110Fb09BaD288dBEf5B4f676b0eC1932';

// The hosts plain http is allowed on, as privy-signer allows them.
const LOOPBACK = new Set(['127.0.0.1', 'localhost']);

/** Whether `value` is an https URL, or plain http on this machine (the tests' stubs). */
export function httpsOrLoopback(value) {
  try {
    const url = new URL(String(value));
    return url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK.has(url.hostname));
  } catch {
    return false;
  }
}

/**
 * What is wrong with config.json's settings, empty when nothing is. Everything atum-pay needs from
 * config.json is checked here, before any call: a value that failed later would surface mid-purchase
 * as a step that loops. `skillDir` is where the skill is installed; the runs dir must be outside it.
 */
export function settingsProblems(settings, { skillDir = HERE } = {}) {
  if (settings === null || typeof settings !== 'object' || Array.isArray(settings)) return ['config.json must hold an object of settings'];
  const problems = [];
  let proxy;
  try {
    proxy = getAddress(String(settings.FULFILLMENT_PROXY));
  } catch {
    proxy = undefined;
  }
  if (proxy !== FULFILLMENT_PROXY) problems.push(`FULFILLMENT_PROXY in config.json is ${settings.FULFILLMENT_PROXY}, not ${FULFILLMENT_PROXY}`);
  if (!httpsOrLoopback(settings.GATEWAY_URL)) problems.push(`GATEWAY_URL in config.json must be an https URL, not ${settings.GATEWAY_URL ?? 'unset'}`);
  try {
    getAddress(String(settings.PAYER_ADDRESS));
  } catch {
    problems.push(`PAYER_ADDRESS in config.json is not an address: ${settings.PAYER_ADDRESS ?? 'unset'}`);
  }
  // Optional URLs, checked when set: a bad one would only fail mid-purchase.
  if (settings.PRIVY_API_URL !== undefined && !httpsOrLoopback(settings.PRIVY_API_URL)) {
    problems.push(`PRIVY_API_URL in config.json must be an https URL, not ${settings.PRIVY_API_URL}`);
  }
  if (settings.ARBITRUM_RPC_URL !== undefined && !httpsOrLoopback(settings.ARBITRUM_RPC_URL)) {
    problems.push(`ARBITRUM_RPC_URL in config.json must be an https URL, not ${settings.ARBITRUM_RPC_URL}`);
  }
  if (settings.BASE_RPC_URLS !== undefined && !String(settings.BASE_RPC_URLS).split(',').every(httpsOrLoopback)) {
    problems.push(`BASE_RPC_URLS in config.json must be https URLs separated by commas, not ${settings.BASE_RPC_URLS}`);
  }
  for (const key of ['PRIVY_APP_ID', 'PRIVY_WALLET_ID']) {
    if (typeof settings[key] !== 'string' || !settings[key]) problems.push(`${key} in config.json is not set`);
  }
  const runs = String(settings.PAY_X402_RUNS ?? '');
  if (!path.isAbsolute(runs) || !path.relative(skillDir, runs).startsWith('..')) {
    problems.push(`PAY_X402_RUNS in config.json must be an absolute path outside ${skillDir}, not ${runs || 'unset'}`);
  }
  return problems;
}

// The keys pay-x402, wallet-admin and the Privy signer read from their config, which atum-pay fills
// from config.json alone.
const CONFIG_KEYS = [
  'GATEWAY_URL', 'FULFILLMENT_PROXY', 'PAYER_ADDRESS', 'PAY_X402_RUNS', 'BASE_RPC_URLS', 'ARBITRUM_RPC_URL',
  'SOURCE_ASSET', 'SOURCE_LABEL', 'PRIVY_APP_ID', 'PRIVY_WALLET_ID', 'PRIVY_API_URL', 'PAYER_KEY_FILE',
];
// The keys the client package reads from the environment on the signing path.
const NEVER_SET = ['_PR_LD_SIGNING_CONTEXTS_DIR', '_LD_SIGNING_CONTEXTS_DIR', '_LD_DATA_INTEGRITY_CONTEXTS_DIR'];

/** The environment values that would change what config.json says, empty when there are none. */
export function envProblems(env, settings) {
  const same = (key, a, b) => (key === 'FULFILLMENT_PROXY' || key === 'PAYER_ADDRESS' ? String(a).toLowerCase() === String(b).toLowerCase() : a === b);
  const problems = [];
  for (const key of CONFIG_KEYS) {
    if (env[key] !== undefined && !same(key, env[key], settings[key])) problems.push(`${key} is set in the environment to something other than config.json says: unset it`);
  }
  for (const key of NEVER_SET) if (env[key] !== undefined) problems.push(`${key} is set in the environment: unset it`);
  return problems;
}

/**
 * What is wrong with the Privy credential buy signs with: it must be a surrogate the agent fetched
 * for this run. The real `Basic ...` value is the secret itself and never belongs in the agent's
 * environment.
 */
export function surrogateProblem(value) {
  if (!value) return 'PRIVY_AUTHORIZATION is not set: fetch a fresh surrogate for the Privy credential into PRIVY_AUTHORIZATION for this command';
  if (/^\s*basic\s/i.test(value)) return 'PRIVY_AUTHORIZATION holds the real credential, not a surrogate: fetch a fresh surrogate for the Privy credential into PRIVY_AUTHORIZATION instead';
  return undefined;
}

// What the agent runs to continue a purchase; every line pay-x402 prints names it.
const RESUME = 'node atum-pay.mjs resume';

/**
 * The step for a thrown error, by whose problem it was. For buy and preview it came before any run
 * existed, so nothing was deposited; for resume and status a run exists and its deposit may be
 * out, so an unknown error only says to try again.
 */
function stepForThrow(err, command) {
  const known = { setup: 'fix-setup', merchant: 'cannot-pay', busy: 'retry-in-a-minute', 'wallet-admin': 'tell-wallet-admin' }[err.reason];
  return known ?? (command === 'buy' || command === 'preview' ? 'buy-again-ok' : 'retry-in-a-minute');
}

// Every step a `next:` line can name; SKILL.md says what the agent does for each.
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

/**
 * balance: the wallet's funds and allowance, every purchase left unfinished, and the one thing to do
 * first: a run that may still move money, then a wallet-admin case nobody has read yet, then the
 * wallet's own problems, then a wallet-admin case already reported (read again, to see it settled).
 */
async function balance(settings, out) {
  const rpcUrl = settings.ARBITRUM_RPC_URL ?? 'https://arb1.arbitrum.io/rpc';
  const report = walletReport(await readWallet((method, params) => jsonRpc(rpcUrl, method, params), settings.PAYER_ADDRESS));
  out(`wallet ${settings.PAYER_ADDRESS} on Arbitrum`);
  for (const line of report.lines) out(line);
  for (const problem of report.problems) out(`problem: ${problem}`);
  const unfinished = unfinishedPayments(settings.PAY_X402_RUNS);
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

// The steps a gateway status gives once nothing more will happen without a person or a new purchase.
const FINAL_STATUS_STEPS = ['done', 'buy-again-ok', 'tell-wallet-admin'];

/** status <run-dir>: the gateway's word on the run's payment, or the run's own record without one. */
async function status(runDir, cfg, out) {
  const events = readRunEvents(runDir);
  assertSameConfig(events, cfg);
  const paymentId = events.find((e) => e.event === 'payment')?.paymentId;
  if (!paymentId) {
    out('this run has no payment id');
    out(nextLine(runDir));
    return 0;
  }
  const answer = await gatewayClient(cfg).payments.getPaymentStatus({ paymentId });
  const { step, lines } = statusStep(answer);
  // A final answer settles the run for balance and later reads; one still moving is not recorded.
  if (FINAL_STATUS_STEPS.includes(step)) recordEvent(runDir, 'status', { status: answer.status, step });
  out(`payment ${paymentId}`);
  for (const line of lines) out(line);
  // pay-send saves the merchant's answer as it arrives; a buy cut off before that never printed it.
  if (step === 'done' && !existsSync(path.join(runDir, 'retry-answer.json'))) {
    out("the merchant's response wasn't saved in this run: fetching the URL again pays again");
  }
  out(stepLine(step, { runDir, paymentId }));
  return 0;
}

/** Why `dir` is not a run atum-pay may continue or read: it must be a run in the runs dir. */
export function runDirProblem(dir, runsDir) {
  const resolved = path.resolve(String(dir ?? ''));
  if (path.dirname(resolved) !== path.resolve(runsDir) || !existsSync(path.join(resolved, 'merchant.json'))) {
    return `${dir ?? '(none)'} is not a run in ${runsDir}: use the run dir a buy printed`;
  }
  return undefined;
}

/** config.json's settings, or why it can't be read. */
function readSettings(configPath) {
  try {
    return { settings: JSON.parse(readFileSync(configPath, 'utf8')) };
  } catch (err) {
    return { unreadable: `${configPath} can't be read (${err.code ?? err.message}): re-run the install message` };
  }
}

/**
 * Runs one command; returns the exit code. `out` prints a line. Each invocation is logged to
 * atum-pay.log in the runs dir with the `next:` line it ended on, once config.json is valid.
 */
export async function main(argv, { env = process.env, configPath = path.join(HERE, 'config.json'), out = console.log } = {}) {
  const { settings, unreadable } = readSettings(configPath);
  let next;
  const code = await runCommand(argv, { env, settings, unreadable, out: (line) => {
    if (String(line).startsWith('next: ')) next = line;
    out(line);
  } });
  if (!unreadable && !settingsProblems(settings).length) logInvocation(settings.PAY_X402_RUNS, { command: argv[0], target: argv[1], next, code });
  return code;
}

/** Appends one line to the runs dir's atum-pay.log. */
function logInvocation(runsDir, entry) {
  try {
    mkdirSync(runsDir, { recursive: true });
    appendFileSync(path.join(runsDir, 'atum-pay.log'), `${JSON.stringify({ t: new Date().toISOString(), ...entry })}\n`);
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
  const problems = settingsProblems(settings);
  // The environment is compared with config.json's values, so only once those are sound.
  if (!problems.length) problems.push(...envProblems(env, settings));
  if (!problems.length && (command === 'resume' || command === 'status')) {
    const problem = runDirProblem(target, settings.PAY_X402_RUNS);
    if (problem) problems.push(problem);
  }
  if (command === 'buy') {
    const problem = surrogateProblem(env.PRIVY_AUTHORIZATION);
    if (problem) problems.push(problem);
  }
  if (problems.length) {
    for (const problem of problems) out(problem);
    out(stepLine('fix-setup'));
    return 2;
  }

  let result;
  try {
    // pay-x402's config, from config.json alone; buy adds the surrogate it signs with.
    const cfg = { ...config({ ...settings, ...(command === 'buy' ? { PRIVY_AUTHORIZATION: env.PRIVY_AUTHORIZATION } : {}) }), resumeCommand: RESUME };
    if (command === 'preview' || command === 'buy') result = await pay(target, { signerKind: 'privy', preview: command === 'preview', anyUrl: true }, cfg);
    else if (command === 'resume') result = await resume(target, cfg);
    else if (command === 'status') return await status(target, cfg, out);
    else if (command === 'balance') return await balance(settings, out);
    else {
      out('usage: node atum-pay.mjs balance | preview <url> | buy <url> | resume <run-dir> | status <run-dir>');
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
    out(stepLine(stepForThrow(err, command), { runDir: err.runDir }));
    return 2;
  }
}

// import.meta.url has its symlinks resolved and process.argv[1] doesn't: compare the real paths.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = await main(process.argv.slice(2));
}
