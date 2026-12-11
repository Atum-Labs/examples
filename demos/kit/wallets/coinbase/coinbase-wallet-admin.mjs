// wallet-admin for a Coinbase CDP server account: its state, its CDP policy and its one-time Permit2
// approve. A stack makes one with coinbaseWalletAdmin(source), naming its source chain, token and limits,
// and runs its main from a shell script of its own.
//
//   balance                    USDC, allowance, ETH, payments covered (no Coinbase call)
//   status [--payment <id>...] balance, plus the account as CDP has it (the demo policy) and refunds waiting
//   policy                     gives the account the demo policy: Permit2 deposits to the settlement vault
//                              and the approve below, nothing else (coinbase-policy.mjs)
//   approve --amount <units>   USDC approve(Permit2, amount) from the account, at most the cap unless --force
//                              (above the cap the demo policy refuses it too)
//
// Config (env): PAYER_ADDRESS; optional <source.rpcSetting>, PAY_X402_RUNS; GATEWAY_URL for status;
// CDP_API_KEY_ID, CDP_API_KEY_SECRET, CDP_WALLET_SECRET for status, policy and approve. Exits 1 when
// something needs fixing.
import { randomUUID } from 'node:crypto';
import { writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { PaymentGatewayClient } from '@atumlabs/payment-gateway-client';
import { getAddress } from 'ethers';
import { serializeTransaction } from 'viem';
import { cdpEnv, cdpHeaders, cdpSaid, sortKeys } from './cdp-auth.mjs';
import { coinbaseWalletPolicy, policyProblems, CDP_NETWORKS } from './coinbase-policy.mjs';
import { PERMIT2 } from '../../atum/deposit-check.mjs';
import { erc20, runRecords, statusRefunds, walletState } from '../wallet-state.mjs';
import { txLink } from '../../text.mjs';

// How long a Coinbase call may take before it is abandoned (a hung send then gets the same-key retry).
export const CDP_TIMEOUT_MS = 30_000;

/**
 * Sends `method` to CDP at `path` (under the API URL), with `body` for a write; `what` names the call in
 * errors. `cdp`: cdpEnv's settings, plus optional fetch and timeoutMs.
 */
export async function cdpCall(cdp, method, apiPath, body, what, { idempotencyKey } = {}) {
  const { apiUrl, fetch = globalThis.fetch, timeoutMs = CDP_TIMEOUT_MS } = cdp;
  const url = `${apiUrl}${apiPath}`;
  const sorted = body === undefined ? undefined : sortKeys(body);
  const headers = { ...cdpHeaders(cdp, method, url, sorted), ...(idempotencyKey ? { 'x-idempotency-key': idempotencyKey } : {}) };
  let res;
  try {
    res = await fetch(url, { method, headers, body: sorted === undefined ? undefined : JSON.stringify(sorted), redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    if (err.name === 'TimeoutError') throw Object.assign(new Error(`no answer from Coinbase for the ${what} within ${timeoutMs / 1000} s`), { unanswered: true });
    throw Object.assign(new Error(`could not reach Coinbase for the ${what} (${err.message}${err.cause ? `: ${err.cause.message}` : ''})`), { unanswered: true });
  }
  const answer = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(`Coinbase refused the ${what} (${cdpSaid(res.status, answer)})`), { status: res.status, answer });
  return answer;
}

const cdpAccount = (cdp, payer) => cdpCall(cdp, 'GET', `/v2/evm/accounts/${getAddress(payer)}`, undefined, 'account read');
const cdpPolicy = (cdp, policyId) => cdpCall(cdp, 'GET', `/v2/policy-engine/policies/${policyId}`, undefined, 'policy read');

/**
 * wallet-admin for the CDP account that pays from `source`; the same fields as privyWalletAdmin's:
 * network, token, symbol, decimals, chainName, rpcSetting, defaultRpc, maxDeposit, typicalDeposit,
 * paymentsNeeded, maxBalance, maxGas, maxApprove, defaultRunsDir.
 */
export function coinbaseWalletAdmin(source) {
  const { network, token, symbol, decimals, chainName, rpcSetting, defaultRpc, maxDeposit, maxApprove, defaultRunsDir } = source;
  const { whole, walletReport, readWallet, jsonRpc, approveNeeded } = walletState(source);
  const policy = coinbaseWalletPolicy({ network, token, maxDeposit, maxApprove });

  /** The policies on the account, read: CDP lists the project's policy, if any, beside the account's. */
  async function accountPolicies(cdp, payer) {
    const account = await cdpAccount(cdp, payer);
    if (getAddress(account.address) !== getAddress(payer)) throw new Error(`Coinbase answered for ${account.address}, not PAYER_ADDRESS ${payer}`);
    return Promise.all((account.policies ?? []).map((id) => cdpPolicy(cdp, id)));
  }

  /** What is wrong with the account's policies: the demo needs its own account policy and no project policy. */
  function accountProblems(policies) {
    const problems = [];
    const project = policies.filter((p) => p.scope === 'project');
    const own = policies.filter((p) => p.scope === 'account');
    // A project policy is evaluated first, and its accept overrides the account's rules.
    for (const p of project) problems.push(`the CDP project has a project policy ${p.id}, which CDP evaluates before the account's: the demo account needs a project without one`);
    if (!own.length) problems.push('the account has no account policy: run coinbase-wallet-admin policy');
    else problems.push(...policyProblems(own[0], policy));
    return problems;
  }

  /** Gives the account the demo policy: nothing when it already carries it, otherwise creates and attaches it. */
  async function setUpPolicy({ cdp, payer }) {
    const own = (await accountPolicies(cdp, payer)).find((p) => p.scope === 'account');
    if (own && !policyProblems(own, policy).length) return { changed: false, policyId: own.id };
    const created = await cdpCall(cdp, 'POST', '/v2/policy-engine/policies', policy, 'policy create', { idempotencyKey: `atum-demo-policy-${randomUUID()}` });
    await cdpCall(cdp, 'PUT', `/v2/evm/accounts/${getAddress(payer)}`, { accountPolicy: created.id }, `attach of policy ${created.id}`);
    return { changed: true, policyId: created.id };
  }

  /** Sends approve(Permit2, amount) of the token from the account, through CDP's send/transaction (the account pays the gas). */
  async function approve({ rpc, cdp, payer, amount, force = false }) {
    if (amount > maxApprove && !force) throw new Error(`refusing to approve more than ${whole(maxApprove)} ${symbol} without --force`);
    await cdpAccount(cdp, payer);
    const { allowance } = await readWallet(rpc, payer);
    const check = approveNeeded(allowance, amount);
    if (!check.needed) return { sent: false, reason: check.reason };
    // CDP fills in the nonce, gas and fees, and takes the chain from `network`, not from the transaction.
    const transaction = serializeTransaction({ to: token, data: erc20.encodeFunctionData('approve', [PERMIT2, amount]), chainId: 1, type: 'eip1559' });
    const body = { network: CDP_NETWORKS[network], transaction };
    const idempotencyKey = `atum-demo-approve-${randomUUID()}`;
    const send = () => cdpCall(cdp, 'POST', `/v2/evm/accounts/${getAddress(payer)}/send/transaction`, body, 'approve', { idempotencyKey });
    let answer;
    try {
      answer = await send();
    } catch (err) {
      if (!err.unanswered) {
        if (/polic/i.test(`${err.answer?.errorType} ${err.answer?.errorMessage}`)) throw new Error(`${err.message}: the demo policy allows only approve(Permit2) of at most ${whole(maxApprove)} ${symbol}; check it with status`);
        if (err.status < 500) throw new Error(`${err.message}: check the ETH balance with status`);
      }
      // No answer, or a failure on Coinbase's side: the transaction may be out. The same key makes CDP replay it, not send another.
      try {
        answer = await send();
      } catch (retryErr) {
        throw new Error(`${retryErr.message}: the first send may be out, run status before sending again`);
      }
    }
    if (typeof answer?.transactionHash !== 'string') throw new Error('Coinbase did not confirm the approve: it may be out, run status before sending again');
    return { sent: true, hash: answer.transactionHash };
  }

  /** What the commands need from the env. `cdp()` is read only by the commands that call Coinbase. */
  function adminConfig(env) {
    if (!env.PAYER_ADDRESS) throw new Error('PAYER_ADDRESS is not set');
    return {
      payer: env.PAYER_ADDRESS,
      rpcUrl: env[rpcSetting] ?? defaultRpc,
      gateway: env.GATEWAY_URL,
      runsDir: env.PAY_X402_RUNS ?? defaultRunsDir,
      cdp: () => cdpEnv(env),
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
      const out = await setUpPolicy({ cdp: cfg.cdp(), payer: cfg.payer });
      console.log(out.changed ? `the account now carries the demo policy ${out.policyId}; run status to check it` : `the account already carries the demo policy ${out.policyId}: nothing changed`);
      return 0;
    }

    if (command === 'approve') {
      if (!/^[0-9]+$/.test(values.amount ?? '')) throw new Error(`approve needs --amount <${symbol} atomic units>, e.g. ${10n ** BigInt(decimals)} for 1 ${symbol}`);
      const out = await approve({ rpc, cdp: cfg.cdp(), payer: cfg.payer, amount: BigInt(values.amount), force: values.force });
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
      throw new Error('usage: coinbase-wallet-admin balance | status [--payment <id>...] | policy | approve --amount <units> [--force]');
    }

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
        const policies = await accountPolicies(cfg.cdp(), cfg.payer);
        const accountIssues = accountProblems(policies);
        if (!accountIssues.length) console.log(`Coinbase account ${cfg.payer}: the demo policy ${policies.find((p) => p.scope === 'account').id}, no project policy`);
        problems.push(...accountIssues);
      } catch (err) {
        problems.push(`the Coinbase account was not checked: ${err.message}`);
      }
    }

    for (const problem of problems) console.log(`problem: ${problem}`);
    if (!problems.length) console.log('ok');
    return problems.length ? 1 : 0;
  }

  return { source, policy, walletReport, readWallet, approve, setUpPolicy, accountProblems, adminConfig, jsonRpc, main };
}
