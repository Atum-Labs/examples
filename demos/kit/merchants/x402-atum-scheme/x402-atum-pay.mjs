// Paying an x402 merchant on Atum's scheme (atum-escrow). The payer only signs a Permit2 deposit: the
// merchant's facilitator, Atum's, submits the payment, and the settlement operator pays the merchant
// directly. Everything here is the x402-make-payments-atum-scheme job's own code; this file wires it to a
// signer from a kit wallet adapter, so a demo pays the way the job does.
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const JOB = new URL('../../../../jobs/x402-make-payments-atum-scheme/', import.meta.url);
const jobRequire = createRequire(new URL('package.json', JOB));
const load = async (name) => import(pathToFileURL(jobRequire.resolve(name)).href);

/**
 * Pays `url` once, under `purchaseId`, with `signer` ({ getAddress(), signTypedData(domain, types, message) }).
 * The 402's escrow and roles are checked against `gateway` before anything is signed. `maxAttempts` bounds
 * the job's re-attempts while the payment is still settling; each re-attempt signs again, so a signer that
 * asks a person should keep it low. Returns the merchant's final response; throws what the job throws.
 */
export async function payAtumScheme({ url, signer, gateway, purchaseId, maxAttempts, intervalMs }) {
  if (!purchaseId) throw new Error('a purchase id is required: it is what keeps a re-attempt from paying twice');
  const [{ x402Client }, { AtumEscrowClientScheme, atumGatewayTrust }, { wrapFetchWithAtumPayment }, { payPurchase }] = await Promise.all([
    load('@x402/fetch'),
    load('@atumlabs/x402-atum-escrow/client'),
    load('@atumlabs/x402-atum-escrow/fetch'),
    import(new URL('src/purchase.ts', JOB).href),
  ]);
  const client = new x402Client();
  client.register('eip155:*', new AtumEscrowClientScheme({ signer, trust: atumGatewayTrust({ gateways: [gateway] }) }));
  const pay = wrapFetchWithAtumPayment(fetch, client);
  return payPurchase(() => pay(url, {}, { paymentIdentifier: purchaseId }), { maxAttempts, intervalMs });
}

/** The job's description of an error, with its cause. */
export async function describeAtumError(err) {
  const { describeError } = await import(new URL('src/purchase.ts', JOB).href);
  return describeError(err);
}
