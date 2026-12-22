// The kit's one JSON-RPC client, for every chain read and send: the wallet admin's, refund-admin's and the
// merchant adapter's. It backs off on the rate limits public RPCs answer, and names the chain and the host
// in what it throws, never the URL's path, where a provider's API key often sits.
import { setTimeout as sleep } from 'node:timers/promises';

/** A JSON-RPC error answer. A revert carries its data. */
export class RpcError extends Error {
  constructor(method, error) {
    super(`${method}: ${error.message}`);
    this.code = error.code;
    this.data = error.data;
    // Geth-style nodes answer a revert with code 3; others only say so in the message.
    this.isRevert = error.code === 3 || /revert/i.test(String(error.message));
  }
}

/** No usable answer from the RPC: unreachable, timed out, an HTTP error, or not JSON-RPC. */
export class RpcUnavailable extends Error {}

/** A rate limit answered as a JSON-RPC error. Narrow on purpose: "exceeds block gas limit" is not one. */
const RATE_LIMITED = /rate.?limit|too many requests|\b429\b/i;

/**
 * A JSON-RPC call to `url`: its result, or an RpcError for an error answer, or RpcUnavailable when nothing
 * usable came back. An HTTP 429, or an error answer saying it's rate-limited, is tried again up to `retries`
 * times, `backoffMs` doubling each time. `chainName` and `rpcSetting` go into the messages.
 */
export async function jsonRpc(url, method, params = [], { chainName = 'chain', rpcSetting, timeoutMs = 30_000, retries = 4, backoffMs = 500 } = {}) {
  const host = new URL(url).host;
  const rpcAt = `the ${chainName} RPC at ${host}`;
  const other = rpcSetting ? `re-run, or set ${rpcSetting} to another ${chainName} RPC` : 're-run';
  for (let attempt = 0; ; attempt += 1) {
    const again = attempt < retries;
    let res;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      if (err.name === 'TimeoutError') throw new RpcUnavailable(`no answer from ${rpcAt} for ${method} within ${timeoutMs / 1000} s: re-run`);
      throw Object.assign(
        new RpcUnavailable(`couldn't reach ${rpcAt} for ${method} (${err.cause?.code ?? err.message}): allow network access to ${host}, then run the command again`),
        { unreachable: host },
      );
    }
    if (res.status === 429 && again) {
      await sleep(backoffMs * 2 ** attempt);
      continue;
    }
    if (!res.ok) throw new RpcUnavailable(`${rpcAt} answered ${method} with HTTP ${res.status}: ${other}`);
    const body = await res.json().catch(() => undefined);
    if (!body || typeof body !== 'object') throw new RpcUnavailable(`${rpcAt} answered ${method} with something other than JSON-RPC: ${other}`);
    if (body.error) {
      const error = new RpcError(method, body.error);
      if (again && !error.isRevert && RATE_LIMITED.test(String(body.error.message))) {
        await sleep(backoffMs * 2 ** attempt);
        continue;
      }
      throw error;
    }
    return body.result;
  }
}
