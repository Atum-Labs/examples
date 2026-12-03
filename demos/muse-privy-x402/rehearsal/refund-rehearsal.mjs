// Rehearsal of refund-admin against the real Arbitrum escrow, on an anvil fork of Arbitrum mainnet:
// - the fixture's deposit is planted in the escrow's storage (its ActiveDeposit hash at the deposit id), so the
//   escrow holds a deposit whose releaser is the fixture's code-less test key and whose refund pays the demo wallet;
// - a stub gateway answers the payment's status as refund_available with the fixture's refund signature (made by
//   veri-fill's own CreateV2RefundMessage).
//
// Case 1: refund-admin --send -> mined, Refunded event, the demo wallet's USDC up by the amount, exit 0.
// Case 2: refund-admin again (dry run) -> "already refunded in <the case 1 tx>", exit 0.
// Then it records what the real escrow did, for the unit tests: the calldata it accepted
// (fixtures/refund-calldata.hex) and the revert data of the refusals refund-admin decodes
// (fixtures/refund-reverts.json).
//
// Run: node rehearsal/refund-rehearsal.mjs   (needs anvil; forks https://arb1.arbitrum.io/rpc)
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { AbiCoder, Interface, Wallet, keccak256, toBeHex, zeroPadValue } from 'ethers';
import { main } from '../refund-admin.mjs';
import { parseRefundPrehash, refundCalldata, refundChain } from '../../kit/refunds/refund-admin.mjs';
import { REFUND_SOURCE } from '../stack.mjs';

const ARBITRUM_ESCROW = refundChain(REFUND_SOURCE).escrow;

const FORK_URL = process.env.FORK_URL ?? 'https://arb1.arbitrum.io/rpc';
const PORT = Number(process.env.REHEARSAL_PORT ?? 18546);
const RPC = `http://127.0.0.1:${PORT}`;
const FIXTURES = new URL('../fixtures/', import.meta.url);
const fixture = (name) => JSON.parse(readFileSync(new URL(`${name}.json`, FIXTURES), 'utf8'));

// Escrow storage: mapping(bytes32 depositId => bytes32 activeDepositHash) s_activeDepositHashes is slot 9.
const DEPOSIT_HASHES_SLOT = 9n;
const usdc = new Interface(['function balanceOf(address) view returns (uint256)']);
const escrow = new Interface(['function getDepositHash(bytes32) view returns (bytes32)']);

async function rpc(method, params = []) {
  const res = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const body = await res.json();
  if (body.error) throw Object.assign(new Error(`${method}: ${body.error.message}`), { data: body.error.data });
  return body.result;
}

async function startAnvil() {
  try {
    await rpc('eth_chainId');
    throw new Error(`port ${PORT} already answers JSON-RPC; refusing to touch another chain`);
  } catch (err) {
    if (String(err.message).includes('refusing')) throw err;
  }
  const anvil = spawn('anvil', ['--fork-url', FORK_URL, '--port', String(PORT), '--retries', '10', '--fork-retry-backoff', '1000', '--compute-units-per-second', '100'], { stdio: ['ignore', 'ignore', 'inherit'] });
  for (let i = 0; i < 60; i++) {
    try {
      if ((await rpc('eth_chainId')) !== '0xa4b1') { anvil.kill(); throw new Error('not Arbitrum'); }
      return anvil;
    } catch (err) {
      if (err.message === 'not Arbitrum') throw err;
      await sleep(500);
    }
  }
  anvil.kill();
  throw new Error('anvil did not start');
}

/** keccak256(abi.encode(ActiveDeposit)) for a witness, in ActiveDeposit's field order (IEscrow.sol). */
function activeDepositHash(w) {
  return keccak256(AbiCoder.defaultAbiCoder().encode(
    ['address', 'bytes32', 'bytes32', 'bytes32', 'address', 'uint256', 'uint256', 'address', 'address', 'address'],
    [w.depositor, w.quoteHash, w.depositRequestHash, w.destinationHash, w.token, w.amount, w.feeAmount, w.reserver, w.releaser, w.settler],
  ));
}

/** Makes the escrow hold `witness`'s deposit, as if it had been deposited and reserved. */
async function plantDeposit(witness) {
  const slot = keccak256(AbiCoder.defaultAbiCoder().encode(['bytes32', 'uint256'], [witness.depositId, DEPOSIT_HASHES_SLOT]));
  await rpc('anvil_setStorageAt', [ARBITRUM_ESCROW, slot, activeDepositHash(witness)]);
  const stored = await rpc('eth_call', [{ to: ARBITRUM_ESCROW, data: escrow.encodeFunctionData('getDepositHash', [witness.depositId]) }, 'latest']);
  assert.equal(stored, activeDepositHash(witness), 'the planted deposit hash reads back through getDepositHash');
}

const usdcOf = async (token, owner) => BigInt(await rpc('eth_call', [{ to: token, data: usdc.encodeFunctionData('balanceOf', [owner]) }, 'latest']));

