#!/usr/bin/env node
// pay-x402: pays an x402 merchant through Atum from a shell, by requesting a transfer authorization. The
// payer deposits on Arbitrum; the settlement operator signs an EIP-3009 transfer of its own Base USDC to
// the merchant, and this script hands that to the merchant as the x402 payment.
//
//   pay-x402 <url> --preview            the quote: what you pay, what the merchant gets, the fee
//   pay-x402 <url> [--signer raw|privy|coinbase]  pay the merchant and print its response
//   pay-x402 <url> --dry-run            prepare and check the payment, sign nothing
//   pay-x402 <url> --hold               pay the deposit but never send the authorization (refund demo)
//   pay-x402 <url> --new-purchase       pay even though an earlier run for this URL is unfinished
//   pay-x402 resume <run-dir>           continue a run that was cut off; never pays twice
//
// Config (env): GATEWAY_URL, FULFILLMENT_PROXY (required); PAYER_KEY_FILE (--signer raw), or
// PAYER_ADDRESS with the Privy credential (--signer privy) or the CDP keys (--signer coinbase);
// optional SOURCE_ASSET, SOURCE_LABEL, BASE_RPC_URLS, PAY_X402_RUNS.
// Demo code: built for the agent payment demo, not a supported client.
import path from 'node:path';
import { realpathSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { pay, resume } from '../kit/atum/purchase.mjs';
import { UsageError } from '../kit/runs/run-record.mjs';
import { privyWallet } from '../kit/wallets/privy/privy-wallet.mjs';
import { rawKeyWallet } from '../kit/wallets/raw-key/raw-key-wallet.mjs';
import { coinbaseWallet } from '../kit/wallets/coinbase/coinbase-wallet.mjs';
import { purchaseConfig } from './stack.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** The wallets the shell can pay with: a key file outside this folder, the demo's Privy wallet, or a Coinbase server account. */
export const WALLETS = { raw: rawKeyWallet({ appDir: HERE }), privy: privyWallet, coinbase: coinbaseWallet };

/** The purchase flow's cfg for the shell, paying with the wallet `signer` names. */
export function config(env = process.env, { signer = 'raw' } = {}) {
  const wallet = WALLETS[signer];
  if (!wallet) throw new UsageError(`unknown signer ${signer}`);
  return purchaseConfig(env, { wallet });
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      preview: { type: 'boolean' },
      'dry-run': { type: 'boolean' },
      hold: { type: 'boolean' },
      'new-purchase': { type: 'boolean' },
      signer: { type: 'string', default: 'raw' },
    },
  });
  const [first, second] = positionals;
  if (first === 'resume' && second) return (await resume(second, config(process.env, { signer: values.signer }))).code;
  if (first && first !== 'resume') {
    const opts = { preview: values.preview, dryRun: values['dry-run'], hold: values.hold, newPurchase: values['new-purchase'] };
    return (await pay(first, opts, config(process.env, { signer: values.signer }))).code;
  }
  throw new UsageError('usage: pay-x402 <url> [--preview | --dry-run | --hold] [--new-purchase] [--signer raw|privy|coinbase] | pay-x402 resume <run-dir>');
}

// import.meta.url has its symlinks resolved and process.argv[1] doesn't: compare the real paths.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    process.exitCode = await main();
  } catch (err) {
    console.error(err instanceof UsageError ? err.message : `error: ${err.message}`);
    process.exitCode = err instanceof UsageError ? 2 : 3;
  }
}
