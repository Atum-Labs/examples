// A fake of the Privy API the kit uses, as Privy documents it: wallets, key quorums, policies and a
// wallet's rpc. A change to a wallet with an owner needs a valid privy-authorization-signature from the
// owner's key, and its rpc one from the owner's or an additional signer's; a create with an idempotency
// key it has seen answers what it made the first time. Policies are stored, not enforced.
import { createPublicKey, verify } from 'node:crypto';
import { signaturePayload } from '../wallets/privy/privy-auth.mjs';

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/**
 * A Privy holding `wallet`, `quorums` and `policies` (by id), each as Privy answers it. `signTypedData`
 * (typed data as the rpc takes it, to a signature) answers an eth_signTypedData_v4.
 */
export function fakePrivyApi({ wallet, quorums = {}, policies = {}, signTypedData }) {
  const state = { wallets: { [wallet.id]: structuredClone(wallet) }, quorums: structuredClone(quorums), policies: structuredClone(policies) };
  const calls = [];
  const rpcs = [];
  const seen = new Map();
  const lose = new Set();
  let next = 0;
  const newId = (kind) => `${kind}${String((next += 1)).padStart(4, '0')}`;

  const signedBy = (quorumId, { method, url, body, headers }) => {
    const signatures = String(headers['privy-authorization-signature'] ?? '').split(',').filter(Boolean);
    const payload = Buffer.from(signaturePayload({ method, url, body, headers }));
    return state.quorums[quorumId]?.authorization_keys.some(({ public_key: key }) => signatures.some((s) =>
      verify('sha256', payload, createPublicKey({ key: Buffer.from(key, 'base64'), format: 'der', type: 'spki' }), Buffer.from(s, 'base64'))));
  };

  const handle = async ({ method, url, path, body, headers }) => {
    const [, kind, id, sub] = path.match(/^\/v1\/(wallets|key_quorums|policies)(?:\/([^/]+))?(?:\/(.+))?$/) ?? [];
    const store = { wallets: state.wallets, key_quorums: state.quorums, policies: state.policies }[kind];
    if (method === 'POST' && kind === 'wallets' && sub === 'rpc' && store[id]) {
      const wallet = store[id];
      const signer = wallet.owner_id && [wallet.owner_id, ...(wallet.additional_signers ?? []).map((s) => s.signer_id)].find((q) => signedBy(q, { method, url, body, headers }));
      if (wallet.owner_id && !signer) return json(401, { error: 'Invalid authorization signature', code: 'unauthorized' });
      rpcs.push({ body, signer: signer ?? null, headers });
      if (body.method === 'eth_signTypedData_v4') return json(200, { method: body.method, data: { signature: await signTypedData(body.params.typed_data), encoding: 'hex' } });
      return json(200, { method: body.method, data: { hash: `0x${'aa'.repeat(32)}`, caip2: body.caip2 } });
    }
    if (!store || sub) return json(404, { error: 'not found' });
    if (method === 'GET') return store[id] ? json(200, store[id]) : json(404, { error: `${kind} not found`, code: 'not_found' });
    if (method === 'POST' && !id) {
      const key = headers['privy-idempotency-key'];
      if (key && seen.has(key)) return json(200, seen.get(key));
      let made;
      if (kind === 'key_quorums') made = { id: newId('quorum'), authorization_keys: body.public_keys.map((k) => ({ public_key: k, display_name: null })), authorization_threshold: body.authorization_threshold ?? null, display_name: body.display_name ?? null, user_ids: null };
      else if (kind === 'policies') made = { ...body, id: newId('policy'), owner_id: body.owner_id ?? null, created_at: 1741833088894, rules: body.rules.map((r, i) => ({ id: `rule${i}`, ...r })) };
      else return json(404, { error: 'not found' });
      store[made.id] = made;
      if (key) seen.set(key, made);
      return json(200, made);
    }
    if (method === 'PATCH' && kind === 'wallets' && store[id]) {
      const owner = store[id].owner_id;
      if (owner && !signedBy(owner, { method, url, body, headers })) return json(401, { error: 'Invalid authorization signature', code: 'unauthorized' });
      for (const field of ['owner_id', 'additional_signers', 'policy_ids']) if (field in body) store[id][field] = body[field];
      return json(200, store[id]);
    }
    return json(404, { error: 'not found' });
  };

  const fetch = async (url, init = {}) => {
    const method = init.method ?? 'GET';
    const body = init.body === undefined ? undefined : JSON.parse(init.body);
    const path = new URL(url).pathname.replace(/^.*?(\/v1\/)/, '$1');
    const request = { method, url, path, body, headers: init.headers ?? {} };
    calls.push(request);
    const res = await handle(request);
    if (lose.delete(`${method} ${path}`)) throw Object.assign(new TypeError('fetch failed'), { cause: new Error('socket hang up') });
    return res;
  };

  return {
    fetch,
    state,
    calls,
    /** Each rpc Privy took: its body, headers and the key quorum whose key signed it (null on an ownerless wallet). */
    rpcs,
    writes: () => calls.filter((c) => c.method !== 'GET'),
    /** The next answer to `method path` is lost, after Privy has acted on it. */
    loseNext: (method, path) => lose.add(`${method} ${path}`),
  };
}
