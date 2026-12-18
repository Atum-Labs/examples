// Everything after the authorization arrives, for an x402 merchant on the standard scheme. The chain and
// fetch are injected, so the unit tests and a real run, on a local chain or a live one, all go through
// this one function.
import { setTimeout as sleep } from 'node:timers/promises';
import { Interface } from 'ethers';
import { createPublicClient, defineChain, http } from 'viem';
import { authorizationProblems, buildPayment, signedTransfer } from '../../../../jobs/x402-make-payments-standard-scheme/src/authorization.ts';
import { stockVerifier } from '../../../../jobs/x402-make-payments-standard-scheme/src/chain.ts';
// Above an approval hold, as GATEWAY_TIMEOUT_MS in atum/atum-gateway.mjs says.
const RPC_TIMEOUT_MS = 90_000;
// What a paid answer may hold before the rest is dropped: its status and headers say whether it paid.
const PAID_ANSWER_MAX_BYTES = 1024 * 1024;

/**
 * A response body as text, at most its first `maxBytes`: { text, over }. A merchant's body is
 * untrusted, and a whole one read into memory could be any size.
 */
export async function readCapped(res, maxBytes) {
  if (!res.body) return { text: '', over: false };
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return { text: Buffer.concat(chunks).toString('utf8'), over: false };
    if (size + value.byteLength > maxBytes) {
      chunks.push(value.subarray(0, maxBytes - size));
      await reader.cancel().catch(() => {});
      return { text: Buffer.concat(chunks).toString('utf8'), over: true };
    }
    chunks.push(value);
    size += value.byteLength;
  }
}

const decodeHeader = (value) => JSON.parse(Buffer.from(value, 'base64').toString('utf8'));

/**
 * The merchant's answer to the paid retry: paid when its PAYMENT-RESPONSE says the settle
 * succeeded, otherwise unclear: `reason` in the kit's words, and `quoted` with what the merchant said
 * (untrusted). Whether the authorization was used is then read from the chain, which decides what
 * the receipt says.
 */
export function classifyRetry({ status, headers }) {
  const paymentResponse = headers['payment-response'] ?? headers['x-payment-response'];
  if (paymentResponse) {
    const settle = decodeHeader(paymentResponse);
    if (settle.success) return { kind: 'paid', transaction: settle.transaction };
    // A viem error ends with a one-line cause, such as "Details: out of gas: gas required exceeds: 27916".
    const details = typeof settle.errorMessage === 'string' ? settle.errorMessage.match(/^Details: (.+)$/m)?.[1] : undefined;
    return { kind: 'unclear', reason: 'settle failed', quoted: `${settle.errorReason}${details ? ` (${details})` : ''}`, settle: { errorReason: settle.errorReason, details } };
  }
  const required = headers['payment-required'];
  const error = required ? decodeHeader(required).error : undefined;
  return { kind: 'unclear', reason: `HTTP ${status}`, ...(error && { quoted: String(error) }) };
}

/**
 * Runs the real facilitator verify (one function per RPC) on the payment about to be sent. A read
 * failure moves to the next RPC; a refusal is about the payment itself and is final. Every RPC
 * failing leaves the payment unverified, which the caller holds rather than sends.
 */
export async function preSendVerify(verifiers) {
  const attempts = [];
  for (const verify of verifiers) {
    let result;
    try {
      result = await verify();
    } catch (err) {
      attempts.push(err instanceof Error ? err.message : String(err));
      continue;
    }
    return result.isValid ? { ok: true, attempts } : { ok: false, reason: result.invalidReason, attempts };
  }
  return { ok: false, unverified: true, attempts };
}

// The facilitator refuses at settle once validBefore is closer than this.
const SETTLE_MIN_SECONDS = 6;
const MERCHANT_MIN_TIMEOUT_MS = 90_000;

/**
 * How long to wait for the merchant's answer: until its settle can no longer succeed, never less
 * than 90 s. Cutting it earlier would drop the response of a merchant that still gets paid.
 */
export function merchantTimeoutMs({ validBefore, blockTime }) {
  return Math.max(MERCHANT_MIN_TIMEOUT_MS, (Number(validBefore) - blockTime - SETTLE_MIN_SECONDS) * 1000);
}

/**
 * Sends a fulfillment authorization to the merchant, or holds it. It throws when the authorization's
 * message_prehash is malformed (before anything is sent), when another process took the run over
 * (markSending's `taken-over`, which driveRun handles), and when the run record can't be written.
 * Every other path ends in a recorded verdict, and an ambiguous one reads authorizationState on chain.
 */
