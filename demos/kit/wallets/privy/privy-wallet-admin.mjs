// wallet-admin for a Privy server wallet: its state and its one-time Permit2 approve. A stack makes one
// with privyWalletAdmin(source), naming its source chain, token and limits, and runs its main from a
// shell script of its own.
//
//   wallet-admin keys [--only admin|agent]  makes the wallet admin's and the agent's authorization keys
//                                           (admin.key, agent.key), or only the one named, for an agent that
//                                           runs elsewhere; never replaces one (no Privy call)
//   wallet-admin balance                    USDC, allowance, ETH, payments covered (no Privy call)
//   wallet-admin status [--payment <id>...] balance, plus the Privy wallet as set up and refunds waiting: the
//                                           runs here plus each payment given (runs made in the agent)
//   wallet-admin setup                      gives the Privy wallet its owner, the wallet admin's key, and its one
//                                           signer, the agent's key held to Permit2 deposits (privy-setup.mjs)
//   wallet-admin approve --amount <units>   sets the Permit2 allowance to amount (0 revokes it), at most 2 USDC
//                                           (the wallet's policy refuses more too), signed with the wallet admin's key
//
// Config (env): PAYER_ADDRESS; optional <source.rpcSetting>, PAY_X402_RUNS; GATEWAY_URL for status (its
// refund scan; without it status exits 1); PRIVY_APP_ID, PRIVY_WALLET_ID and PRIVY_APP_SECRET (or PRIVY_AUTHORIZATION) for status, setup and approve;
// PRIVY_KEYS_DIR for where the keys are (default ~/.atum-demo/privy), keys needing nothing else; PRIVY_AGENT_PUBLIC_KEY, the
// public key `keys --only agent` printed where the agent runs, in place of agent.key for setup and status. Exits 1 when something
// needs fixing. Demo code: `balance` is the read the skill can run, the rest is for a laptop.
import { randomUUID } from 'node:crypto';
import { writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { PaymentGatewayClient } from '@atumlabs/payment-gateway-client';
import { getAddress } from 'ethers';
import { privyEnv } from './privy-signer.mjs';
import { PRIVY_TIMEOUT_MS, privyAnswer, privyFetch } from './privy-api.mjs';
import { KEY_FILES, authorizationPublicKey, createKeyFiles, keysDir, readKeyFile } from './privy-auth.mjs';
import { approvePolicy, depositPolicy } from './privy-policy.mjs';
import { readSetup, setUp, setupProblems } from './privy-setup.mjs';
import { PERMIT2 } from '../../atum/deposit-check.mjs';
import { erc20, walletState } from '../wallet-state.mjs';
import { readRuns } from '../../runs/run-record.mjs';
import { statusRefunds } from '../../runs/refunds-waiting.mjs';
import { txLink } from '../../text.mjs';

export { PERMIT2 };
export { PRIVY_TIMEOUT_MS };

/** The error for a failed answer to the `what`, read by privyAnswer. */
function refusal(what, status, body) {
  const { kind, said, privy } = privyAnswer(status, body);
  if (!privy && kind === 'failing') return new Error(`Privy or the network is failing on the ${what} (${said}): re-run`);
  if (!privy) return new Error(`something other than Privy answered the ${what} (${said}): check PRIVY_API_URL and the network, then re-run`);
  if (kind === 'failing') return new Error(`Privy is failing on the ${what} (${said}): re-run`);
  return new Error(`Privy refused the ${what} (${said})`);
}

/** Sends one request to Privy and returns its JSON answer; any failure names `what`. */
async function privyCall(privy, request) {
  let answer;
  try {
    answer = await privyFetch(privy, request);
  } catch (err) {
    if (err.kind) throw new Error(`${err.message}: re-run`);
    throw err;
  }
  if (!answer.res.ok) throw refusal(request.what, answer.res.status, answer.body);
  return answer.body ?? {};
}

const privyWallet = (privy) => privyCall(privy, { path: `/v1/wallets/${privy.walletId}`, what: 'wallet read' });

/** The setup in a line, for a wallet setupProblems finds none on. */
const setupLine = ({ wallet, signers, policies }) =>
  `owned by the wallet admin's key (key quorum ${wallet.owner_id}), the agent's key (key quorum ${signers[0].id}) its one signer, held to the deposit-only policy ${signers[0].policies[0].id}, the approve-only policy ${policies[0].id} on the wallet`;

// ---------------------------------------------------------------------------------------------
// The commands for one source chain.

/**
 * wallet-admin for the Privy wallet that pays from `source`:
 *   network, token, symbol, decimals   the source chain (CAIP-2) and the token the wallet deposits
 *   chainName, rpcSetting, defaultRpc  how to name the chain, the setting that names its RPC, and the default RPC
 *   depositPins                        { escrow, reserver, releaser }, as the purchase config's (the agent's policy allows only these)
 *   maxDeposit                         the most one payment deposits (the agent's policy caps a deposit at it)
 *   typicalDeposit, paymentsNeeded     what one demo payment takes, and how many the wallet must cover
 *   maxBalance, maxGas, maxApprove     the most the wallet may hold of the token and of gas, and allow Permit2
 *   defaultRunsDir                     where the runs are when PAY_X402_RUNS is not set
 */
export function privyWalletAdmin(source) {
  const { network, token, symbol, decimals, chainName, depositPins, maxDeposit, maxApprove, rpcSetting, defaultRpc, defaultRunsDir } = source;
  const { whole, walletReport, readWallet, jsonRpc, approveNeeded } = walletState(source);
  // The policies on Privy's side: the agent's, Permit2 deposits of at most one payment; the wallet's, the
  // approve of Permit2 up to the cap. Built only by the commands that check or set them, so a stack
  // without pins still has balance.
  const policies = () => ({ deposit: depositPolicy({ network, token, pins: depositPins, maxDeposit }), approve: approvePolicy({ network, token, maxApprove }) });

  /**
   * Sends approve(Permit2, amount) of the token from the Privy wallet at `payer`, through Privy's
   * eth_sendTransaction (the wallet pays the gas), signed with the wallet admin's key `admin`
   * ({ file, key }): the allowance it sets is all the agent can deposit. `privy`: { apiUrl, appId,
   * walletId, authorization, fetch }.
   */
  async function approve({ rpc, privy, payer, admin, amount }) {
    if (amount > maxApprove) {
      throw new Error(`refusing to approve more than ${whole(maxApprove)} ${symbol}: the wallet's policy allows no more; a larger allowance needs the stack's maxApprove raised, which changes the policy too`);
    }
    const wallet = await privyWallet(privy);
    if (getAddress(wallet.address) !== getAddress(payer)) {
      throw new Error(`PRIVY_WALLET_ID ${privy.walletId} is ${wallet.address}, not PAYER_ADDRESS ${payer}: nothing was sent`);
    }
    if (!wallet.owner_id) {
      throw new Error('the Privy wallet has no owner, so the app secret alone could change its allowance: run wallet-admin setup first; nothing was sent');
    }
    const { allowance } = await readWallet(rpc, payer);
    const check = approveNeeded(allowance, amount);
    if (!check.needed) return { sent: false, reason: check.reason };
    const key = `atum-demo-approve-${randomUUID()}`;
    const send = () =>
      privyFetch(privy, {
        method: 'POST',
        path: `/v1/wallets/${privy.walletId}/rpc`,
        headers: { 'privy-idempotency-key': key },
        body: {
          method: 'eth_sendTransaction',
          caip2: network,
          params: { transaction: { to: token, data: erc20.encodeFunctionData('approve', [PERMIT2, amount]) } },
        },
        what: 'approve',
        signWith: admin.key,
      });
    let res;
    let body;
    let retried = false;
    try {
      ({ res, body } = await send());
    } catch {
      // No answer: the transaction may be out. The same key makes Privy replay it, not send another.
      retried = true;
      try {
        ({ res, body } = await send());
      } catch (err) {
        const cause = err.cause ?? err;
        throw new Error(`no answer from Privy for the approve (${cause.message}${cause.cause ? `: ${cause.cause.message}` : ''}): it may be out, run status before sending again`);
      }
    }
    const hash = body?.data?.hash;
    const { kind, said, privy: fromPrivy } = privyAnswer(res.status, body);
    // A Privy-shaped 4xx is a refusal; anything else that isn't a hash may still mean the send went out.
    // On the retry even a refusal may not be final: the first send got no answer, so it may be out.
    if (retried && typeof hash !== 'string' && fromPrivy) {
      throw new Error(`Privy refused the retry (${said}): the first send may be out, run status before sending again`);
    }
    if (!res.ok && kind === 'policy') {
      throw new Error(`Privy's policy refused the approve (${said}): the wallet's policy allows only approve(Permit2) of at most ${whole(maxApprove)} ${symbol}; check it with status`);
    }
    if (!res.ok && fromPrivy && (res.status === 401 || /signature/i.test(said))) {
      throw new Error(`Privy refused the approve's signature (${said}): the wallet's owner must be the wallet admin's key (${admin.file}); check it with status`);
    }
    if (!res.ok && kind === 'refused') {
      throw new Error(`Privy refused the approve (${said}): check the ETH balance with status`);
    }
    if (!res.ok || typeof hash !== 'string') {
      throw new Error(`Privy did not confirm the approve (${res.status}): it may be out, run status before sending again`);
    }
    return { sent: true, hash };
  }

  /** Sets the Privy wallet at `payer` up with `keys`, { admin, agent } as adminConfig reads them, as privy-setup.mjs describes. */
  function setUpWallet({ privy, payer, keys }) {
    return setUp({ call: (request) => privyCall(privy, request), walletId: privy.walletId, payer, ...keys, ...policies() });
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
      admin: () => readKeyFile(path.join(keysDir(env), KEY_FILES.admin)),
      agent: () => agentKey(env),
    };
  }

  /**
   * The agent's public key, all setup and status need of it: PRIVY_AGENT_PUBLIC_KEY, for an agent that made
   * its key where it runs, or else agent.key's.
   */
  function agentKey(env) {
    if (!env.PRIVY_AGENT_PUBLIC_KEY) return readKeyFile(path.join(keysDir(env), KEY_FILES.agent));
    try {
      return { file: 'PRIVY_AGENT_PUBLIC_KEY', publicKey: authorizationPublicKey(env.PRIVY_AGENT_PUBLIC_KEY) };
    } catch (err) {
      throw new Error(`PRIVY_AGENT_PUBLIC_KEY: ${err.message}`);
    }
  }

  /** `receiptWait`: how often and how long approve waits for its receipt, 60 reads 2 s apart. */
  async function main(argv = process.argv.slice(2), env = process.env, receiptWait = { reads: 60, everyMs: 2000 }) {
    const { positionals, values } = parseArgs({ args: argv, allowPositionals: true, options: { amount: { type: 'string' }, payment: { type: 'string', multiple: true, default: [] }, only: { type: 'string' } } });
    const [command] = positionals;
    if (values.payment.length && command !== 'status') throw new Error('--payment goes with status only');
    if (values.only !== undefined && command !== 'keys') throw new Error('--only goes with keys only');

    if (command === 'keys') {
      if (values.only !== undefined && !Object.hasOwn(KEY_FILES, values.only)) throw new Error('keys --only takes admin or agent');
      const { admin, agent } = createKeyFiles(keysDir(env), values.only === undefined ? undefined : [values.only]);
      if (admin) console.log(`the wallet admin's key: ${admin.file} (public key ${admin.publicKey})`);
      if (agent) console.log(`the agent's key: ${agent.file} (public key ${agent.publicKey})`);
      if (agent && !admin) console.log('give the wallet admin only that public key: setup and status take it as PRIVY_AGENT_PUBLIC_KEY');
      if (admin) console.log(`back up ${admin.file}: once it owns the Privy wallet, only it can change the wallet or its policies`);
      return 0;
    }

    const cfg = adminConfig(env);
    const rpc = (method, params) => jsonRpc(cfg.rpcUrl, method, params);
    const problems = [];

    if (command === 'setup') {
      const out = await setUpWallet({ privy: cfg.privy(), payer: cfg.payer, keys: { admin: cfg.admin(), agent: cfg.agent() } });
      console.log(out.changed ? `the Privy wallet is set up: ${setupLine(out.setup)}` : `the Privy wallet was already set up, nothing changed: ${setupLine(out.setup)}`);
      return 0;
    }

    if (command === 'approve') {
      if (!/^[0-9]+$/.test(values.amount ?? '')) throw new Error(`approve needs --amount <${symbol} atomic units>, e.g. ${10n ** BigInt(decimals)} for 1 ${symbol}`);
      const out = await approve({ rpc, privy: cfg.privy(), payer: cfg.payer, admin: cfg.admin(), amount: BigInt(values.amount) });
      if (!out.sent) {
        console.log(`nothing sent: ${out.reason}`);
      } else {
        console.log(`approve sent: ${txLink(network, out.hash) ?? out.hash}`);
        let receipt;
        for (let i = 0; i < receiptWait.reads && !receipt; i += 1) {
          receipt = await rpc('eth_getTransactionReceipt', [out.hash]);
          if (!receipt) await sleep(receiptWait.everyMs);
        }
        const waited = `${(receiptWait.reads * receiptWait.everyMs) / 1000} s`;
        if (!receipt) problems.push(`the approve was not mined within ${waited}: check it with status before sending again`);
        else if (receipt.status !== '0x1') problems.push(`the approve reverted in block ${Number(receipt.blockNumber)}: the allowance did not change; check the wallet with status before sending again`);
        else console.log(`approve mined in block ${Number(receipt.blockNumber)}`);
      }
    } else if (command !== 'balance' && command !== 'status') {
      throw new Error('usage: wallet-admin keys [--only admin|agent] | balance | status [--payment <id>...] | setup | approve --amount <units>');
    }

    // status checks the refunds first: the wallet admin's lookup of a payment made in the agent needs only
    // the gateway, so a failing wallet read below must not stop it.
    if (command === 'status') {
      const client = cfg.gateway && new PaymentGatewayClient({ BASE: cfg.gateway });
      const refunds = await statusRefunds({
        runs: readRuns(cfg.runsDir),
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
        const setup = await readSetup((request) => privyCall(privy, request), privy.walletId);
        const walletProblems = setupProblems(setup, { payer: cfg.payer, admin: cfg.admin(), agent: cfg.agent(), ...policies() });
        if (!walletProblems.length) console.log(`Privy wallet ${privy.walletId}: at PAYER_ADDRESS, ${setupLine(setup)}`);
        problems.push(...walletProblems);
      } catch (err) {
        problems.push(`the Privy wallet was not checked: ${err.message}`);
      }
    }

    for (const problem of problems) console.log(`problem: ${problem}`);
    if (!problems.length) console.log('ok');
    return problems.length ? 1 : 0;
  }

  return { source, policies, walletReport, readWallet, approve, setUpWallet, adminConfig, jsonRpc, main };
}
