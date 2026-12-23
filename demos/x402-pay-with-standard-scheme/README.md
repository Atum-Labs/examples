# Muse + Privy + x402

An AI agent in Muse buys a paid API result for its user, paying from the user's Privy wallet on Arbitrum. The merchant is a live x402 API on Base that uses the standard x402 scheme.

> **This demo runs on mainnet and moves real USDC.** Each payment is capped at 0.10 USDC. Keep only a few dollars in the wallet you use. Demo code: not a supported client.

## The scenario

| | In this demo |
| --- | --- |
| **Agent** | Muse, with the `atum-pay` skill this folder builds |
| **Wallet** | A [Privy](https://privy.io) server wallet holding USDC on Arbitrum. The agent never sees the Privy credential, signs with a key made inside Muse, and a Privy policy limits what that key can sign. |
| **Merchant** | [you.com](https://you.com)'s search API, which asks for 0.005 USDC on Base through ordinary x402 |
| **Network** | Mainnet, about 40 seconds from approval to results |

## What the user sees

1. The user asks Muse a question that needs a paid API, such as the latest NVDA earnings guidance.
2. The agent quotes it: what the merchant asks, what the user pays, and the fee. It asks whether to buy.
3. The user approves, and then approves sharing the request with you.com.
4. The agent reports each step, with explorer links on Arbitrum and Base, then answers from the search results.

## How the payment works

The payment is the job [`x402-make-payments-standard-scheme`](../../jobs/x402-make-payments-standard-scheme), which you can run with no funds. The agent's deposit on Arbitrum requests a transfer authorization: the settlement operator signs a transfer of its own USDC on Base to the merchant, and the agent hands that to the merchant as its x402 payment. See [Requesting a transfer authorization](https://docs.atum.xyz/get-started/concepts/authorized-fulfillment) for the reference.

So this demo pays merchants that take `exact` USDC on Base and name the token's signing domain in their `402`, from USDC on Arbitrum. It refuses any other merchant before taking a deposit.

## What the demo adds to the job

The demo imports the payment from the job, and `bundle.mjs` ships those files in the skill. What an agent needs around the payment (a wallet it can't drain, an install, runs it can resume, and refunds) comes from the [demo kit](../kit), which any stack can build on. This folder picks the parts for Muse, Privy and x402 and names the chains, tokens and limits.

| File | What it does |
| --- | --- |
| `stack.mjs` | This demo's stack: the source and destination (USDC on Arbitrum, USDC on Base mainnet), the 0.10 USDC cap, the pinned fulfillment proxy, and the wallet's limits. |
| `atum-pay.mjs` and `SKILL.md` | The Muse skill: the one command the agent runs, and the instructions it follows. Every output ends with one `next:` line that tells the agent what to do. The command is the kit's; this file adds the settings, the Privy credential check and the wallet's balance. |
| `pay-x402.mjs` | Pays one URL from a shell or a shell agent, with a raw key file, or the Privy wallet with `--signer privy`. |
| `wallet-admin.mjs` | The Privy wallet from your laptop: the wallet admin's key, its setup (owner, the agent's key and both Privy policies), its status, and the Permit2 approval. |
| `bundle.mjs` | Builds the archive and message that install the skill in Muse. |
| `refund-admin.mjs` | Submits the refund of a deposit whose transfer authorization was never used. |

## Before you start

- **Node.js 24.3 or later.** Muse's sandbox runs Node 24, and the tests need it. Earlier releases of Node 24 print a warning for the `.ts` files.
- **A wallet on Arbitrum** with USDC (1 USDC covers many payments) and about 0.0005 ETH for gas.
- **A URL to buy.** The examples below use you.com's search API, which answers `402` without an account.

Install once, here and in the kit and the job the demo imports from:

```bash
npm ci
npm ci --prefix ../kit
npm ci --prefix ../../jobs/x402-make-payments-standard-scheme
```

The installed Muse skill needs only the first: there, the kit's and the job's files sit beside the demo's and use its packages.

## Run it in Muse

This is the recorded flow. It needs a Muse account and a [Privy](https://privy.io) account. Two keys decide what can use the wallet: the wallet admin's key, made on your laptop, and the agent's key, made inside Muse when the skill installs. Only the agent's public key leaves Muse.

### 1. Create the Privy wallet

1. Create a Privy app and note its app id and app secret.
2. Create an Ethereum **server wallet** with no owner and no additional signers. Step 6 gives it both. Use ordinary ECDSA signatures, not Privy's gas-sponsored mode, so the wallet stays a plain account.
3. Note the wallet's id and address. Fund the address on Arbitrum as in [Before you start](#before-you-start).

Until step 6, the wallet has no owner, so whoever holds the app secret controls it. Keep the balance small.

### 2. Make the wallet admin's key

From this directory:

```bash
node wallet-admin.mjs keys --only admin
```

This makes `~/.atum-demo/privy/admin.key` (set `PRIVY_KEYS_DIR` to put it elsewhere), readable only by you. Back it up: once it owns the wallet, only it can change the wallet, its Privy policies or its allowance. The agent's key is made in Muse in step 5, not here.

### 3. Build the install

Copy `settings.example.json` to `settings.json` and fill in your wallet address, app id, and wallet id. It holds no secrets. Keep `PAY_X402_RUNS` and `PRIVY_KEYS_DIR` under `/home/hatch/workspace` and outside the skill's folder, as the example has them: a re-install replaces the skill's folder, and must keep the agent's runs and its key. Then:

```bash
node bundle.mjs settings.json   # writes dist/atum-pay-<sha>.tgz and dist/upload.txt
```

### 4. Add the Privy credential to Muse

In a new Muse chat, ask:

> Register a custom connector custom.privy for api.privy.io, auth scheme api_key, placement custom_header:Authorization, and open the credential card for it.

In the card Muse opens, not in the chat, enter the whole header value: `Basic ` followed by the base64 of `app_id:app_secret`. Muse never shows it to the agent. It swaps in the real value when a request leaves for api.privy.io.

### 5. Install the skill

In a new chat, attach `dist/atum-pay-<sha>.tgz` and paste the text of `dist/upload.txt` as the message. The agent checks every file and installs the skill. Then it makes the agent's key in `PRIVY_KEYS_DIR` and prints its public key:

```text
the agent's key: /home/hatch/workspace/atum-pay-keys/agent.key (made now)
the agent's public key: MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE...
```

Copy the public key for step 6. The agent's private key stays in Muse. A re-install keeps the key and prints `(already there, kept)`, and `node atum-pay.mjs agent-key` prints the public key again at any time.

The install ends with the wallet's balance. Until step 6, the balance says the wallet covers 0 payments and ends with `next: fix-setup`: that's expected here.

If Muse can't take the attachment, send `dist/part-1.txt` onward, one message each, then `dist/finish.txt`.

### 6. Set the wallet up, and approve Permit2

Back in this directory, with the app secret in your shell only:

```bash
export PAYER_ADDRESS=0xYourPrivyWalletAddress
export PRIVY_APP_ID=your-privy-app-id
export PRIVY_WALLET_ID=your-privy-wallet-id
export GATEWAY_URL=https://payment-gw.production-mainnet.atum.xyz
export PRIVY_AGENT_PUBLIC_KEY=the-public-key-from-step-5
read -rs PRIVY_APP_SECRET && export PRIVY_APP_SECRET

node wallet-admin.mjs setup                     # owner: your key; one signer: the agent's key, held to deposits
node wallet-admin.mjs approve --amount 2000000  # lets Permit2 move up to 2 USDC: all the agent can deposit
node wallet-admin.mjs status                    # expect "ok"
```

`setup` makes the wallet admin's key the wallet's owner, and the agent's public key its one additional signer, held to the deposit-only policy. `approve` is signed with the wallet admin's key, and `setup` and `status` need only the agent's public key.

### 7. Buy something

In a new chat, so the buy runs with what the install left in Muse:

1. **Ask:** "How much USDC do I have left for paid APIs?"
2. **Ask:** "What would it cost to get https://api.you.com/v1/search?query=NVDA+earnings+guidance&count=10 ?" The agent shows three quote lines (what the merchant asks, what you pay, the fee) and asks whether to buy.
3. **Click "Yes, buy it".** When Muse asks whether to allow a host, choose **Always**.
4. **Click "Share"** as soon as Muse asks to share information with you.com. That is the payment leaving for the merchant, and the deposit is already taken at that point.

The agent prints each step with explorer links for both chains, then the search results.

## What the agent's key can and can't do

The agent holds two things: its key, in `PRIVY_KEYS_DIR` inside Muse, and a stand-in for the Privy credential, which Muse swaps for the real value only on the way to api.privy.io. Privy holds the agent's key to the deposit-only policy: a Permit2 deposit of USDC on Arbitrum to the pinned escrow contract, of at most one capped payment. Neither the key nor the credential can change the wallet, its policies or its allowance: only the wallet admin's key can.

The pinned escrow contract alone doesn't stop theft. The policy pins where a deposit goes, not which payment it's for. With the agent's key and the app credential, someone could sign a real deposit for a payment of their own, to a merchant they control, and collect the payout. What limits that is the Permit2 allowance: at most 2 USDC across all payments, and never more than the wallet holds.

So:

- **Approve and fund only what the demo needs.** The allowance is the most anyone holding the agent's key and the credential can take.
- **If the key or the credential may have leaked,** run `node wallet-admin.mjs approve --amount 0`: with no allowance, nothing more can be deposited. Then replace what leaked. For the credential, that's a new app secret in Privy, entered again in Muse's credential card. For the key, it's a new agent key: running `setup` with its public key makes it the wallet's one signer in place of the old key.
- **This is demo code.** It is not a way to hold an agent to one merchant or one payment.

## Rehearse it from a shell

The same payment without Muse or Privy, signing with a key in a file: to check a merchant or a wallet before a recording, or to drive it from a shell agent such as Claude Code.

1. **Put the wallet's private key in a file outside this directory.** The script refuses a key file inside it.

   ```bash
   printf '%s' 0xYourPrivateKey > ~/atum-demo-payer.key && chmod 600 ~/atum-demo-payer.key
   ```

2. **Approve Permit2 once,** so Permit2 can move the deposit into the escrow contract. This allows up to 2 USDC:

   ```bash
   cast send 0xaf88d065e77c8cC2239327C5EDb3A432268e5831 "approve(address,uint256)" \
     0x000000000022D473030F116dDEE9F6B43aC78BA3 2000000 \
     --private-key "$(cat ~/atum-demo-payer.key)" --rpc-url https://arb1.arbitrum.io/rpc
   ```

3. **Point it at Atum:**

   ```bash
   export GATEWAY_URL=https://payment-gw.production-mainnet.atum.xyz
   export FULFILLMENT_PROXY=0x1FaF7640110Fb09BaD288dBEf5B4f676b0eC1932
   export PAYER_KEY_FILE=~/atum-demo-payer.key
   ```

4. **Preview, then pay:**

   ```bash
   URL='https://api.you.com/v1/search?query=NVDA+earnings+guidance&count=10'
   node pay-x402.mjs "$URL" --preview   # what you pay, what the merchant gets, the fee; signs nothing
   node pay-x402.mjs "$URL"             # pays, then prints the merchant's response
   ```

The first line of a payment is `run: <run-dir>`. If the command is cut off, run `node pay-x402.mjs resume <run-dir>`. A resume never pays twice.

## Refunds

If the merchant never uses the transfer authorization (for example, the Share prompt is never answered), the payment ends `refund_available` after the delivery deadline. The deposit stays in the smart contract until someone submits its refund. Any account with a little ETH on Arbitrum can submit it, and the refund always goes to the wallet that paid:

```bash
export PAYER_ADDRESS=0xYourWalletAddress
export GATEWAY_URL=https://payment-gw.production-mainnet.atum.xyz
node refund-admin.mjs --payment <payment-id>                                   # checks and simulates; sends nothing
REFUND_SUBMITTER_KEY=0xKeyThatPaysGas node refund-admin.mjs --payment <payment-id> --send
```

## Tests

```bash
npm test
npm test --prefix ../kit
```

The tests run offline against stubs of the gateway, Privy, the merchant, and the chains. They need Node 24.3 or later. The first runs this demo's: its settings, its entry points and its bundle. The second runs the kit's, which this demo's payments go through.