export async function sendAuthorization({ fa, paymentRequired, entry, url, marginSeconds, deadlineSeconds, hold, chain, fetchImpl, run, pauseMs = 5000, nowMs = Date.now }) {
  if (hold) {
    run.event('held', { note: 'authorization saved, never sent' });
    return { kind: 'held', reason: 'held by --hold' };
  }
  const { message } = signedTransfer(fa);
  // Time is the merchant chain's block time, not the local clock, and it only runs down, so a failure
  // is terminal: hold the authorization and let it expire.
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

  // A payment that can't be built from the saved 402 and authorization never will be, so a resume
  // would fail the same way: hold it and let it expire.
  let built;
  try {
    built = await buildPayment(paymentRequired, entry, fa);
  } catch (err) {
    const reason = `the payment could not be built: ${err.message}`;
    run.event('held', { reason });
    return { kind: 'held', reason, authorizationUsed: await readUsed() };
  }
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
  await run.markSending({ url });
  try {
    const res = await fetchImpl(url, { headers: built.headers, redirect: 'manual', signal: AbortSignal.timeout(merchantTimeoutMs({ validBefore: message.validBefore, blockTime: sendBlockTime })) });
    const { text, over } = await readCapped(res, PAID_ANSWER_MAX_BYTES);
    const answer = { status: res.status, headers: Object.fromEntries(res.headers), body: text, ...(over && { truncated: true }) };
    try {
      verdict = classifyRetry(answer);
    } catch {
      // A fixed reason: the parser's message would quote the merchant's header.
      verdict = { kind: 'unclear', reason: "the merchant's payment header can't be read" };
    }
    // A process that stalled after markSending and the resume that took over can both send this
    // authorization; it settles once. An answer that may hold the resource must not be replaced by
    // one that doesn't: fetching it again would pay again.
    const rank = (a) => {
      try {
        if (classifyRetry(a).kind === 'paid') return 2;
      } catch {}
      return a.status >= 200 && a.status < 300 ? 1 : 0;
    };
    await run.saveUnless('retry-answer.json', answer, (saved) => rank(saved) > rank(answer));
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
// The real chain: the merchant's EVM chain over JSON-RPC, with the real @x402/evm verify on a read-only signer.

const eip3009Token = new Interface([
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

const chainIdOf = (network) => Number(network.split(':')[1]);

/**
 * The job's stock verify (chain.ts) on one RPC of `network`, as a function preSendVerify can call. It
 * throws when the RPC could not answer, so preSendVerify asks the next one; a refusal is the verify's
 * answer. `client` is the test seam.
 */
export function readOnlyVerifier(rpcUrl, { network, client } = {}) {
  const chain = defineChain({ id: chainIdOf(network), name: network, nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [rpcUrl] } } });
  // Above an approval hold, as GATEWAY_TIMEOUT_MS in atum/atum-gateway.mjs says; viem's default is 10 s.
  const pub = client ?? createPublicClient({ chain, transport: http(rpcUrl, { timeout: 90_000, retryCount: 0 }) });
  const verify = stockVerifier(pub, network);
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

/** The merchant's chain `network` and its EIP-3009 token `token`, read through `rpcs` in turn. */
export function evmChain({ network, token, rpcs }) {
  return {
    blockTime: () => firstAnswer(rpcs, async (url) => Number((await rpc(url, 'eth_getBlockByNumber', ['latest', false])).timestamp)),
    verifiers: () => rpcs.map((url) => readOnlyVerifier(url, { network })),
    authorizationState: (from, nonce) => firstAnswer(rpcs, async (url) => {
      const data = await rpc(url, 'eth_call', [{ to: token, data: eip3009Token.encodeFunctionData('authorizationState', [from, nonce]) }, 'latest']);
      return eip3009Token.decodeFunctionResult('authorizationState', data)[0];
    }),
    /** The token's EIP-712 name and version, which the merchant's entry must name. */
    tokenDomain: () => firstAnswer(rpcs, async (url) => {
      const view = async (fn) => eip3009Token.decodeFunctionResult(fn, await rpc(url, 'eth_call', [{ to: token, data: eip3009Token.encodeFunctionData(fn) }, 'latest']))[0];
      return { name: await view('name'), version: await view('version') };
    }),
  };
}
