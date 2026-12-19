// A payer wallet's state on its source chain, whatever holds its key: the token balance, the Permit2
// allowance, gas, and whether the account has code. Every wallet admin in the kit reads and reports it
// the same way.
import { formatEther, formatUnits, Interface } from 'ethers';
import { PERMIT2 } from '../atum/deposit-check.mjs';

export const erc20 = new Interface([
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
]);

/**
 * The state reads and report for a wallet paying from `source` ({ token, symbol, decimals, chainName,
 * typicalDeposit, paymentsNeeded, maxBalance, maxGas, maxApprove, rpcSetting }).
 */
export function walletState(source) {
  const { token, symbol, decimals, chainName, typicalDeposit, paymentsNeeded, maxBalance, maxGas, maxApprove, rpcSetting } = source;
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

  /**
   * A JSON-RPC call to `url`; an RPC that doesn't answer, or answers with an HTTP error or something
   * other than JSON, says so, naming the call and the host (the URL itself may carry an API key).
   */
  async function jsonRpc(url, method, params) {
    const host = new URL(url).host;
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
      throw Object.assign(new Error(`couldn't reach the ${chainName} RPC at ${host} (${err.cause?.code ?? err.message}): allow network access to ${host}, then run the command again`), { unreachable: host });
    }
    const other = `re-run, or set ${rpcSetting} to another ${chainName} RPC`;
    if (!res.ok) throw new Error(`the ${chainName} RPC at ${host} answered ${method} with HTTP ${res.status}: ${other}`);
    const body = await res.json().catch(() => undefined);
    if (!body || typeof body !== 'object') throw new Error(`the ${chainName} RPC at ${host} answered ${method} with something other than JSON-RPC: ${other}`);
    if (body.error) throw new Error(`${method}: ${body.error.message}`);
    return body.result;
  }

  /**
   * Whether approve(Permit2, amount) has nothing to do: `amount` is the allowance to set, so any other
   * allowance, higher or lower, is changed to it, and 0 revokes it.
   */
  function approveNeeded(allowance, amount) {
    if (allowance === amount) {
      return { needed: false, reason: `the Permit2 allowance is already ${formatUnits(allowance, decimals)} ${symbol}` };
    }
    return { needed: true };
  }

  return { whole, walletReport, readWallet, jsonRpc, approveNeeded };
}
