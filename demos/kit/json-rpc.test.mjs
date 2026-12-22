// Tests for the kit's JSON-RPC client, against a local server that answers each request in turn.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { RpcError, RpcUnavailable, jsonRpc } from './json-rpc.mjs';

const OPTS = { chainName: 'Arbitrum', rpcSetting: 'ARBITRUM_RPC_URL', backoffMs: 1 };
const rpcError = (error) => [200, 'application/json', JSON.stringify({ jsonrpc: '2.0', id: 1, error })];
const result = (value) => [200, 'application/json', JSON.stringify({ jsonrpc: '2.0', id: 1, result: value })];
const TOO_MANY = [429, 'text/plain', 'Too Many Requests'];

/** Runs `fn(url)` against a server giving `answers` in turn (the last one from then on); returns what it threw or returned, and the request count. */
async function against(answers, fn) {
  let requests = 0;
  const server = createServer((req, res) => {
    const [status, type, body] = answers[Math.min(requests, answers.length - 1)];
    requests += 1;
    if (status === null) return;
    res.writeHead(status, { 'content-type': type }).end(body);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const outcome = await fn(`http://127.0.0.1:${server.address().port}/v2/secret-api-key`).then((value) => ({ value }), (err) => ({ err }));
    return { ...outcome, requests };
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

test('an RPC answering 429 twice and then a result gives the result', async () => {
  const { value, err, requests } = await against([TOO_MANY, TOO_MANY, result('0x2a')], (url) => jsonRpc(url, 'eth_blockNumber', [], OPTS));
  assert.equal(err, undefined);
  assert.equal(value, '0x2a');
  assert.equal(requests, 3);
});

test('an RPC answering a rate-limit error and then a result gives the result', async () => {
  const { value, requests } = await against([rpcError({ code: -32005, message: 'rate limit exceeded' }), result('0x2a')], (url) => jsonRpc(url, 'eth_blockNumber', [], OPTS));
  assert.equal(value, '0x2a');
  assert.equal(requests, 2);
});

test('an RPC that keeps answering 429 is tried five times, then named with its HTTP status', async () => {
  const { err, requests } = await against([TOO_MANY], (url) => jsonRpc(url, 'eth_blockNumber', [], OPTS));
  assert.ok(err instanceof RpcUnavailable);
  assert.match(err.message, /^the Arbitrum RPC at 127\.0\.0\.1:\d+ answered eth_blockNumber with HTTP 429: re-run, or set ARBITRUM_RPC_URL to another Arbitrum RPC$/);
  assert.equal(requests, 5);
});

// Only a rate limit is worth waiting out: each of these is the answer, given once.
for (const [name, answer, check] of [
  ['a revert whose reason mentions a rate limit', rpcError({ code: 3, message: 'execution reverted: rate limit exceeded', data: '0x08c379a0' }), (err) => {
    assert.ok(err instanceof RpcError);
    assert.equal(err.isRevert, true);
    assert.equal(err.code, 3);
    assert.equal(err.data, '0x08c379a0');
    assert.equal(err.message, 'eth_call: execution reverted: rate limit exceeded');
  }],
  ['"exceeds block gas limit"', rpcError({ code: -32000, message: 'exceeds block gas limit' }), (err) => {
    assert.ok(err instanceof RpcError);
    assert.equal(err.isRevert, false);
  }],
  ['an HTTP 403 (a network gate refusing the host)', [403, 'text/html', '<html>Forbidden</html>'], (err) => {
    assert.ok(err instanceof RpcUnavailable);
    assert.match(err.message, /answered eth_call with HTTP 403: re-run, or set ARBITRUM_RPC_URL/);
  }],
]) {
  test(`${name} is not tried again`, async () => {
    const { err, requests } = await against([answer, result('0x')], (url) => jsonRpc(url, 'eth_call', [], OPTS));
    check(err);
    assert.equal(requests, 1);
  });
}

test('an error page or a non-JSON-RPC answer names the chain and the host, never the URL\'s path', async () => {
  for (const [answer, what] of [[[503, 'text/plain', 'down'], 'HTTP 503'], [[200, 'text/html', '<html>sign in</html>'], 'something other than JSON-RPC'], [[200, 'application/json', 'null'], 'something other than JSON-RPC']]) {
    const { err } = await against([answer], (url) => jsonRpc(url, 'eth_getBalance', [], OPTS));
    assert.ok(err instanceof RpcUnavailable);
    assert.match(err.message, new RegExp(`^the Arbitrum RPC at 127\\.0\\.0\\.1:\\d+ answered eth_getBalance with ${what}: re-run, or set ARBITRUM_RPC_URL to another Arbitrum RPC$`));
    assert.doesNotMatch(err.message, /secret-api-key/);
  }
});

test('an RPC that does not answer in time is named, with the call and the time waited', async () => {
  const { err } = await against([[null]], (url) => jsonRpc(url, 'eth_chainId', [], { ...OPTS, timeoutMs: 50 }));
  assert.ok(err instanceof RpcUnavailable);
  assert.match(err.message, /^no answer from the Arbitrum RPC at 127\.0\.0\.1:\d+ for eth_chainId within 0\.05 s: re-run$/);
});

test('an unreachable RPC is named by its host, which the error carries for the network-access hint', async () => {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  const err = await jsonRpc(`http://127.0.0.1:${port}/v2/secret-api-key`, 'eth_chainId', [], OPTS).catch((e) => e);
  assert.ok(err instanceof RpcUnavailable);
  assert.equal(err.unreachable, `127.0.0.1:${port}`);
  assert.match(err.message, new RegExp(`^couldn't reach the Arbitrum RPC at 127\\.0\\.0\\.1:${port} for eth_chainId \\(ECONNREFUSED\\): allow network access`));
  assert.doesNotMatch(err.message, /secret-api-key/);
});
