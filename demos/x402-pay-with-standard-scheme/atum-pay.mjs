#!/usr/bin/env node
// atum-pay: the one command the Muse skill runs. It reads its config from config.json next to it, pays
// with the demo's Privy wallet, and ends every outcome with one `next:` line that says what the agent
// does next. The command itself is the kit's (kit/agent/skill-command.mjs); this file is what Muse and
// Privy need from it: the settings, the credential the agent fetches per buy, and the wallet's balance.
//
//   node atum-pay.mjs balance              the wallet's funds and allowance
//   node atum-pay.mjs preview <url>        the quote: what you pay, what the merchant gets, the fee
//   node atum-pay.mjs buy <url>            pay the merchant (needs PRIVY_AUTHORIZATION)
//   node atum-pay.mjs resume <run-dir>     continue a purchase that was cut off; never pays twice
//   node atum-pay.mjs status <run-dir>     where a purchase stands
//   node atum-pay.mjs agent-key            makes the agent's key in PRIVY_KEYS_DIR if there is none (the install
//                                          runs it), and prints its public key for the wallet admin; never replaces it
//
// Demo code: built for the agent payment demo, not a supported client.
import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { getAddress } from 'ethers';
import { skillCommand, stepLine, STEPS, COMMANDS as KIT_COMMANDS, runDirProblem } from '../kit/agent/skill-command.mjs';
import { httpsOrLoopback } from '../kit/text.mjs';
import { privyWallet } from '../kit/wallets/privy/privy-wallet.mjs';
import { KEY_FILES, ensureKeyFile, readKeyFile } from '../kit/wallets/privy/privy-auth.mjs';
import { FULFILLMENT_PROXY, SOURCE, DESTINATION, purchaseConfig, walletAdmin } from './stack.mjs';

export { stepLine, STEPS, runDirProblem, httpsOrLoopback, FULFILLMENT_PROXY };

const HERE = path.dirname(fileURLToPath(import.meta.url));

/**
 * What is wrong with config.json's settings, empty when nothing is. Everything atum-pay needs from
 * config.json is checked here, before any call: a value that failed later would surface mid-purchase
 * as a step that loops. `skillDir` is where the skill is installed; the runs dir and the keys dir must be
 * outside it, so a re-install keeps them.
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
  for (const key of ['PAY_X402_RUNS', 'PRIVY_KEYS_DIR']) {
    const dir = String(settings[key] ?? '');
    if (!path.isAbsolute(dir) || !path.relative(skillDir, dir).startsWith('..')) {
      problems.push(`${key} in config.json must be an absolute path outside ${skillDir}, not ${dir || 'unset'}`);
    }
  }
  return problems;
}

/** The hosts atum-pay reaches with `settings`, besides the merchant: the agent's sandbox must allow each. */
export function hosts(settings) {
  const urls = [
    settings.GATEWAY_URL,
    settings.PRIVY_API_URL ?? 'https://api.privy.io',
    settings.ARBITRUM_RPC_URL ?? SOURCE.defaultRpc,
    ...(settings.BASE_RPC_URLS ? String(settings.BASE_RPC_URLS).split(',') : DESTINATION.defaultRpcs),
  ];
  return [...new Set(urls.filter(httpsOrLoopback).map((url) => new URL(url).host))];
}

// The keys the purchase flow, wallet-admin and the Privy signer read from their config, which atum-pay
// fills from config.json alone.
const CONFIG_KEYS = [
  'GATEWAY_URL', 'FULFILLMENT_PROXY', 'PAYER_ADDRESS', 'PAY_X402_RUNS', 'BASE_RPC_URLS', 'ARBITRUM_RPC_URL',
  'SOURCE_ASSET', 'SOURCE_LABEL', 'PRIVY_APP_ID', 'PRIVY_WALLET_ID', 'PRIVY_API_URL', 'PAYER_KEY_FILE', 'PRIVY_KEYS_DIR',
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

const GIVE_PUBLIC_KEY = "give the wallet admin only the agent's public key: wallet-admin setup takes it as PRIVY_AGENT_PUBLIC_KEY";

/**
 * agent-key: the agent's key in PRIVY_KEYS_DIR, made here in the agent's sandbox so its private key never
 * leaves it. A key already there is kept: Privy knows it, and a new one would need setup again.
 */
function agentKey(settings, out) {
  const agent = ensureKeyFile(settings.PRIVY_KEYS_DIR, 'agent');
  out(`the agent's key: ${agent.file} (${agent.made ? 'made now' : 'already there, kept'})`);
  out(`the agent's public key: ${agent.publicKey}`);
  out(GIVE_PUBLIC_KEY);
  out(stepLine('done'));
  return 0;
}

/** The agent's public key as balance shows it, or the problem when there is no key to sign with. */
function agentKeyReport(settings) {
  const file = path.join(settings.PRIVY_KEYS_DIR, KEY_FILES.agent);
  if (!existsSync(file)) return { problems: [`there is no agent key (${file}): run node atum-pay.mjs agent-key, then ${GIVE_PUBLIC_KEY}`] };
  try {
    return { lines: [`the agent's public key: ${readKeyFile(file).publicKey}`] };
  } catch (err) {
    return { problems: [err.message] };
  }
}

const EXTRA_COMMANDS = { 'agent-key': async (settings, out) => agentKey(settings, out) };
/** Every command atum-pay runs: the kit's, and agent-key. */
export const COMMANDS = [...KIT_COMMANDS, ...Object.keys(EXTRA_COMMANDS)];

export const { main } = skillCommand({
  name: 'atum-pay',
  command: 'node atum-pay.mjs',
  // What the agent runs to continue a purchase; every line the purchase prints names it.
  resumeCommand: 'node atum-pay.mjs resume',
  configPath: path.join(HERE, 'config.json'),
  settingsProblems: (settings) => settingsProblems(settings),
  envProblems,
  buyProblems: (env) => [surrogateProblem(env.PRIVY_AUTHORIZATION)].filter(Boolean),
  runsDir: (settings) => settings.PAY_X402_RUNS,
  hosts,
  // The purchase flow's config, from config.json alone; buy adds the surrogate it signs with.
  purchaseConfig: (settings, env, command) =>
    purchaseConfig({ ...settings, ...(command === 'buy' ? { PRIVY_AUTHORIZATION: env.PRIVY_AUTHORIZATION } : {}) }, { wallet: privyWallet }),
  async walletReport(settings) {
    const rpcUrl = settings.ARBITRUM_RPC_URL ?? SOURCE.defaultRpc;
    const wallet = await walletAdmin.readWallet((method, params) => walletAdmin.jsonRpc(rpcUrl, method, params), settings.PAYER_ADDRESS);
    const report = walletAdmin.walletReport(wallet);
    const key = agentKeyReport(settings);
    return { heading: `wallet ${settings.PAYER_ADDRESS} on ${SOURCE.chainName}`, lines: [...report.lines, ...(key.lines ?? [])], problems: [...report.problems, ...(key.problems ?? [])] };
  },
  extraCommands: EXTRA_COMMANDS,
});

// import.meta.url has its symlinks resolved and process.argv[1] doesn't: compare the real paths.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = await main(process.argv.slice(2));
}
