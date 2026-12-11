# Muse + Privy + x402

An AI agent in Muse buys a paid API result for its user, paying from the user's Privy wallet on Arbitrum. The merchant is a live x402 API on Base that uses the standard x402 scheme.

> **This demo runs on mainnet and moves real USDC.** Each payment is capped at 0.10 USDC. Keep only a few dollars in the wallet you use. Demo code: not a supported client.

## The scenario

| | In this demo |
| --- | --- |
| **Agent** | Muse, with the `atum-pay` skill this folder builds |
| **Wallet** | A [Privy](https://privy.io) server wallet holding USDC on Arbitrum. The agent never sees its credential, and a Privy policy limits what it can sign. |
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
| `pay-x402.mjs` | Pays one URL from a shell or a shell agent, with a raw key file, the Privy wallet with `--signer privy`, or a Coinbase server account with `--signer coinbase`. |
| `wallet-admin.mjs` | The Privy wallet's balance, its Privy policy, and the one-time Permit2 approval. |
| `coinbase-wallet-admin.mjs` | The same for a Coinbase server account, with its Coinbase policy. |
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

This is the recorded flow. It needs a Muse account and a [Privy](https://privy.io) account.

### 1. Create the Privy wallet

1. Create a Privy app and note its app id and app secret.
2. Create an Ethereum **server wallet** with no owner and no additional signers. With an owner, every request would need a signature the agent can't make. Use ordinary ECDSA signatures, not Privy's gas-sponsored mode, so the wallet stays a plain account.
3. Note the wallet's id and address. Fund the address on Arbitrum as in [Before you start](#before-you-start).

Because the wallet has no owner, whoever holds the app secret controls it. Keep the balance small.

### 2. Limit what the wallet can sign, and approve Permit2

From this directory, with the Privy credential in your shell only:

```bash
export PAYER_ADDRESS=0xYourPrivyWalletAddress
export PRIVY_APP_ID=your-privy-app-id
export PRIVY_WALLET_ID=your-privy-wallet-id
export PRIVY_AUTHORIZATION="Basic $(printf '%s' "$PRIVY_APP_ID:your-privy-app-secret" | base64)"

node wallet-admin.mjs policy                    # the wallet may sign only Permit2 deposits to the settlement vault, and the approve below
node wallet-admin.mjs approve --amount 2000000  # approve Permit2 for up to 2 USDC
node wallet-admin.mjs balance                   # expect "covers N payments" and no problems
```

### 3. Build the install

Copy `settings.example.json` to `settings.json` and fill in your wallet address, app id, and wallet id. It holds no secrets. Then:

```bash
node bundle.mjs settings.json   # writes dist/atum-pay-<sha>.tgz and dist/upload.txt
```

### 4. Add the Privy credential to Muse

In a new Muse chat, ask:

> Register a custom connector custom.privy for api.privy.io, auth scheme api_key, placement custom_header:Authorization, and open the credential card for it.

In the card Muse opens, not in the chat, enter the whole header value: `Basic ` followed by the base64 of `app_id:app_secret`, the same value as `PRIVY_AUTHORIZATION` above. Muse never shows it to the agent. It swaps in the real value when a request leaves for api.privy.io.

### 5. Install the skill

In a new chat, attach `dist/atum-pay-<sha>.tgz` and paste the text of `dist/upload.txt` as the message. The agent checks every file, installs the skill, and prints the wallet's balance, ending with `next: done`.

If Muse can't take the attachment, send `dist/part-1.txt` onward, one message each, then `dist/finish.txt`.

### 6. Buy something

In a new chat:

1. **Ask:** "How much USDC do I have left for paid APIs?"
2. **Ask:** "What would it cost to get https://api.you.com/v1/search?query=NVDA+earnings+guidance&count=10 ?" The agent shows three quote lines (what the merchant asks, what you pay, the fee) and asks whether to buy.
3. **Click "Yes, buy it".** When Muse asks whether to allow a host, choose **Always**.
4. **Click "Share"** as soon as Muse asks to share information with you.com. That is the payment leaving for the merchant, and the deposit is already taken at that point.

The agent prints each step with explorer links for both chains, then the search results.

## Rehearse it from a shell

The same payment without Muse or Privy, signing with a key in a file: to check a merchant or a wallet before a recording, or to drive it from a shell agent such as Claude Code.

1. **Put the wallet's private key in a file outside this directory.** The script refuses a key file inside it.

   ```bash
   printf '%s' 0xYourPrivateKey > ~/atum-demo-payer.key && chmod 600 ~/atum-demo-payer.key
   ```

2. **Approve Permit2 once,** so the settlement vault can take the deposit. This allows up to 2 USDC:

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

### Pay from a Coinbase server account instead

The same payment, signed by a [Coinbase server account](https://docs.cdp.coinbase.com/server-wallets/v2/introduction/welcome) instead of a key file. Coinbase holds the key, and a Coinbase policy limits what the account can sign. This runs from a shell or a shell agent only: every Coinbase request is signed fresh with your keys, which Muse's credential store can't do.

1. **In the [Coinbase Developer Platform](https://portal.cdp.coinbase.com), create an API key and a wallet secret.** Then create an EVM account (not a smart account) in a project with no project policy. A project policy is evaluated first and would override the account's.
2. **Put the three secrets in your shell only,** under the names Coinbase's SDK uses, and fund the account on Arbitrum as in [Before you start](#before-you-start):

   ```bash
   export PAYER_ADDRESS=0xYourCoinbaseAccountAddress
   export CDP_API_KEY_ID=your-api-key-id
   export CDP_API_KEY_SECRET=your-api-key-secret
   export CDP_WALLET_SECRET=your-wallet-secret
   ```

3. **Limit what the account can sign, and approve Permit2:**

   ```bash
   node coinbase-wallet-admin.mjs policy                    # Permit2 deposits to the settlement vault and the approve below, nothing else
   node coinbase-wallet-admin.mjs approve --amount 2000000  # approve Permit2 for up to 2 USDC
   node coinbase-wallet-admin.mjs status                    # expect "covers N payments", the demo policy, and no problems
   ```

4. **Preview, then pay,** with `GATEWAY_URL` and `FULFILLMENT_PROXY` set as above:

   ```bash
   node pay-x402.mjs "$URL" --preview --signer coinbase
   node pay-x402.mjs "$URL" --signer coinbase
   ```

Whoever holds the API key and the wallet secret controls the account, policy included. Keep the balance small.

## Refunds

If the merchant never uses the transfer authorization (for example, the Share prompt is never answered), the payment ends `refund_available` after the delivery deadline. The deposit stays in the settlement vault until someone submits its refund. Any account with a little ETH on Arbitrum can submit it, and the refund always goes to the wallet that paid:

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

The tests run offline against stubs of the gateway, Privy, Coinbase, the merchant, and the chains. They need Node 24.3 or later. The first runs this demo's: its settings, its entry points and its bundle. The second runs the kit's, which this demo's payments go through.
