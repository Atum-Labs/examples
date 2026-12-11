// A payer wallet's state on its source chain, whatever holds its key: the token balance, the Permit2
// allowance, gas, and whether the account has code. Every wallet admin in the kit reads and reports it
// the same way.
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { formatEther, formatUnits, Interface } from 'ethers';
import { PERMIT2 } from '../atum/deposit-check.mjs';

export const erc20 = new Interface([
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
]);

/** The purchase flow's run records in `runsDir` ({ dir, events }), for the refunds a wallet admin checks. */
export function runRecords(runsDir) {
  if (!existsSync(runsDir)) return [];
  return readdirSync(runsDir).flatMap((name) => {
    const file = path.join(runsDir, name, 'events.jsonl');
    if (!existsSync(file)) return [];
    return [{ dir: path.join(runsDir, name), events: readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) }];
  });
}

/**
 * The payments whose status is refund_available, each with its run dir (if it has one here) and that
 * status, which carries the refund signature. `runs` are the purchase flow's run records ({ dir, events });
 * `paymentIds` are payments made elsewhere (in the agent), checked too, each once.
 */
export async function refundsWaiting(runs, getStatus, paymentIds = []) {
  const targets = new Map();
  for (const run of runs) {
    const paymentId = run.events.find((e) => e.event === 'payment')?.paymentId;
    if (paymentId && !targets.has(paymentId)) targets.set(paymentId, run.dir);
  }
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

/** Where status saves a waiting refund's status, and the problem line that names it. */
export function refundFile({ paymentId, dir }, runsDir) {
  const file = dir ? path.join(dir, 'refund-available.json') : path.join(runsDir, `refund-available-${paymentId}.json`);
  return { file, problem: `payment ${paymentId} is refund_available: check its refund with node refund-admin.mjs --payment ${paymentId}, then submit it with --send (status with the refund signature saved in ${file})` };
}

/**
 * The state reads and report for a wallet paying from `source` ({ token, symbol, decimals, chainName,
 * typicalDeposit, paymentsNeeded, maxBalance, maxGas, maxApprove }).
 */
export function walletState(source) {
  const { token, symbol, decimals, chainName, typicalDeposit, paymentsNeeded, maxBalance, maxGas, maxApprove } = source;
  const whole = (n) => n / 10n ** BigInt(decimals);

  /** The lines to print for the wallet's state, and what is wrong with it. */
  function walletReport({ code, eth, usdc, allowance }) {
    const covered = (usdc < allowance ? usdc : allowance) / typicalDeposit;
    const lines = [
      `${symbol} ${formatUnits(usdc, decimals)}, Permit2 allowance ${formatUnits(allowance, decimals)}, ETH ${formatEther(eth)}`,
      `covers ${covered} payments at the demo price`,
    ];
    const problems = [];
    // Permit2 checks a signature by ecrecover only for an account without code (ERC-1271 otherwise).
    if (code !== '0x') problems.push(`the wallet has contract code (${code.slice(0, 18)}...): Permit2 would not ecrecover its signatures`);
    if (covered < paymentsNeeded) problems.push(`it covers ${covered} payments, the demo needs ${paymentsNeeded}: fund it or raise the allowance`);
    if (usdc > maxBalance) problems.push(`it holds more than ${whole(maxBalance)} ${symbol}: move the rest out`);
    if (allowance > maxApprove) problems.push(`its Permit2 allowance is above ${whole(maxApprove)} ${symbol}: approve a smaller amount`);
    if (eth > maxGas) problems.push(`it holds more than ${formatEther(maxGas)} ETH: move the rest out`);
    return { lines, problems };
  }

  /** The wallet's state on the source chain, through `rpc(method, params)` (a JSON-RPC call). */
  async function readWallet(rpc, address) {
    const call = async (fn, args) => BigInt(await rpc('eth_call', [{ to: token, data: erc20.encodeFunctionData(fn, args) }, 'latest']));
    return {
      code: await rpc('eth_getCode', [address, 'latest']),
      eth: BigInt(await rpc('eth_getBalance', [address, 'latest'])),
      usdc: await call('balanceOf', [address]),
      allowance: await call('allowance', [address, PERMIT2]),
    };
  }

  /** A JSON-RPC call to `url`; an RPC that doesn't answer says so, naming the call. */
  async function jsonRpc(url, method, params) {
    let res;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (err) {
      if (err.name === 'TimeoutError') throw new Error(`no answer from the ${chainName} RPC for ${method} within 30 s: re-run`);
      const host = new URL(url).host;
      throw Object.assign(new Error(`couldn't reach the ${chainName} RPC at ${host} (${err.cause?.code ?? err.message}): allow network access to ${host}, then run the command again`), { unreachable: host });
    }
    const body = await res.json();
    if (body.error) throw new Error(`${method}: ${body.error.message}`);
    return body.result;
  }

  /**
   * Whether approve(Permit2, amount) has nothing to do: the allowance already covers it, unless it sits
   * above the cap (then approve lowers it). An allowance equal to the amount is never resent.
   */
  function approveNeeded(allowance, amount) {
    if (allowance === amount || (amount <= allowance && allowance <= maxApprove)) {
      return { needed: false, reason: `the Permit2 allowance is already ${formatUnits(allowance, decimals)} ${symbol}` };
    }
    return { needed: true };
  }

  return { whole, walletReport, readWallet, jsonRpc, approveNeeded };
}
