# Demo kit

The parts every demo stack shares. A demo picks an agent, a wallet and a merchant protocol; the kit runs the purchase between them. It requests a transfer authorization from Atum, pays the merchant with it, keeps a run record that a cut-off purchase resumes from without paying twice, and tells the agent its next step.

[`x402-pay-with-standard-scheme`](../x402-pay-with-standard-scheme) is built from it. A second stack (a shell skill paying from a raw key file) is built in the tests, in [`test/second-stack.test.mjs`](test/second-stack.test.mjs), and pays end to end against local stubs.

> Demo code, not a supported client. The payment itself is a [job](../../jobs): the kit imports it rather than copying it.

## What's in it

| Folder | What it does |
| --- | --- |
| `atum/` | The purchase flow (`purchase.mjs`): quote, prepare, sign, submit, wait for the transfer authorization, and resume. `atum-gateway.mjs` talks to the Payment Gateway. `deposit-check.mjs` holds the checks a wallet runs on a deposit before it signs. |
| `merchants/x402-standard-scheme/` | The merchant adapter for x402 merchants on the standard scheme (`exact`), built on the job [`x402-make-payments-standard-scheme`](../../jobs/x402-make-payments-standard-scheme). |
| `wallets/privy/` | A Privy server wallet: the signer, the wallet admin's commands, and the Privy setup that holds the agent's key to deposits ([below](#the-privy-wallet)). |
| `wallets/wallet-state.mjs` | What every wallet admin reads and reports: the token balance, the Permit2 allowance, gas, and contract code. |
| `wallets/raw-key/` | A raw private key in a file, kept outside the app folder. |
| `runs/` | Run records, locks and heartbeats (`run-record.mjs`), the rules that read a record into the agent's next step (`run-rules.mjs`), and the refunds waiting that a wallet admin's `status` names (`refunds-waiting.mjs`). |
| `agent/` | The one command an agent skill runs (`skill-command.mjs`): `balance`, `preview`, `buy`, `resume` and `status`, each ending on one `next:` line. |
| `agents/muse/` | The Muse install: the archive and the messages that install a skill in Muse's sandbox. |
| `refunds/` | Submits the refund of a deposit whose transfer authorization was never used. |
| `text.mjs` | Amounts, explorer links, and merchant text made safe to print. |

## Building a stack

A demo is a folder beside this one. Its `stack.mjs` names everything that differs between stacks, and its entry points pass that to the kit:

1. **Name the chains and limits.** The source (where the payer deposits), the destination (where the merchant is paid), the most a payment may give the merchant, the fulfillment proxy that can authorize, and the deposit pins (below).
2. **Pick a merchant adapter.** `x402Merchant({ destination, maxAmount, rpcs })` pays x402 merchants. A new protocol is a new adapter with the same shape (below).
3. **Pick a wallet adapter.** `privyWallet`, `rawKeyWallet({ appDir })`, or a new one with the same shape. A new wallet's signer has a `forPayment` (the purchase flow refuses one without it) and signs only after `checkDeposit` in `atum/deposit-check.mjs` passes, and needs a plain account: Permit2 recovers the signature, so a smart contract wallet doesn't work.
4. **Build the purchase config** and hand it to `pay` and `resume` in `atum/purchase.mjs`, or to the agent command.
5. **Give the agent its command.** `skillCommand(stack)` in `agent/skill-command.mjs` takes the stack's settings checks, its wallet report, and how to build the purchase config.

The interfaces:

- **Merchant adapter:** `{ protocol, destination, executor, maxSourceAmount, read(url), decode(raw), select(request), params(selection, opts), preSignCheck(prepared, selection, opts), authorizedAt(fa), pay(opts), receipt(opts) }`. The purchase flow reads only `refused` and `asks` from a selection; the rest is the adapter's own.
- **Wallet adapter:** `{ kind, address(cfg), load(cfg) }`. `load` returns `{ address, signer }`, where `signer` is a SenderSigner for the payment gateway client. Throw a `UsageError` with reason `'setup'` for anything the payer's setup causes, so the agent is told to fix the setup rather than buy again.
- **Purchase config:** `{ gateway, proxy, sourceAsset, sourceLabel, depositPins, runsDir, resumeCommand, merchant, wallet, env }`, plus an optional `quoteWindowSeconds` that replaces the merchant's quote window, for wallets where a person approves each deposit.

### Deposit pins

Before a wallet signs, `checkDeposit` compares the deposit's escrow contract (the Permit2 spender), reserver (the settlement operator the contract pays) and releaser with the stack's `depositPins: { escrow, reserver, releaser }` for the source chain. They come from the stack, never from the gateway's `/v1/defaults`, where the SDK gets them: a wrong or intercepted gateway could otherwise route the deposit to itself. A chain the stack pins nothing for is refused before anything is signed.

The pins known today are production mainnet's, the same on Base (`eip155:8453`) and Arbitrum (`eip155:42161`); the kit's tests check them against production's recorded `/v1/defaults` in `test/fixtures/`. No testnet is pinned, so the x402 job's default chain, Arbitrum Sepolia, is refused today.

### The Privy wallet

Privy holds the wallet's private key. Two authorization keys, which `wallet-admin keys` makes in `~/.atum-demo/privy/` (or `PRIVY_KEYS_DIR`), decide what can use it:

- **The wallet admin's key** (`admin.key`) owns the wallet and both of its Privy policies. Privy takes a change to any of them only with this key's signature, and `approve` is signed with it. Back it up: without it, the wallet can't be changed again.
- **The agent's key** (`agent.key`) is the wallet's one additional signer. Privy holds it to the deposit-only policy: a Permit2 deposit of the stack's token to the pinned escrow contract, of at most one payment.

An agent that runs on another machine makes its own key there with `wallet-admin keys --only agent`, so its private key never leaves that machine. The wallet admin then makes only theirs, with `--only admin`, and sets `PRIVY_AGENT_PUBLIC_KEY` to the public key the agent printed: `setup` and `status` take the agent's key from it instead of `agent.key`, and `approve` reads only `admin.key`.

The agent carries its key and the app credential. Together they can sign only what the deposit-only policy allows, and neither can change the wallet, its policies or its allowance. `wallet-admin setup` puts this in place, and `wallet-admin status` checks it.

What this limits, and what it doesn't:

- **The allowance is the agent's budget.** The agent can deposit at most the Permit2 allowance the wallet admin approves, in total across payments. Approve only what the demo needs. `approve --amount` sets the allowance to that amount, so `approve --amount 0` revokes it, for example if the agent's key may have leaked.
- **The policy pins where a deposit goes, not which payment it's for.** The signer checks each deposit against its payment before it signs, but anyone holding the agent's key and the app credential can skip the signer: they could sign a real deposit to the escrow contract for a payment of their own, to a merchant they control, and collect the payout. The pinned escrow contract alone doesn't stop that. The allowance does: it bounds what they can take.

The setup is Privy's. Another wallet adapter brings its own way to hold the agent to deposits, such as a person approving each one (`quoteWindowSeconds`).

## Rules

- **Every kit file has its own name.** An agent skill ships as one flat folder, so the bundler refuses two modules with one name. The kit's layout test checks kit files against each other and against the jobs' files.
- **A demo pins the kit's packages at the kit's versions.** Once shipped, the kit's files use the demo's `node_modules`. The layout test checks every demo that imports the kit.
- **The kit never imports from a demo.** What differs between stacks comes in through the stack's arguments.
- **Node 24.3 or later.** Node runs the job's TypeScript as is.

## Tests

```bash
npm ci
npm ci --prefix ../../jobs/x402-make-payments-standard-scheme
npm test
```

The tests run offline against stubs of the gateway, Privy, the merchant and the chains.
