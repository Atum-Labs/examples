#!/usr/bin/env node
// wallet-admin: the demo wallet's keys, setup, state and one-time Permit2 approve, from a laptop. The
// commands are the kit's (kit/wallets/privy/privy-wallet-admin.mjs), for the Arbitrum USDC wallet stack.mjs
// names; its header says what each does and reads. For this demo:
//
//   wallet-admin keys --only admin          the wallet admin's key; the agent's is made in Muse at install
//   wallet-admin setup                      with PRIVY_AGENT_PUBLIC_KEY, the public key the install printed
//   wallet-admin approve --amount <units>   the Permit2 allowance, at most 2 USDC: all the agent can deposit
//   wallet-admin status [--payment <id>...] balance, the Privy wallet as set up, and refunds waiting
//   wallet-admin balance                    USDC, allowance, ETH, payments covered (no Privy call)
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
