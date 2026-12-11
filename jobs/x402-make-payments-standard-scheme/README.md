# x402-make-payments-standard-scheme

An example x402 client that uses Atum to pay an [x402](https://x402.org) merchant on the **standard x402 scheme** (`exact`), the scheme most x402 merchants use. The merchant installs nothing from Atum. The payer deposits on one chain, and the merchant is paid on another.

> Licensed under MIT — see the [root LICENSE](../../LICENSE). The packages, gateway, chains, assets, and corridors shown here are the hosted testnet defaults. Atum makes no promise of support, maintenance, compatibility, or production availability.

## Standard scheme or Atum's scheme

[`x402-make-payments`](../x402-make-payments) pays a merchant that accepts Atum's x402 scheme (`atum-escrow`), such as [`x402-accept-payments`](../x402-accept-payments). This client pays a merchant on the standard scheme. The merchant's 402, its facilitator, and its verify are all stock x402.

## How it works

The payment requests a transfer authorization. In an ordinary Atum payment the settlement operator pays the merchant itself. Here it signs a transfer of its own tokens to the merchant instead, and the payer delivers that transfer as its x402 payment.

1. **Ask the merchant.** The client requests the resource and gets `402 Payment Required` with the merchant's offers.
2. **Pick an offer.** It takes the first offer the settlement operator's transfer can pay ([`src/entry.ts`](src/entry.ts)), and refuses before signing anything if there is none.
3. **Request a transfer authorization.** It prepares an Atum payment whose executor asks for a transfer authorization rather than a payout, checks the prepared request pays the merchant's `payTo` the merchant's amount, signs the deposit, and submits it ([`src/authorization.ts`](src/authorization.ts)).
4. **Wait for the transfer authorization.** The settlement operator takes the deposit into the settlement vault, then signs an EIP-3009 `transferWithAuthorization` of its own USDC to the merchant. It appears on the payment's status.
5. **Pay the merchant.** The client checks the transfer (recipient, amount, signature, time left), runs the merchant facilitator's own verify on it ([`src/chain.ts`](src/chain.ts)), and retries the request with it as the x402 payment. The merchant's facilitator submits the transfer, and the merchant returns the resource.

Once the merchant's chain finalizes the transfer, the settlement vault releases the deposit to the settlement operator, and the payment becomes `completed`. The merchant is paid at step 5 and waits for nothing.

If the transfer authorization is never used, it expires at the payment's fulfillment deadline. The payment then ends `refund_available`, and the deposit can be refunded to the payer.

### Which merchants it can pay

- Offers with the `exact` scheme, for the configured token on the configured chain (Base Sepolia USDC by default).
- The offer must name the token's signing domain in `extra.name` and `extra.version`. The merchant's facilitator rebuilds the domain from them, so without them a correct signature fails its verify. The client checks them against the token on chain before signing.
- Not yet: offers that ask for Permit2 (`extra.assetTransferMethod: "permit2"`), offers bound to the payer's identity (sign-in extensions), and non-EVM merchants.

## Prerequisites

- **Node.js 22+** — includes npm.
- For real settlement only: **a testnet wallet** holding USDC on Arbitrum Sepolia, plus a little Arbitrum Sepolia ETH for the one-time Permit2 approval. Nothing is needed on the merchant's chain.

## Quickstart

```bash
npm install
npm run pay
```

A stub run needs no `.env`. It starts an in-process Atum gateway and a standard merchant on one loopback server, signs with a throwaway key, and never touches a chain:

```
⚡  ATUM · x402 payer · standard scheme · stub  ·  no funds
🔑  No PRIVATE_KEY set — signing this stub run with a throwaway key (0x…).
📡  Requesting resource: http://127.0.0.1:…/paid
🧾  The merchant asks for 0.01 Base Sepolia USDC
🎯  Request pmt_…: pay from Arbitrum Sepolia USDC, at most 0.0101
✍️  Payment 0x… submitted, requesting a transfer authorization
🏦  Deposit taken on Arbitrum Sepolia USDC
🔏  The settlement operator signed a transfer authorization to the merchant
📨  Sending the transfer authorization to the merchant as the x402 payment
✅  Merchant paid in Base Sepolia USDC
Status: 200
```

The stub gateway checks the payer's signature on the request, and the stub merchant checks the settlement operator's signature, recipient, and amount on the transfer. A stub run never touches a chain, even with `SOURCE_RPC_URL` and `PRIVATE_KEY` set. To see other outcomes:

| Variable | What the stub does |
|---|---|
| `STUB_NEVER_AUTHORIZE=true` | No settlement operator delivers: the payment ends `refund_available`. |
| `STUB_END_STATUS` | The payment ends with this status instead (`failed`, `refunded`, `refunding`). |
| `STUB_PENDING_ATTEMPTS` | Status checks that answer `pending` before the authorization appears. Default: `1`. |
| `STUB_FAULTS` | Comma-separated failures to play, listed in [`src/stub.ts`](src/stub.ts), such as `status-503-once` or `already-paid`. |

## Going to testnet

The shipped `.env.example` pays from **Arbitrum Sepolia USDC** to a merchant paid in **Base Sepolia USDC**.

1. **Run a standard merchant,** or use any x402 merchant that takes `exact` USDC on Base Sepolia. This one is the stock `@x402/express` middleware with the public x402.org facilitator, and nothing from Atum:

   ```bash
   PAY_TO=0xYourMerchantAddress npm run merchant   # serves http://localhost:4040/paid for 0.01 USDC
   ```

2. **Configure the payer:**

   ```bash
   cp .env.example .env
   ```

   Set `USE_STUB_GATEWAY=false`, `PRIVATE_KEY=` (a funded testnet key), `MERCHANT_URL=http://localhost:4040/paid`, `FULFILLMENT_PROXY=` (the fulfillment proxy that signs transfer authorizations), and `SOURCE_RPC_URL=https://sepolia-rollup.arbitrum.io/rpc` so the client approves Permit2 before signing.

3. **Pay:**

   ```bash
   npm run pay
   ```

On success the client prints the deposit on Arbitrum Sepolia, the merchant's settlement on Base Sepolia, and the resource. Verify both on `sepolia.arbiscan.io` and `sepolia.basescan.org`.

| Variable | Required | Description |
|---|---|---|
| `USE_STUB_GATEWAY` | No | `true` (default) runs the stub. `false` pays a real merchant through Atum's gateway. |
| `PRIVATE_KEY` | For real settlement | The payer's key. Unset in a stub run, the client generates one. |
| `MERCHANT_URL` | For real settlement | The x402 resource to buy. https, or http on localhost. |
| `FULFILLMENT_PROXY` | For real settlement | The fulfillment proxy the payment names. It must be one that signs transfer authorizations: a payment naming one that can't still takes the deposit, with no automatic refund. The client never falls back to the gateway's default. |
| `SOURCE_RPC_URL` | No | Arbitrum Sepolia RPC. When set, the client approves Permit2 for the source token if the allowance is short. Ignored in a stub run. |
| `SOURCE_NETWORK`, `SOURCE_ASSET` | No | Where the deposit comes from. Default: Arbitrum Sepolia USDC. |
| `MAX_SOURCE_AMOUNT` | When `SOURCE_ASSET` is set | The most to deposit, in the source token's smallest units. For the default USDC source it is the merchant's amount plus 1%, which only holds for a token with the same price and decimals. |
| `MERCHANT_NETWORK`, `MERCHANT_ASSET`, `MERCHANT_RPC_URL` | No | Where the merchant must be paid, and an RPC there for reads. Default: Base Sepolia USDC. |
| `MAX_AMOUNT` | No | The most the client pays for one request, in the token's smallest units. Default: `100000` (0.10 USDC). |
| `GATEWAY_URL` | No | The Atum gateway. Default: Atum's hosted testnet gateway. |

### Resuming a run

Each run prints its request id. If a run is cut off, re-run with `REQUEST_ID=<id> npm run pay`. The gateway resolves the re-submitted request onto the same payment, so there is no second deposit. Before sending the transfer, the client reads the chain: if the merchant already used it, the client reports that the merchant was paid and sends nothing.

A payment that ended `failed` or `refunded` is final. Re-running with its request id lands on the same payment, so buying again needs a new one. If a `failed` payment still carries a transfer authorization, the job doesn't send it: the merchant may still use it, so don't pay again until the wallet admin has checked it.

Don't put `REQUEST_ID` in `.env`, or every run would resolve onto the same payment.

### Exit codes

| Code | Meaning |
|---|---|
| `0` | The merchant was paid and returned the resource. |
| `1` | Nothing was deposited: the merchant can't be paid this way, the config is incomplete, or the gateway refused the payment. Never used once the payment was submitted, or on a `REQUEST_ID` resume. |
| `3` | A deposit was or may have been taken, and the run didn't end with the resource: the merchant's answer is unclear, no transfer authorization came, or something failed after the submit. The output says what is known and prints the `REQUEST_ID` to check it with. Don't pay again under a new request id before it resolves. |

## Testing

```bash
npm test
```

Unit tests cover offer selection, the prepared request check, each transfer authorization check, and the verify's handling of a failing RPC. The smoke test runs the real client as a child process in stub mode, including the stub's failures, so each exit code and message is checked end to end.

## Project structure

```
src/
├── client.ts         # The payer: 402 → request a transfer authorization → pay the merchant
├── entry.ts          # Which offer in a merchant's 402 can be paid
├── authorization.ts  # The payment parameters, and the checks before signing and before sending
├── chain.ts          # Read-only access to the merchant's chain, and the stock x402 verify
├── stub.ts           # The stub run's gateway and standard merchant
├── merchant.ts       # A standard x402 merchant on Base Sepolia, for testnet runs
└── display.ts        # Shared terminal chrome (banner, corridor, amount)
```

## Further reading

- [Atum documentation](https://docs.atum.xyz)
- [x402 protocol](https://x402.org)
- [`demos/x402-pay-with-standard-scheme`](../../demos/x402-pay-with-standard-scheme): this payment inside an AI agent, paying a live merchant on mainnet. The demo imports this job's `entry.ts`, `authorization.ts`, and `chain.ts`, so a change to them changes the demo: run its tests too.
