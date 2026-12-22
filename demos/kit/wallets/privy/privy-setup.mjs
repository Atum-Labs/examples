// The demo's Privy wallet as the owner-key setup leaves it, and the setup itself. The wallet admin's
// key owns the wallet and both policies, through a key quorum of that key alone. The agent's key is the
// wallet's one additional signer, through a key quorum of its own, held to the deposit-only policy. The
// wallet's own policy, which Privy applies to the owner, allows only the approve. Once the wallet is
// owned, Privy takes a change to any of this only with the wallet admin's signature: the app secret
// alone, which the agent's requests carry, can't make one.
import { createHash, createPublicKey } from 'node:crypto';
import { getAddress } from 'ethers';
import { canonicalJson } from './privy-auth.mjs';
import { policyProblems } from './privy-policy.mjs';

const FIX = 'run wallet-admin setup';

// Privy documents public keys as base64 SPKI DER; PEM is read too, so a format change alone isn't a mismatch.
function spki(text) {
  try {
    const key = /BEGIN/.test(text) ? createPublicKey(text) : createPublicKey({ key: Buffer.from(text, 'base64'), format: 'der', type: 'spki' });
    return key.export({ format: 'der', type: 'spki' }).toString('base64');
  } catch {
    return undefined;
  }
}

/** Whether `quorum`, as Privy answers it, is `publicKey` alone: one key, which alone signs, and no users or nested quorums. */
export function isKeyAlone(quorum, publicKey) {
  const keys = quorum?.authorization_keys ?? [];
  return keys.length === 1 && spki(keys[0].public_key) === publicKey && (quorum.authorization_threshold ?? 1) === 1
    && !quorum.user_ids?.length && !quorum.key_quorum_ids?.length;
}

/**
 * The Privy wallet and what it points to: { wallet, owner, signers: [{ id, quorum, policies }], policies }.
 * `call` sends one request to Privy and returns its JSON answer.
 */
export async function readSetup(call, walletId) {
  const wallet = await call({ path: `/v1/wallets/${walletId}`, what: 'wallet read' });
  const quorum = (id) => call({ path: `/v1/key_quorums/${id}`, what: `read of key quorum ${id}` });
  const policies = (ids) => Promise.all((ids ?? []).map((id) => call({ path: `/v1/policies/${id}`, what: `read of policy ${id}` })));
  return {
    wallet,
    owner: wallet.owner_id ? await quorum(wallet.owner_id) : null,
    signers: await Promise.all((wallet.additional_signers ?? []).map(async (s) => ({ id: s.signer_id, quorum: await quorum(s.signer_id), policies: await policies(s.override_policy_ids) }))),
    policies: await policies(wallet.policy_ids),
  };
}

/**
 * What is wrong with `setup` (readSetup's) against the demo's: `admin` and `agent` are the keys
 * ({ file, publicKey }), `deposit` and `approve` the policies (depositPolicy, approvePolicy).
 */
export function setupProblems({ wallet, owner, signers, policies }, { payer, admin, agent, deposit, approve }) {
  const problems = [];
  if (getAddress(wallet.address) !== getAddress(payer)) problems.push(`the Privy wallet is ${wallet.address}, not PAYER_ADDRESS ${payer}`);
  if (!wallet.owner_id) problems.push(`the Privy wallet has no owner, so the app secret alone can change it: ${FIX}`);
  else if (!isKeyAlone(owner, admin.publicKey)) problems.push(`the Privy wallet's owner ${wallet.owner_id} is not the wallet admin's key (${admin.file}) alone, and setup changes nothing on a wallet it doesn't own`);
  // A policy the wallet's owner doesn't own can be changed with the app secret alone.
  const owned = (policy, label) => (wallet.owner_id && policy.owner_id !== wallet.owner_id ? [`${label} ${policy.id} is not owned by the wallet's owner, so the app secret alone can change it: ${FIX}`] : []);
  if (signers.length !== 1) {
    problems.push(`the Privy wallet has ${signers.length} additional signers; the demo wallet has one, the agent's key: ${FIX}`);
  } else {
    const [signer] = signers;
    if (!isKeyAlone(signer.quorum, agent.publicKey)) problems.push(`the Privy wallet's additional signer ${signer.id} is not the agent's key (${agent.file}) alone: ${FIX}`);
    // Privy holds an additional signer to its own policies only; with none, the agent's key could sign anything.
    if (signer.policies.length !== 1) problems.push(`the agent's key on the Privy wallet is held to ${signer.policies.length} policies; the demo's is held to one, deposits only: ${FIX}`);
    else problems.push(...policyProblems(signer.policies[0], deposit, "the agent's policy"), ...owned(signer.policies[0], "the agent's policy"));
  }
  if (policies.length !== 1) problems.push(`the Privy wallet has ${policies.length} policies; the demo wallet has one, the approve only: ${FIX}`);
  else problems.push(...policyProblems(policies[0], approve, "the Privy wallet's policy"), ...owned(policies[0], "the Privy wallet's policy"));
  return problems;
}

