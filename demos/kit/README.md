# Demo kit

The parts every demo stack shares. A demo picks an agent, a wallet and a merchant protocol; the kit runs the purchase between them. It requests a transfer authorization from Atum, pays the merchant with it, keeps a run record that a cut-off purchase resumes from without paying twice, and tells the agent its next step.

[`muse-privy-x402`](../muse-privy-x402) is built from it. A second stack (a shell skill paying from a raw key file) is built in the tests, in [`test/second-stack.test.mjs`](test/second-stack.test.mjs), and pays end to end against local stubs.

> Demo code, not a supported client. The payment itself is a [job](../../jobs): the kit imports it rather than copying it.

## What's in it

| Folder | What it does |
| --- | --- |
| `atum/` | The purchase flow (`purchase.mjs`): quote, prepare, sign, submit, wait for the transfer authorization, and resume. `atum-gateway.mjs` talks to the Payment Gateway. `deposit-check.mjs` holds the checks a wallet runs on a deposit before it signs. |
| `merchants/x402-standard-scheme/` | The merchant adapter for x402 merchants on the standard scheme (`exact`), built on the job [`x402-make-payments-standard-scheme`](../../jobs/x402-make-payments-standard-scheme). |
| `merchants/x402-atum-scheme/` | Pays x402 merchants on Atum's scheme (`atum-escrow`) with any signer that has `getAddress` and `signTypedData`. It runs the job [`x402-make-payments-atum-scheme`](../../jobs/x402-make-payments-atum-scheme)'s own client and re-attempt loop, from that job's installed packages. |
| `merchants/mpp-atum-method/` | Pays MPP merchants on Atum's method (`atum-escrow`) with any `SenderSigner` (`{ network?, sign(signedMessage) }`), the interface every kit wallet adapter's signer has. It runs the job [`mpp-make-payments`](../../jobs/mpp-make-payments)'s own purchase attempt and re-attempt loop, from that job's installed packages. |
| `wallets/privy/` | A Privy server wallet: the signer, the Privy policy that limits it, and the wallet admin's commands. |
| `wallets/coinbase/` | A Coinbase CDP server account: the signer, the CDP policy that limits it, and the wallet admin's commands. Each request is signed fresh with the API key and wallet secret, so it runs from a shell or a shell agent, not from an agent whose credentials are fixed headers, such as Muse. |
| `wallets/raw-key/` | A raw private key in a file, kept outside the app folder. |
| `wallets/wallet-state.mjs` | What every wallet admin reads and reports: the token balance, the Permit2 allowance, gas, contract code, and refunds waiting. |
| `runs/` | Run records, locks and heartbeats (`run-record.mjs`), and the rules that read a record into the agent's next step (`run-rules.mjs`). |
| `agent/` | The one command an agent skill runs (`skill-command.mjs`): `balance`, `preview`, `buy`, `resume` and `status`, each ending on one `next:` line. |
| `agents/muse/` | The Muse install: the archive and the messages that install a skill in Muse's sandbox. |
| `refunds/` | Submits the refund of a deposit whose transfer authorization was never used. |
| `text.mjs` | Amounts, explorer links, and merchant text made safe to print. |

## Building a stack

A demo is a folder beside this one. Its `stack.mjs` names everything that differs between stacks, and its entry points pass that to the kit:

1. **Name the chains and limits.** The source (where the payer deposits), the destination (where the merchant is paid), the most a payment may give the merchant, and the fulfillment proxy that can authorize.
2. **Pick a merchant adapter.** `x402Merchant({ destination, maxAmount, rpcs })` pays x402 merchants. A new protocol is a new adapter with the same shape (below).
3. **Pick a wallet adapter.** `privyWallet`, `coinbaseWallet`, `rawKeyWallet({ appDir })`, or a new one with the same shape. A new wallet signs only after `checkDeposit` in `atum/deposit-check.mjs` passes, and needs a plain account: Permit2 recovers the signature, so a smart contract wallet doesn't work.
4. **Build the purchase config** and hand it to `pay` and `resume` in `atum/purchase.mjs`, or to the agent command.
5. **Give the agent its command.** `skillCommand(stack)` in `agent/skill-command.mjs` takes the stack's settings checks, its wallet report, and how to build the purchase config.

The interfaces:

- **Merchant adapter:** `{ protocol, destination, executor, maxSourceAmount, read(url), decode(raw), select(request), params(selection, opts), preSignCheck(prepared, selection, opts), authorizedAt(fa), pay(opts), receipt(opts) }`. The purchase flow reads only `refused` and `asks` from a selection; the rest is the adapter's own.
- **Wallet adapter:** `{ kind, address(cfg), load(cfg) }`. `load` returns `{ address, signer }`, where `signer` is a SenderSigner for the payment gateway client. Throw a `UsageError` with reason `'setup'` for anything the payer's setup causes, so the agent is told to fix the setup rather than buy again.
- **Purchase config:** `{ gateway, proxy, sourceAsset, sourceLabel, runsDir, resumeCommand, merchant, wallet, env }`, plus an optional `quoteWindowSeconds` that replaces the merchant's quote window, for wallets where a person approves each deposit.

## Rules

- **Every kit file has its own name.** A Muse skill is one flat folder, so the bundler refuses two modules with one name. The kit's layout test checks kit files against each other and against the jobs' files.
- **A demo pins the kit's packages at the kit's versions.** Once shipped, the kit's files use the demo's `node_modules`. The layout test checks every demo that imports the kit.
- **The kit never imports from a demo.** What differs between stacks comes in through the stack's arguments.
- **Node 24.3 or later.** Node runs the job's TypeScript as is.

## Tests

```bash
npm ci
npm ci --prefix ../../jobs/x402-make-payments-standard-scheme
npm test
```

The tests run offline against stubs of the gateway, Privy, Coinbase, the merchant and the chains.
