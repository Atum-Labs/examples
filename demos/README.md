# Demos

A demo is an end-to-end solution: a named agent, wallet, and merchant outside Atum, with one of the [jobs](../jobs) doing the payment between them. Each demo is named for its stack and is a standalone directory with its own README.

Demos are not jobs:

- **CI does not run them.** The root `npm test` and CI skip them, because they depend on accounts and services outside this repository. Each demo's own tests run offline.
- **They can move real funds.** Each README says which network it runs on and what you need before you start.
- **They are not the source of truth.** For how a payment works, follow the job a demo is built on.

| Demo | Agent | Wallet | Merchant | Job |
| --- | --- | --- | --- | --- |
| [`muse-privy-x402`](muse-privy-x402) | Muse | Privy server wallet, USDC on Arbitrum | you.com search API, x402 on Base, mainnet | [`x402-make-payments-standard-scheme`](../jobs/x402-make-payments-standard-scheme) |

Demos are built from the [demo kit](kit): the purchase flow, run records, and the agent's command are the same for every stack, with adapters for each agent, wallet and merchant protocol. A new demo is a folder with a `stack.mjs` that picks those parts and names its chains, tokens and limits. The kit's README says how.
