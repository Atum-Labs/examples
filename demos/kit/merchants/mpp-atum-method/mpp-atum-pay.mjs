// Paying an MPP merchant on Atum's method (atum-escrow). The payer only signs a Permit2 deposit into an
// MPP credential: the merchant verifies it and submits it to Atum, and the settlement operator pays the
// merchant directly. Everything here is the mpp-make-payments job's own code; this file wires it to a
// signer from a kit wallet adapter, so a demo pays the way the job does.
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const JOB = new URL('../../../../jobs/mpp-make-payments/', import.meta.url);
const jobRequire = createRequire(new URL('package.json', JOB));
const load = async (name) => import(pathToFileURL(jobRequire.resolve(name)).href);
const jobModule = (file) => import(new URL(`src/${file}`, JOB).href);

/**
 * Pays the merchant at `merchantUrl` once, under `purchaseId`, with `signer` (a SenderSigner:
 * { network?, sign(signedMessage) → { signature } }) for the depositor `account`. The challenge's escrow and
 * roles are checked against `gateway` before anything is signed. `maxAttempts` bounds the job's re-attempts
 * while the payment is still settling; each re-attempt signs again, so a signer that asks a person should
 * keep it low. Returns the merchant's final response; throws what the job throws.
 */
export async function payAtumMpp({ merchantUrl, signer, account, gateway, purchaseId, maxAttempts, intervalMs }) {
  if (!purchaseId) throw new Error('a purchase id is required: it is what keeps a re-attempt from paying twice');
  const [{ Mppx }, { registerClient, atumGatewayTrust }, { purchaseAttempt, resourceUrlFor }, { payPurchase }] = await Promise.all([
    load('mppx/client'),
    load('@atumlabs/mppx-atum-escrow/client'),
    jobModule('attempt.ts'),
    jobModule('purchase.ts'),
  ]);
  const method = registerClient({ signer, account, trust: atumGatewayTrust({ gateways: [gateway] }) });
  const mppx = Mppx.create({ methods: [method] });
  return payPurchase(purchaseAttempt(mppx, resourceUrlFor(merchantUrl, purchaseId)), { maxAttempts, intervalMs });
}

/** The merchant's Payment-Receipt header, decoded as mppx reads it, or undefined when there is none. */
export async function readMppReceipt(response) {
  const header = response.headers.get('payment-receipt');
  if (!header) return undefined;
  const { Receipt } = await load('mppx');
  return Receipt.deserialize(header);
}

/** An explorer link for a transaction, as the job prints it (the bare hash on a chain it has no explorer for). */
export async function mppTxLink(chainId, hash) {
  return (await jobModule('display.ts')).txLink(chainId, hash);
}

/** The job's description of an error, with its cause. */
export async function describeMppError(err) {
  return (await jobModule('purchase.ts')).describeError(err);
}
