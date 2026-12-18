#!/usr/bin/env node
// wallet-admin: the demo wallet's state and its one-time Permit2 approve, from a laptop. The commands are
// the kit's (kit/wallets/privy/privy-wallet-admin.mjs), for the Arbitrum USDC wallet stack.mjs names.
//
//   wallet-admin balance                    USDC, allowance, ETH, payments covered (no Privy call)
//   wallet-admin status [--payment <id>...] balance, plus the Privy wallet as set up (demo policy) and refunds waiting:
//                                           the runs here plus each payment given (runs made in the agent)
//   wallet-admin policy                     gives the Privy wallet the demo policy: Permit2 deposits to the
//                                           settlement vault and the approve below, nothing else
//   wallet-admin approve --amount <units>   USDC approve(Permit2, amount) from the Privy wallet, at most 2 USDC
//                                           unless --force (above that the demo policy refuses it too)
//
// Config (env): PAYER_ADDRESS; optional ARBITRUM_RPC_URL, PAY_X402_RUNS; GATEWAY_URL for status (its
// refund scan; without it status exits 1); PRIVY_APP_ID, PRIVY_WALLET_ID and PRIVY_APP_SECRET (or
// PRIVY_AUTHORIZATION) for status, policy and approve. Exits 1 when something needs fixing.
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { walletAdmin } from './stack.mjs';

export const { main } = walletAdmin;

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
