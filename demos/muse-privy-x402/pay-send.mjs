// pay-x402: everything after the authorization arrives. The chain and fetch are injected, so
// the unit tests, the anvil rehearsal and the mainnet run all go through this one function.
import { setTimeout as sleep } from 'node:timers/promises';
import { Interface } from 'ethers';
import { createPublicClient, defineChain, http } from 'viem';
import { authorizationProblems, buildPayment, classifyRetry, preSendVerify, signedTransfer, merchantTimeoutMs, SENDING_EVENT, BASE_USDC } from './pay-core.mjs';
import { stockVerifier } from '../../jobs/x402-pay-non-atum-merchants/src/chain.ts';

// Above Sentinel's approval prompt in Muse (one held a call 59 s).
const RPC_TIMEOUT_MS = 90_000;

/**
 * Sends a fulfillment authorization to the merchant, or holds it. Never throws once called: every
 * path ends in a recorded verdict, and an ambiguous one reads authorizationState on chain.
 */
export async function sendAuthorization({ fa, paymentRequired, entry, url, marginSeconds, deadlineSeconds, hold, chain, fetchImpl, run, pauseMs = 5000, nowMs = Date.now }) {
  if (hold) {
    run.event('held', { note: 'authorization saved, never sent' });
    return { kind: 'held', reason: 'held by --hold' };
  }
  const { message } = signedTransfer(fa);
  // Time is the Base block time, not the local clock, and it only runs down, so a failure is
  // terminal: hold the authorization and let it expire.
  const problemsAt = (blockTime) => authorizationProblems(fa, { entry, nowSeconds: blockTime, marginSeconds, deadlineSeconds });
  const readUsed = async () => {
    try {
      const used = await chain.authorizationState(message.from, message.nonce);
      run.event('authorization-state', { used, from: message.from, nonce: message.nonce });
      return used;
    } catch (err) {
      return `unreadable: ${err.message}`;
    }
  };

  const built = await buildPayment(paymentRequired, entry, fa);
  run.save('payment-payload.json', built.payload);
  // Check and verify until the stock verify answers. A round where no RPC could read leaves it
  // unverified: pause and go again, re-reading the block time, so the margin check ends the loop.
  let sendBlockTime;
  for (;;) {
    let blockTime;
    const roundStartedMs = nowMs();
    try {
      blockTime = await chain.blockTime();
    } catch (err) {
      run.event('block-time-unreadable', { error: err.message });
      // Without a block time the margin check can't end the loop, so the local clock does: past
      // validBefore - margin there is no sending it anyway.
      if (nowMs() / 1000 > Number(message.validBefore) - marginSeconds) {
        run.event('held', { reason: 'block time unreadable' });
        return { kind: 'held', reason: `block time unreadable until the margin ran out (${err.message})`, authorizationUsed: await readUsed() };
      }
      await sleep(pauseMs);
      continue;
    }
    const problems = problemsAt(blockTime);
    run.event('check-authorization', { blockTime, problems });
    if (problems.length) {
      // Not sent now. On a resume it may have been sent before, so the chain says whether it was used.
      const reason = problems.join('; ');
      run.event('held', { reason });
      return { kind: 'held', reason, authorizationUsed: await readUsed() };
    }
    const verified = await preSendVerify(chain.verifiers().map((v) => v(built.payload, entry)));
    run.event('pre-send-verify', verified);
    if (verified.ok) {
      // The verify can take minutes on a slow RPC: check the margin again right before sending.
      try {
        sendBlockTime = await chain.blockTime();
      } catch {
        sendBlockTime = blockTime + Math.ceil((nowMs() - roundStartedMs) / 1000);
      }
      const recheck = problemsAt(sendBlockTime);
      if (!recheck.length) break;
      const reason = recheck.join('; ');
      run.event('held', { reason, after: 'verify' });
      return { kind: 'held', reason, authorizationUsed: await readUsed() };
    }
    if (!verified.unverified) {
      run.event('held', { reason: verified.reason });
      return { kind: 'held', reason: verified.reason, authorizationUsed: await readUsed() };
    }
    await sleep(pauseMs);
  }

  let verdict;
  // Recorded before the request leaves: a run cut off while the merchant answers has still sent it.
  run.event(SENDING_EVENT, { url });
  try {
    const res = await fetchImpl(url, { headers: built.headers, redirect: 'manual', signal: AbortSignal.timeout(merchantTimeoutMs({ validBefore: message.validBefore, blockTime: sendBlockTime })) });
    const answer = { status: res.status, headers: Object.fromEntries(res.headers), body: await res.text() };
    run.save('retry-answer.json', answer);
    verdict = classifyRetry(answer);
  } catch (err) {
    // The merchant may have the payment and may still submit it: read the chain, never resend blind.
    verdict = { kind: 'unclear', reason: err.message };
  }
  run.event('t2-retry', verdict);
  const result = { ...verdict };
  result.authorizationUsed = await readUsed();
  return result;
}

