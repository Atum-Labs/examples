// Tests for paying on Atum's MPP method, against the mpp-accept-payments job's merchant in stub mode (no funds).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { Wallet } from 'ethers';
import { payAtumMpp, readMppReceipt } from './mpp-atum-pay.mjs';

const MERCHANT = fileURLToPath(new URL('../../../../jobs/mpp-accept-payments/', import.meta.url));

async function stubMerchant(port) {
  const child = spawn(process.execPath, ['node_modules/tsx/dist/cli.mjs', 'src/merchant.ts'], { cwd: MERCHANT, env: { ...process.env, PORT: String(port) }, stdio: ['ignore', 'pipe', 'inherit'] });
  let out = '';
  child.stdout.on('data', (chunk) => { out += chunk; });
  while (!out.includes('Merchant listening')) {
    if (child.exitCode !== null) throw new Error(`the stub merchant exited: ${out}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return { base: `http://127.0.0.1:${port}`, stop: async () => { child.kill(); await once(child, 'exit'); } };
}

test('payAtumMpp pays the stub merchant with one Permit2 deposit signed by a SenderSigner', async () => {
  const merchant = await stubMerchant(4130);
  try {
    const wallet = Wallet.createRandom();
    const signed = [];
    const signer = {
      async sign(signedMessage) {
        const { domain, types, message, primaryType } = JSON.parse(signedMessage.message_prehash);
        signed.push(primaryType);
        return { signature: await wallet.signTypedData(domain, types, message) };
      },
    };
    const res = await payAtumMpp({ merchantUrl: `${merchant.base}/paid`, signer, account: wallet.address, gateway: merchant.base, purchaseId: `kit-test-${Date.now()}`, maxAttempts: 1 });
    assert.equal(res.status, 200);
    assert.deepEqual(signed, ['PermitWitnessTransferFrom']);
    assert.match((await readMppReceipt(res)).paymentId, /^pay_stub_/);
  } finally {
    await merchant.stop();
  }
});

test('payAtumMpp refuses to pay without a purchase id', async () => {
  await assert.rejects(payAtumMpp({ merchantUrl: 'http://127.0.0.1:1/paid', signer: {}, account: '0x', gateway: 'http://127.0.0.1:1' }), /purchase id is required/);
});