/**
 * Sets the Privy wallet up as the demo needs, making only what is missing and changing the wallet
 * once, then reads it back. Nothing to do when it already is; refuses, changing nothing, a wallet not at
 * `payer` or owned by anything but the wallet admin's key. `admin` is { file, key, publicKey }.
 */
export async function setUp({ call, walletId, payer, admin, agent, deposit, approve }) {
  const expected = { payer, admin, agent, deposit, approve };
  const before = await readSetup(call, walletId);
  if (getAddress(before.wallet.address) !== getAddress(payer)) throw new Error(`PRIVY_WALLET_ID ${walletId} is ${before.wallet.address}, not PAYER_ADDRESS ${payer}: nothing was changed`);
  if (!setupProblems(before, expected).length) return { changed: false, setup: before };
  const owned = Boolean(before.wallet.owner_id);
  if (owned && !isKeyAlone(before.owner, admin.publicKey)) {
    throw new Error(`the Privy wallet's owner ${before.wallet.owner_id} is not the wallet admin's key (${admin.file}) alone: setup changes nothing on a wallet it doesn't own`);
  }

  // The idempotency key comes from the wallet as it stands and the body, so a re-run after a lost answer
  // gets what Privy made the first time, not a second one (Privy keeps a key for 24 hours), while a
  // re-run that repairs a wallet setup changed makes anew what it replaces.
  const { owner_id: ownerNow, additional_signers: signersNow, policy_ids: policiesNow } = before.wallet;
  const now = canonicalJson({ ownerNow, signersNow, policiesNow });
  const create = async (path, what, body) => {
    const key = `atum-demo-${createHash('sha256').update(`${walletId} ${now} ${path} ${canonicalJson(body)}`).digest('hex').slice(0, 40)}`;
    return (await call({ method: 'POST', path, body, what, headers: { 'privy-idempotency-key': key } })).id;
  };
  const quorum = (publicKey, name) => create('/v1/key_quorums', `create of the key quorum "${name}"`, { public_keys: [publicKey], authorization_threshold: 1, display_name: name });
  const ownerId = owned ? before.wallet.owner_id : await quorum(admin.publicKey, 'Atum demo wallet admin');
  const signer = before.signers.find((s) => isKeyAlone(s.quorum, agent.publicKey));
  const agentId = signer?.id ?? await quorum(agent.publicKey, 'Atum demo agent');
  const fits = (list, policy) => list?.length === 1 && list[0].owner_id === ownerId && !policyProblems(list[0], policy, '').length;
  const depositId = fits(signer?.policies, deposit) ? signer.policies[0].id : await create('/v1/policies', "create of the agent's policy", { ...deposit, owner_id: ownerId });
  const approveId = fits(before.policies, approve) ? before.policies[0].id : await create('/v1/policies', "create of the wallet's policy", { ...approve, owner_id: ownerId });

  await call({
    method: 'PATCH',
    path: `/v1/wallets/${walletId}`,
    body: { ...(owned ? {} : { owner_id: ownerId }), additional_signers: [{ signer_id: agentId, override_policy_ids: [depositId] }], policy_ids: [approveId] },
    what: 'wallet update',
    signWith: owned ? admin.key : undefined,
  });
  const after = await readSetup(call, walletId);
  const left = setupProblems(after, expected);
  if (left.length) throw new Error(`Privy took the wallet update, but the wallet is still not as the demo needs: ${left.join('; ')}`);
  return { changed: true, setup: after };
}
