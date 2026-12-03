#!/usr/bin/env node
// coinbase-wallet-admin: a Coinbase CDP server account's state, its CDP policy and its one-time Permit2
// approve, for paying from a shell with pay-x402 --signer coinbase. The commands are the kit's
// (kit/wallets/coinbase/coinbase-wallet-admin.mjs), for the Arbitrum USDC wallet stack.mjs names.
//
//   coinbase-wallet-admin balance                    USDC, allowance, ETH, payments covered (no Coinbase call)
//   coinbase-wallet-admin status [--payment <id>...] balance, plus the account's CDP policy and refunds waiting
//   coinbase-wallet-admin policy                     gives the account the demo policy: Permit2 deposits to the
//                                                    settlement vault and the approve below, nothing else
//   coinbase-wallet-admin approve --amount <units>   USDC approve(Permit2, amount), at most 2 USDC unless --force
//
// Config (env): PAYER_ADDRESS; optional ARBITRUM_RPC_URL, PAY_X402_RUNS; GATEWAY_URL for status;
// CDP_API_KEY_ID, CDP_API_KEY_SECRET, CDP_WALLET_SECRET for status, policy and approve. Exits 1 when
// something needs fixing.
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { coinbaseWalletAdmin } from '../kit/wallets/coinbase/coinbase-wallet-admin.mjs';
import { WALLET_LIMITS } from './stack.mjs';

export const { main } = coinbaseWalletAdmin(WALLET_LIMITS);

// import.meta.url has its symlinks resolved and process.argv[1] doesn't: compare the real paths.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main().then(
    (code) => process.exit(code),
    (err) => {
      console.error(err.message);
      process.exit(2);
    },
  );
}
