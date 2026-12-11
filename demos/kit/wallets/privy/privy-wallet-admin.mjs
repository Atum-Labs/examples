// wallet-admin for a Privy server wallet: its state and its one-time Permit2 approve. A stack makes one
// with privyWalletAdmin(source), naming its source chain, token and limits, and runs its main from a
// shell script of its own.
//
//   wallet-admin balance                    USDC, allowance, ETH, payments covered (no Privy call)
//   wallet-admin status [--payment <id>...] balance, plus the Privy wallet as set up (demo policy) and refunds waiting:
//                                           the runs here plus each payment given (runs made in the agent)
//   wallet-admin policy                     gives the Privy wallet the demo policy: Permit2 deposits to the Atum
//                                           escrow and the approve below, nothing else (privy-policy.mjs)
//   wallet-admin approve --amount <units>   USDC approve(Permit2, amount) from the Privy wallet, at most 2 USDC
//                                           unless --force (above that the demo policy refuses it too)
//
// Config (env): PAYER_ADDRESS; optional <source.rpcSetting>, PAY_X402_RUNS; GATEWAY_URL for status (its
// refund scan; without it status exits 1); PRIVY_APP_ID, PRIVY_WALLET_ID and PRIVY_APP_SECRET (or PRIVY_AUTHORIZATION) for status, policy and approve. Exits 1 when something
// needs fixing. Demo code: `balance` is the read the skill can run, the rest is for a laptop.
import { randomUUID } from 'node:crypto';
import { writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { PaymentGatewayClient } from '@atumlabs/payment-gateway-client';
import { getAddress } from 'ethers';
import { privyEnv } from './privy-signer.mjs';
import { demoWalletPolicy, policyProblems } from './privy-policy.mjs';
import { PERMIT2 } from '../../atum/deposit-check.mjs';
import { erc20, runRecords, statusRefunds, walletState } from '../wallet-state.mjs';
import { txLink } from '../../text.mjs';

export { PERMIT2 };
export { refundsWaiting, statusRefunds, refundFile } from '../wallet-state.mjs';
// How long a Privy call may take before it is abandoned (a hung send then gets the same-key retry).
export const PRIVY_TIMEOUT_MS = 30_000;

/** The wallet as Privy reports it: GET /v1/wallets/<id>. */
/** GETs `path` from Privy; `what` names the read in errors. */
async function privyGet({ apiUrl, appId, authorization, fetch = globalThis.fetch, timeoutMs = PRIVY_TIMEOUT_MS }, path, what) {
  let res;
  try {
    res = await fetch(`${apiUrl}${path}`, {
      headers: { authorization, 'privy-app-id': appId },
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    if (err.name === 'TimeoutError') throw new Error(`no answer from Privy for the ${what} within ${timeoutMs / 1000} s: re-run`);
    throw err;
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Privy refused the ${what} (${res.status}: ${String(body.error).slice(0, 300)})`);
  return body;
}

const privyWallet = (privy) => privyGet(privy, `/v1/wallets/${privy.walletId}`, 'wallet read');
const privyPolicy = (privy, policyId) => privyGet(privy, `/v1/policies/${policyId}`, 'policy read');

/** Sends `body` to Privy at `path` with `method`; `what` names the write in errors. */
async function privyWrite({ apiUrl, appId, authorization, fetch = globalThis.fetch, timeoutMs = PRIVY_TIMEOUT_MS }, method, path, body, what, headers = {}) {
  const res = await fetch(`${apiUrl}${path}`, {
    method,
    headers: { authorization, 'privy-app-id': appId, 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
  });
  const answer = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Privy refused the ${what} (${res.status}${answer.code ? ` ${answer.code}` : ''}: ${String(answer.error).slice(0, 300)})`);
  return answer;
}

/**
 * What is wrong with the Privy wallet as Privy reports it: the demo needs it at PAYER_ADDRESS with
 * no owner and no other signers, and with one policy (status then checks it is the demo policy).
 */
export function privyWalletProblems(wallet, payer) {
  const problems = [];
  if (getAddress(wallet.address) !== getAddress(payer)) problems.push(`the Privy wallet is ${wallet.address}, not PAYER_ADDRESS ${payer}`);
  if (wallet.owner_id) problems.push(`the Privy wallet has an owner (${wallet.owner_id}): signing would need its authorization signature`);
  if (wallet.additional_signers?.length) problems.push('the Privy wallet has additional signers');
  const policies = wallet.policy_ids ?? [];
  if (!policies.length) problems.push('the Privy wallet has no policy: run wallet-admin policy');
  if (policies.length > 1) problems.push(`the Privy wallet has ${policies.length} policies (${policies.join(', ')}), the demo wallet has one`);
  return problems;
}

// ---------------------------------------------------------------------------------------------
// The commands for one source chain.

/**
 * wallet-admin for the Privy wallet that pays from `source`:
 *   network, token, symbol, decimals   the source chain (CAIP-2) and the token the wallet deposits
 *   chainName, rpcSetting, defaultRpc  how to name the chain, the setting that names its RPC, and the default RPC
 *   depositPins                        { escrow, reserver, releaser }, as the purchase config's (the policy allows only these)
 *   maxDeposit                         the most one payment deposits (the Privy policy caps a deposit at it)
 *   typicalDeposit, paymentsNeeded     what one demo payment takes, and how many the wallet must cover
 *   maxBalance, maxGas, maxApprove     the most the wallet may hold of the token and of gas, and allow Permit2
 *   defaultRunsDir                     where the runs are when PAY_X402_RUNS is not set
 */
export function privyWalletAdmin(source) {
  const { network, token, symbol, decimals, chainName, depositPins, maxDeposit, maxApprove, rpcSetting, defaultRpc, defaultRunsDir } = source;
  const { whole, walletReport, readWallet, jsonRpc, approveNeeded } = walletState(source);
  // The policy the wallet carries on Privy's side: Permit2 deposits of at most one payment, and the
  // approve of Permit2 up to the cap (so --force above it needs the policy changed first).
  const policy = demoWalletPolicy({ network, token, pins: depositPins, maxDeposit, maxApprove });

  /**
   * Sends approve(Permit2, amount) of the token from the Privy wallet at `payer`, through Privy's
   * eth_sendTransaction (the wallet pays the gas). `privy`: { apiUrl, appId, walletId, authorization, fetch }.
   */
  async function approve({ rpc, privy, payer, amount, force = false }) {
    if (amount > maxApprove && !force) throw new Error(`refusing to approve more than ${whole(maxApprove)} ${symbol} without --force`);
    const { apiUrl, appId, walletId, authorization, fetch = globalThis.fetch, timeoutMs = PRIVY_TIMEOUT_MS } = privy;
    const headers = { authorization, 'privy-app-id': appId };
    const wallet = await privyWallet(privy);
    if (getAddress(wallet.address) !== getAddress(payer)) {
      throw new Error(`PRIVY_WALLET_ID ${walletId} is ${wallet.address}, not PAYER_ADDRESS ${payer}: nothing was sent`);
    }
    const { allowance } = await readWallet(rpc, payer);
    const check = approveNeeded(allowance, amount);
    if (!check.needed) return { sent: false, reason: check.reason };
    const key = `atum-demo-approve-${randomUUID()}`;
    const send = () =>
      fetch(`${apiUrl}/v1/wallets/${walletId}/rpc`, {
        method: 'POST',
        headers: { ...headers, 'privy-idempotency-key': key, 'content-type': 'application/json' },
        body: JSON.stringify({
          method: 'eth_sendTransaction',
          caip2: network,
          params: { transaction: { to: token, data: erc20.encodeFunctionData('approve', [PERMIT2, amount]) } },
        }),
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
    let res;
    let retried = false;
    try {
      res = await send();
    } catch {
      // No answer: the transaction may be out. The same key makes Privy replay it, not send another.
      retried = true;
      try {
        res = await send();
      } catch (err) {
        throw new Error(`no answer from Privy for the approve (${err.message}${err.cause ? `: ${err.cause.message}` : ''}): it may be out, run status before sending again`);
      }
    }
    const body = await res.json().catch(() => undefined);
    const hash = body?.data?.hash;
    // A Privy-shaped 4xx is a refusal; anything else that isn't a hash may still mean the send went out.
    // On the retry even a refusal may not be final: the first send got no answer, so it may be out.
    if (retried && typeof hash !== 'string' && typeof body?.error === 'string') {
      throw new Error(`Privy refused the retry (${res.status}${body.code ? ` ${body.code}` : ''}: ${body.error.slice(0, 300)}): the first send may be out, run status before sending again`);
    }
    // Privy's answer for a request its policy denies is undocumented: any 4xx naming a policy is read as one.
    if (res.status >= 400 && res.status < 500 && typeof body?.error === 'string' && /polic/i.test(`${body.error} ${body.code ?? ''}`)) {
      throw new Error(`Privy's policy refused the approve (${res.status}${body.code ? ` ${body.code}` : ''}: ${body.error.slice(0, 300)}): the demo policy allows only approve(Permit2) of at most ${whole(maxApprove)} ${symbol}; check it with status`);
    }
    if (res.status >= 400 && res.status < 500 && typeof body?.error === 'string') {
      throw new Error(`Privy refused the approve (${res.status}${body.code ? ` ${body.code}` : ''}: ${body.error.slice(0, 300)}): check the ETH balance with status`);
    }
    if (!res.ok || typeof hash !== 'string') {
      throw new Error(`Privy did not confirm the approve (${res.status}): it may be out, run status before sending again`);
    }
    return { sent: true, hash };
  }

  /**
   * Gives the Privy wallet at `payer` the demo policy: nothing when it already carries it, otherwise
   * creates it and attaches it in place of whatever policy the wallet has (Privy takes one per wallet).
   * A policy replaced stays in Privy, unattached.
   */
  async function setUpPolicy({ privy, payer }) {
    const wallet = await privyWallet(privy);
    if (getAddress(wallet.address) !== getAddress(payer)) {
      throw new Error(`PRIVY_WALLET_ID ${privy.walletId} is ${wallet.address}, not PAYER_ADDRESS ${payer}: nothing was changed`);
    }
    const [current] = wallet.policy_ids ?? [];
    if (current && wallet.policy_ids.length === 1 && !policyProblems(await privyPolicy(privy, current), policy).length) {
      return { changed: false, policyId: current };
    }
    const created = await privyWrite(privy, 'POST', '/v1/policies', policy, 'policy create', { 'privy-idempotency-key': `atum-demo-policy-${randomUUID()}` });
    await privyWrite(privy, 'PATCH', `/v1/wallets/${privy.walletId}`, { policy_ids: [created.id] }, `attach of policy ${created.id}`);
    return { changed: true, policyId: created.id };
  }

  /** What the commands need from the env. `privy()` is read only by the commands that call Privy. */
  function adminConfig(env) {
    if (!env.PAYER_ADDRESS) throw new Error('PAYER_ADDRESS is not set');
    return {
      payer: env.PAYER_ADDRESS,
      rpcUrl: env[rpcSetting] ?? defaultRpc,
      gateway: env.GATEWAY_URL,
      runsDir: env.PAY_X402_RUNS ?? defaultRunsDir,
      privy: () => privyEnv(env),
    };
  }

  async function main(argv = process.argv.slice(2), env = process.env) {
    const { positionals, values } = parseArgs({ args: argv, allowPositionals: true, options: { amount: { type: 'string' }, force: { type: 'boolean', default: false }, payment: { type: 'string', multiple: true, default: [] } } });
    const [command] = positionals;
    if (values.payment.length && command !== 'status') throw new Error('--payment goes with status only');
    const cfg = adminConfig(env);
    const rpc = (method, params) => jsonRpc(cfg.rpcUrl, method, params);
    const problems = [];

    if (command === 'policy') {
      const out = await setUpPolicy({ privy: cfg.privy(), payer: cfg.payer });
      console.log(out.changed ? `the Privy wallet now carries the demo policy ${out.policyId}; run status to check it` : `the Privy wallet already carries the demo policy ${out.policyId}: nothing changed`);
      return 0;
    }

    if (command === 'approve') {
      if (!/^[0-9]+$/.test(values.amount ?? '')) throw new Error(`approve needs --amount <${symbol} atomic units>, e.g. ${10n ** BigInt(decimals)} for 1 ${symbol}`);
      const out = await approve({ rpc, privy: cfg.privy(), payer: cfg.payer, amount: BigInt(values.amount), force: values.force });
      if (!out.sent) {
        console.log(`nothing sent: ${out.reason}`);
      } else {
        console.log(`approve sent: ${txLink(network, out.hash) ?? out.hash}`);
        let receipt;
        for (let i = 0; i < 60 && !receipt; i += 1) {
          receipt = await rpc('eth_getTransactionReceipt', [out.hash]);
          if (!receipt) await sleep(2000);
        }
        if (!receipt) console.log('not mined after 2 minutes: check it with status before sending again');
        else console.log(`approve mined in block ${Number(receipt.blockNumber)}, status ${receipt.status === '0x1' ? 'success' : 'reverted'}`);
      }
    } else if (command !== 'balance' && command !== 'status') {
      throw new Error('usage: wallet-admin balance | status [--payment <id>...] | policy | approve --amount <units> [--force]');
    }

    // status checks the refunds first: the wallet admin's lookup of a payment made in the agent needs only
    // the gateway, so a failing wallet read below must not stop it.
    if (command === 'status') {
      const client = cfg.gateway && new PaymentGatewayClient({ BASE: cfg.gateway });
      const refunds = await statusRefunds({
        runs: runRecords(cfg.runsDir),
        getStatus: (paymentId) => client.payments.getPaymentStatus({ paymentId }),
        paymentIds: values.payment,
        runsDir: cfg.runsDir,
        gateway: cfg.gateway,
        write: (file, text) => {
          mkdirSync(path.dirname(file), { recursive: true });
          writeFileSync(file, text);
        },
      });
      for (const line of refunds.lines) console.log(line);
      problems.push(...refunds.problems);
    }

    let wallet;
    try {
      wallet = await readWallet(rpc, cfg.payer);
    } catch (err) {
      // balance is only this read; status has already checked the refunds and goes on to Privy.
      if (command !== 'status') throw err;
      problems.push(`the wallet on ${chainName} was not read: ${err.message}`);
    }
    if (wallet) {
      const report = walletReport(wallet);
      console.log(`wallet ${cfg.payer} on ${chainName}`);
      for (const line of report.lines) console.log(line);
      problems.push(...report.problems);
    }

    if (command === 'status') {
      try {
        const privy = cfg.privy();
        const wallet = await privyWallet(privy);
        const walletProblems = privyWalletProblems(wallet, cfg.payer);
        if (!walletProblems.length) walletProblems.push(...policyProblems(await privyPolicy(privy, wallet.policy_ids[0]), policy));
        if (!walletProblems.length) console.log(`Privy wallet ${privy.walletId}: at PAYER_ADDRESS, no owner, no other signers, the demo policy ${wallet.policy_ids[0]}`);
        problems.push(...walletProblems);
      } catch (err) {
        problems.push(`the Privy wallet was not checked: ${err.message}`);
      }
    }

    for (const problem of problems) console.log(`problem: ${problem}`);
    if (!problems.length) console.log('ok');
    return problems.length ? 1 : 0;
  }

  return { source, policy, walletReport, readWallet, approve, setUpPolicy, adminConfig, jsonRpc, main };
}
