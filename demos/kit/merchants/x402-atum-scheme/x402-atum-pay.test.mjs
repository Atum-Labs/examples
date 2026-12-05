// Tests for paying on Atum's x402 scheme, against the x402-accept-payments job's merchant in stub mode (no funds).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { Wallet } from 'ethers';
import { payAtumScheme } from './x402-atum-pay.mjs';

const MERCHANT = fileURLToPath(new URL('../../../../jobs/x402-accept-payments/', import.meta.url));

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

test('payAtumScheme pays the stub merchant with one Permit2 deposit signed by the given signer', async () => {
  const merchant = await stubMerchant(4120);
  try {
    const wallet = Wallet.createRandom();
    const signed = [];
    const signer = { getAddress: async () => wallet.address, signTypedData: async (domain, types, message) => { signed.push(Object.keys(types)); return wallet.signTypedData(domain, types, message); } };
    const res = await payAtumScheme({ url: `${merchant.base}/paid`, signer, gateway: merchant.base, purchaseId: `kit-test-${Date.now()}`, maxAttempts: 1 });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).status, 'fulfilled');
    assert.deepEqual(signed, [['PermitWitnessTransferFrom', 'TokenPermissions', 'DepositWitness']]);
  } finally {
    await merchant.stop();
  }
});

test('payAtumScheme refuses to pay without a purchase id', async () => {
  await assert.rejects(payAtumScheme({ url: 'http://127.0.0.1:1/paid', signer: {}, gateway: 'http://127.0.0.1:1' }), /purchase id is required/);
});
