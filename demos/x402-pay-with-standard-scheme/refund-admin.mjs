#!/usr/bin/env node
// refund-admin: submit the refund of a refund_available payment of the demo wallet to the settlement vault
// on Arbitrum, from a laptop. Not part of the Muse bundle: it reads a raw private key. The command is the
// kit's (kit/refunds/refund-admin.mjs).
//
//   node refund-admin.mjs --payment <0x+64 hex payment id> [--send]
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { main as refundMain, printable } from '../kit/refunds/refund-admin.mjs';
import { REFUND_SOURCE } from './stack.mjs';

/** refund-admin for the demo wallet's source chain; `deps` as the kit's main takes them. */
export const main = (argv = process.argv.slice(2), env = process.env, deps = {}) => refundMain(argv, env, { source: REFUND_SOURCE, ...deps });

// import.meta.url has its symlinks resolved and process.argv[1] doesn't: compare the real paths.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main().then(
    (code) => process.exit(code),
    // Not a setting to fix: main has already said anything it knows. Exit 1, look at it.
    (err) => {
      console.error(printable(`refund-admin stopped: ${err.message}`));
      process.exit(1);
    },
  );
}