// ---------------------------------------------------------------------------------------------
// The real chain: Base over JSON-RPC, with the real @x402/evm verify on a read-only signer.

const usdc = new Interface([
  'function authorizationState(address,bytes32) view returns (bool)',
  'function name() view returns (string)',
  'function version() view returns (string)',
]);

/** JSON-RPC with backoff on the rate limits public RPCs answer; anything else throws. */
export async function rpc(url, method, params = [], attempt = 0) {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(RPC_TIMEOUT_MS) });
  const json = res.status === 429 || res.status === 403 ? { error: { message: `HTTP ${res.status}` } } : await res.json();
  if (!json.error) return json.result;
  if (attempt < 4 && /limit|rate|429|403|too many/i.test(json.error.message)) {
    await sleep(500 * 2 ** attempt);
    return rpc(url, method, params, attempt + 1);
  }
  throw new Error(`${method} on ${new URL(url).host}: ${json.error.message}`);
}

/**
 * The job's stock verify (chain.ts) on one Base RPC, as a function preSendVerify can call. It throws
 * when the RPC could not answer, so preSendVerify asks the next one; a refusal is the verify's answer.
 * `client` is the test seam.
 */
export function readOnlyVerifier(rpcUrl, { client } = {}) {
  const chain = defineChain({ id: 8453, name: 'base', nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [rpcUrl] } } });
  // Above Sentinel's approval prompt in Muse (one held a call 59 s); viem's default is 10 s.
  const pub = client ?? createPublicClient({ chain, transport: http(rpcUrl, { timeout: 90_000, retryCount: 0 }) });
  const verify = stockVerifier(pub, 'eip155:8453');
  return (payload, entry) => async () => {
    try {
      return await verify(payload, entry);
    } catch (err) {
      throw new Error(`${new URL(rpcUrl).host} unreadable: ${err.message}`);
    }
  };
}

/** Tries each RPC in turn; the first answer wins, the last error is thrown. */
async function firstAnswer(rpcs, fn) {
  let last;
  for (const url of rpcs) {
    try { return await fn(url); } catch (err) { last = err; }
  }
  throw last;
}

export function baseChain(rpcs) {
  return {
    blockTime: () => firstAnswer(rpcs, async (url) => Number((await rpc(url, 'eth_getBlockByNumber', ['latest', false])).timestamp)),
    verifiers: () => rpcs.map((url) => readOnlyVerifier(url)),
    authorizationState: (from, nonce) => firstAnswer(rpcs, async (url) => {
      const data = await rpc(url, 'eth_call', [{ to: BASE_USDC, data: usdc.encodeFunctionData('authorizationState', [from, nonce]) }, 'latest']);
      return usdc.decodeFunctionResult('authorizationState', data)[0];
    }),
    /** The EIP-712 name and version of Base USDC, which the merchant's entry must name. */
    usdcDomain: () => firstAnswer(rpcs, async (url) => {
      const view = async (fn) => usdc.decodeFunctionResult(fn, await rpc(url, 'eth_call', [{ to: BASE_USDC, data: usdc.encodeFunctionData(fn) }, 'latest']))[0];
      return { name: await view('name'), version: await view('version') };
    }),
  };
}