/** The revert data of calling refund with this calldata. */
async function revertData(data) {
  try {
    await rpc('eth_call', [{ to: ARBITRUM_ESCROW, data }, 'latest']);
  } catch (err) {
    return err.data;
  }
  throw new Error('the call did not revert');
}

const available = fixture('refund-available');
const { variants } = fixture('refund-available-variants');
const { witness } = parseRefundPrehash(available.refund_signature.message_prehash);

const anvil = await startAnvil();
const gateway = createServer((req, res) => {
  const body = req.url === `/v1/payments/${available.payment_id}/status` ? status : null;
  res.writeHead(body ? 200 : 404, { 'content-type': 'application/json' }).end(JSON.stringify(body ?? { error: 'Payment not found' }));
});
let status;
try {
  await new Promise((resolve) => gateway.listen(0, '127.0.0.1', resolve));
  const forkBlock = Number(BigInt(await rpc('eth_blockNumber')));
  // The deposit "happened" at the fork block, so the Refunded lookup scans the fork's own blocks only.
  status = { ...available, transactions: { deposit: { ...available.transactions.deposit, block_number: forkBlock } } };

  // Anvil's default accounts carry EIP-7702 code on Arbitrum, which the escrow would check with ERC-1271: the
  // fixture's releaser must have none.
  assert.equal(await rpc('eth_getCode', [witness.releaser, 'latest']), '0x', 'the fixture releaser has no code');
  const submitter = Wallet.createRandom();
  await rpc('anvil_setBalance', [submitter.address, toBeHex(10n ** 16n)]);
  await plantDeposit(witness);

  const env = {
    PAYER_ADDRESS: witness.depositor,
    GATEWAY_URL: `http://127.0.0.1:${gateway.address().port}`,
    ARBITRUM_RPC_URL: RPC,
    PAY_X402_RUNS: mkdtempSync(path.join(tmpdir(), 'refund-rehearsal-')),
    REFUND_SUBMITTER_KEY: submitter.privateKey,
  };
  const runAdmin = async (argv) => {
    const printed = [];
    const code = await main(argv, env, { allowLocalRpc: true, pollMs: 200, print: (line) => printed.push(line) });
    const text = printed.join('\n');
    console.log(`--- refund-admin ${argv.join(' ')} -> exit ${code}\n${text}`);
    return { code, text };
  };

  // Case 1.
  const before = await usdcOf(witness.token, witness.depositor);
  const sent = await runAdmin(['--payment', available.payment_id, '--send']);
  assert.equal(sent.code, 0);
  const [, hash] = sent.text.match(/refunded in https:\/\/arbiscan.io\/tx\/(0x[0-9a-f]{64}): Refunded 5000 of /);
  assert.equal(await usdcOf(witness.token, witness.depositor), before + witness.amount, 'the demo wallet got the deposit back');
  assert.equal(await rpc('eth_call', [{ to: ARBITRUM_ESCROW, data: escrow.encodeFunctionData('getDepositHash', [witness.depositId]) }, 'latest']), zeroPadValue('0x', 32), 'the escrow no longer holds it');
  const tx = await rpc('eth_getTransactionByHash', [hash]);
  assert.equal(tx.to.toLowerCase(), ARBITRUM_ESCROW.toLowerCase());
  assert.equal(tx.input, refundCalldata(witness, available.refund_signature.signature));

  // Case 2.
  const again = await runAdmin(['--payment', available.payment_id]);
  assert.equal(again.code, 0);
  assert.match(again.text, new RegExp(`already refunded in https://arbiscan.io/tx/${hash}: nothing sent`));

  // What the real escrow refused, each built so that only the named check fails.
  const reverts = { DepositNotFound: await revertData(tx.input) };
  await plantDeposit(witness);
  reverts.InvalidSignature = await revertData(refundCalldata(witness, variants['other-signer'].refund_signature.signature));
  reverts.InvalidWitnessValues = await revertData(refundCalldata({ ...witness, amount: witness.amount + 1n }, available.refund_signature.signature));
  reverts.QuoteHashCannotBeEmpty = await revertData(refundCalldata({ ...witness, quoteHash: zeroPadValue('0x', 32) }, available.refund_signature.signature));

  writeFileSync(new URL('refund-calldata.hex', FIXTURES), `${tx.input}\n`);
  writeFileSync(new URL('refund-reverts.json', FIXTURES), `${JSON.stringify({
    _source: `refund-rehearsal.mjs on an anvil fork of Arbitrum mainnet at block ${forkBlock}, escrow ${ARBITRUM_ESCROW}: the revert data of Escrow.refund`,
    ...reverts,
  }, null, 2)}\n`);
  console.log(`rehearsal passed: refund ${hash} on the fork at block ${forkBlock}; fixtures/refund-calldata.hex and fixtures/refund-reverts.json written`);
} finally {
  gateway.close();
  anvil.kill();
}
