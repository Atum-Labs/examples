# pgc-make-payments

An example client that programmatically prepares, signs, and submits a payment through the Atum Payment Gateway, using [`@atumlabs/payment-gateway-client`](https://www.npmjs.com/package/@atumlabs/payment-gateway-client).

There is no paired merchant. PGC is the direct gateway path (`prepare` → sign → submit → collect) — not an HTTP-gated `402` resource.

> Licensed under MIT — see the [root LICENSE](../../LICENSE). The packages, gateway, chains, assets, and corridors shown here are testnet defaults. Atum makes no promise of support, maintenance, compatibility, or production availability.

Here the gateway chooses the settler from the settlers' quotes. To see every quote and choose the settler yourself, use [`pgc-make-payments-with-quote`](../pgc-make-payments-with-quote): it uses the same settings, corridor and stub, and collects the payment the same way.

## How it works

`npm run pay` handles the full payment flow automatically:

1. Builds a payment request — corridor contract addresses come from the gateway's `GET /v1/defaults`, not from config.
2. Signs a Permit2 authorization for the source token — signing itself costs nothing on-chain, and the escrow deposit executes only when the gateway settles. (In real mode the client also sends a one-off `approve(Permit2)` transaction if your allowance is short — see [Going to testnet / mainnet](#going-to-testnet--mainnet).)
3. Submits the signed request.
4. If settlement outruns the gateway's synchronous window, follows the **same request id** until the payment completes or ends — see [Retries and idempotency](#retries-and-idempotency).

## Retries and idempotency

Cross-chain settlement can take longer than the gateway holds a connection open (~30s). A `2xx` from `submitPayment` means the payment was accepted, **not** that it settled. Read `status`:

| Status | Meaning | What to do |
| --- | --- | --- |
| `pending` | Accepted, still settling | Wait, or re-submit the **same** `request_id` |
| `finalizing` | The payout is on chain, not yet final | Wait for `completed`; it normally follows within seconds to minutes |
| `completed` | Delivered | Done |
| `refunding` | Not delivered; the deposit is being returned | Wait; it can still complete |
| `refund_available` | Not delivered in time; the deposit is still in escrow | Do **not** pay again before the refund lands; the payment then ends `refunded`, never `completed`. To return the funds, read `refund_signature` with `npx payment-status` and the payment id the run printed, and submit it to the source escrow |
| `failed` | Terminal | That id is spent; the same corridor needs a **new** `request_id` |
| `refunded` | Terminal; not delivered in time and the deposit was returned | That id is spent. Before you pay again under a new `request_id`, confirm the recipient was not paid: a late delivery may have reached them |

x402 and MPP collect a slow settlement by re-attempting the purchase (a fresh 402, a new signature). PGC has no 402. The SDK's collection mechanism is `waitForStatus` — the same helper behind `send-payment --wait` — which looks the payment up by `payment_id`. This example shows the deposit and payout as soon as the payout is on chain (`finalizing`) and keeps waiting for `completed`. `npm run pay` exits `0` once the payment completes, and `5` if the wait ends with the payout on chain but not yet final, naming the payment to check with `npx payment-status`. Re-submitting the same `request_id` also returns the current state, but it rebuilds and re-sends the payment to do so.

[`src/purchase.ts`](src/purchase.ts) waits:

```
🎯  Request pmt_f45bb75a9adc49258f64
🛣️  0.05 pathUSD  ·  Base Sepolia USDC → Tempo (Moderato) pathUSD
📡  Requesting payment via stub gateway
  ⏳  still settling — waiting
  ✅  Payment settled. — payment pay_stub_…
   Destination  Tempo (Moderato) pathUSD — arrived (stub)
Status: completed
```

The `request_id` is required, and the SDK will not invent one. An id the library chose is an id you cannot reuse on a retry. This example generates one per run and prints it.

### It names a payment, not an order

A payment that fails terminally spends its identifier for good, so an order that outlives a failed payment needs a new one for the next attempt:

```
order books-123 → payment 1 (books-123-1) → FAILED   ← that identifier is now dead
                → payment 2 (books-123-2) → settles  ← the order is paid
```

So derive it from both — your order id plus a counter you bump for each new payment attempt at that order: `` `${order.id}-${order.paymentAttempts}` ``. Reuse it on every attempt at one payment; never across two payments — the second would resolve onto the first, so nothing additional is charged.

This example pays once per run, so it generates an identifier per run and prints it. Pass `REQUEST_ID` **only** to resume a payment interrupted while still settling — never set it in `.env`.

## Prerequisites

- **Node.js 20+** — includes npm.
- **A funded testnet wallet** — only for a real (non-stub) settlement: it needs the source token plus a little gas on the source chain. The client grants the Permit2 approval itself, so there is no manual approval step. Not needed against the default stub.

## Quickstart

### 1. Install dependencies

```bash
npm install
```

This installs `@atumlabs/payment-gateway-client` from the public registry, pinned to the v4-contracts release this client is drafted against.

### 2. Configure environment

```bash
cp .env.example .env
```

**A stub run needs no `.env` at all** — skip to `npm run pay`. The payment is signed offline and never touches a chain, so with `PRIVATE_KEY` unset the client generates a throwaway key for the run and prints its address. Copy `.env.example` when you move to real settlement:

| Variable | Required | Description |
|---|---|---|
| `USE_STUB_GATEWAY` | No | `true` (default) runs an in-process stub. `false` submits to a real gateway. |
| `PRIVATE_KEY` | For real settlement | 0x-prefixed 32-byte hex private key for the payer wallet. Leave it unset against the stub and the client generates one per run. |
| `DEST_ADDRESS` | For real settlement | Receiving address on the destination chain. |
| `RPC_URL` | No | Source-chain RPC URL (Base Sepolia). When set, the client approves the source token (Permit2) before signing. Leave blank against the stub. |
| `GATEWAY_URL` | No | Real-mode gateway. Defaults to the hosted testnet gateway. |

> `REQUEST_ID` is **not** a `.env` value — the client generates one per run and prints it. Pass it on the command line only, to resume an interrupted payment.

> **Switching wallets or environments?** If you previously exported `PRIVATE_KEY` in your shell, that value takes precedence over `.env`. Run `unset PRIVATE_KEY` so the value from `.env` is used.

### 3. Run the client

```bash
npm run pay
```

Expected output on the stub:

```
⚡  ATUM · Payment Gateway client · stub  ·  no funds
🔑  No PRIVATE_KEY set — signing this stub run with a throwaway key (0x…).
🎯  Request pmt_f45bb75a9adc49258f64
🛣️  0.05 pathUSD  ·  Base Sepolia USDC → Tempo (Moderato) pathUSD
📡  Requesting payment via stub gateway
  ✅  Payment settled. — payment pay_stub_0000000000000000
   Destination  Tempo (Moderato) pathUSD — arrived (stub)
Status: completed
```

To watch the wait that resolves a slow settlement, run with `STUB_PENDING_ATTEMPTS=2` — no funds, no gateway. To see a run end with the payout on chain but not yet final (exit `5`), add `STUB_FINALIZING_CHECKS=100 STUB_WAIT_BUDGET_MS=3000`: it ends the wait after 3 seconds and prints the command that resumes the payment.

**One request id, one payment, across both PGC apps.** [`pgc-make-payments-with-quote`](../pgc-make-payments-with-quote) awards under the same bare request id this app submits under, and both sign the same deposit nonce, so at most one deposit can land. Under the same `USE_SESSION_TOKEN` setting, a request id that app awarded is refused here, and the run names the app and script to resume it with.

## CLI copy-paste

The same package ships command-line tools. After `npm install` they are on `npx`. The interesting split is **prepare and sign, review, then submit** — the document `--prepare-only` writes is not a description of the payment, it *is* the payment.

Widen the quote window if you intend to submit later, but only by tens of seconds. The default is 3s; an over-long window ends in a terminal `QUOTES_EXPIRED`. The fulfillment window defaults to 5 minutes, after which an undelivered payment is refunded; for a large payment pass a longer `--fulfillment-deadline-seconds` (for example `3600`), since a settler may wait for the source chain to finalize a large deposit and does not bid on a deadline that wait does not fit. `--submit` signs nothing and needs no private key. Treat the prepared file like a signed cheque.

`send-payment`'s exit code tells you the outcome without parsing output: `0` completed, `5` finalizing (paid on chain, not yet final), `2` pending or refunding (follow up with `payment-status` or `--wait`), `4` refund_available (not delivered in time; submit `refund_signature`, and do not pay again until the refund lands), `3` failed or refunded (terminal — a retry needs a NEW `--request-id`; after refunded, first confirm the recipient was not paid: a late delivery may have reached them), `1` unknown (bad args, unreachable gateway, or a request that may still have been accepted — re-run under the same `--request-id` to find out). This only describes a submitted payment; `--prepare-only`'s exit `0` just means the request was built and signed, not that anything was paid — don't chain a payment-conditional step off it.

Real CLI commands talk to a live gateway (they are not the stub). Replace the sender, destination, and key with your own; the corridor is the hardened Base Sepolia USDC → Tempo pathUSD path.

```bash
export PRIVATE_KEY=0xYourOwnTestnetKey
export SENDER=0xYourPayerAddress
export DEST=0xYourReceivingEOA
export GATEWAY=https://payment-gw.production-testnet.atum.xyz
export SOURCE=eip155:84532/erc20:0x036CbD53842c5426634e7929541eC2318f3dCF7e
export DESTINATION=eip155:42431/erc20:0x20c0000000000000000000000000000000000000
```

```bash
# 1. build and sign, submit nothing
npx send-payment --prepare-only --gateway "$GATEWAY" \
  --quote-deadline-seconds 30 \
  --max-source-amount 50010 \
  --request-id order_demo_1 \
  "$SENDER" 50000 \
  "$SOURCE" \
  "$DEST" \
  "$DESTINATION" \
  > request.json
```

```bash
# 2. inspect it, have it reviewed
#    request.json is a signed authorization. Anyone who has it can send it.
```

```bash
# 3. send it
npx send-payment --submit request.json --gateway "$GATEWAY" --wait
```

Or piped, with no file on disk:

```bash
npx send-payment --prepare-only --gateway "$GATEWAY" \
  --quote-deadline-seconds 30 \
  --max-source-amount 50010 \
  --request-id order_demo_1 \
  "$SENDER" 50000 "$SOURCE" "$DEST" "$DESTINATION" \
  | npx send-payment --submit - --gateway "$GATEWAY" --wait
```

One-shot (prepare, sign, and submit together):

```bash
npx send-payment --gateway "$GATEWAY" --wait \
  --max-source-amount 50010 \
  --request-id order_demo_1 \
  "$SENDER" 50000 "$SOURCE" "$DEST" "$DESTINATION"
```

Follow a payment you already have an id for:

```bash
npx payment-status --gateway "$GATEWAY" pay_…
```

The SDK example (`npm run pay`) calls `ensureSourceApproval` when `RPC_URL` is set, so there is no manual Permit2 step on that path. The CLI's equivalent, if you are paying from the command line and have never approved this token, is:

```bash
npx approve-permit2 "$SENDER" "$SOURCE" --rpc-url https://sepolia.base.org
```

The quote flow's commands (`request-quote`, `award-quote`, `quote-status`) are in [`pgc-make-payments-with-quote`](../pgc-make-payments-with-quote#quotes-from-the-cli).

## Testing

```bash
npm test
```

Hermetic: the full prepare → sign → submit → collect flow runs against the in-process stub — no gateway, no funds, no key required. The session-token cases run against an in-process authorization service as well. They check what each gateway call carried, and that the submitted request's document proof verifies and recovers to the payer's wallet.

## Going to testnet / mainnet

> **Cross-chain settlement can outrun the gateway's synchronous window (~30s)**, and on corridors like **Base ↔ Tempo** it often does. That is not a failure: `submitPayment` comes back `pending`, and `waitForStatus` (or a re-run under the same `REQUEST_ID`) collects the outcome.

The shipped `.env.example` is wired for the **Base Sepolia → Tempo** testnet corridor. To settle for real:

1. `USE_STUB_GATEWAY=false`
2. `PRIVATE_KEY=` — the payer wallet's key.
3. `DEST_ADDRESS=` — the receiving address on Tempo (or whichever chain is the destination).
4. Fund that wallet on **Base Sepolia**: the source token (**USDC**, ~`0.06` to cover the `0.05` charge plus markup) and a little **ETH** for gas. For the reverse leg, also fund it on **Tempo** with `pathUSD` — that covers both the payment and gas, since Tempo has no native gas token (see the root README's `cast rpc tempo_fundAddress` faucet command).
5. Set `RPC_URL=https://sepolia.base.org` (or the source chain you are paying from). The client then approves **Permit2** for you before signing, via `ensureSourceApproval`.

   Worth getting right up front: a deposit that reverts on-chain is a *terminal* settlement failure, and a terminal failure spends that request identifier for good.

6. Leave `GATEWAY_URL` unset to use the hosted testnet gateway (`https://payment-gw.production-testnet.atum.xyz`).

On success the client prints the `payment_id` and the payment's `transactions` (the source deposit and the destination payout). Verify the movement on `sepolia.basescan.org` (USDC leaves the payer wallet) and `explore.testnet.tempo.xyz` (pathUSD arrives — import token `0x20c0000000000000000000000000000000000000`, 6 decimals).

For **mainnet** (where authorized by Atum), the steps are identical with Atum-authorized mainnet chains/tokens and the production gateway URL Atum provides.

## Session token (optional)

A session token identifies your wallet to the Payment Gateway. The gateway does not require one, so this mode is off by default. With `USE_SESSION_TOKEN=true`, every gateway call (prepare, submit and each status check) carries the session token. [Session tokens](https://docs.atum.xyz/get-started/identity/session-tokens) explains what a session changes, and [`identity/show-for-session`](../identity/show-for-session) shows the session on its own.

The token comes from Atum's authorization service. The client signs a presentation of your Known to Atum credential that answers a single-use nonce, and exchanges it for a short-lived token. `createSessionTokenSource` from `@atumlabs/payment-gateway-client/signing` keeps the token current, and the client asks it for the session on every call:

```ts
const session = createSessionTokenSource({ authUrl, credentials, signer: signerFromEthersWallet(wallet), onError });
const client = new PaymentGatewayClient({ BASE: gatewayUrl, session });
```

**The token is bound to a key the session holds** (DPoP, RFC 9449), so a copy of it is of no use without that key. Every call carries `Authorization: DPoP <token>` and a fresh `DPoP` proof for that call's method and URL. Where the authorization service doesn't bind tokens, the token is sent as `Bearer`. Use your environment's gateway URL as `BASE`: a proof names the URL it was made for.

**The wallet also signs the payment request.** A session names a wallet, not a payment. The gateway ties the two together through the request's signer: the request carries a document proof (`signDeclaration` from `@atumlabs/payment-gateway-client/signing`), and the wallet it recovers to must be the session's. An unsigned request has no signer, so nothing ties it to the session. In session mode the client signs the request with the same wallet, after `signPaymentRequest`: the proof covers `sender_auth`'s signatures, so it is made over the request exactly as it is submitted. The run prints `🔏  Payment request signed by 0x…, the session's wallet`.

```ts
await signPaymentRequest(paymentRequest, createSenderSigner(/* ... */)); // authorizes the transfer
// Attests the document. chainId is the source chain's: the proof names did:pkh:eip155:84532:<wallet>.
const requestBody = await signDeclaration(paymentRequest, signerFromEthersWallet(wallet), { chainId: 84532 });
await client.payments.submitPayment({ requestBody });
```

The gateway counts a request's signer as part of the payment's identity, beside its `request_id`. Resume an interrupted payment (`REQUEST_ID=…`) with the same `USE_SESSION_TOKEN` setting it started with: the same id signed and unsigned does not name the same payment. The resume command a run prints carries `USE_SESSION_TOKEN=true` when the run had it, so copy it whole. A session run pays from an EVM chain, since the wallet signs the request: with any other `SOURCE_NETWORK` it stops at startup.

**A stub run** needs nothing more: `USE_SESSION_TOKEN=true npm run pay` uses an in-process authorization service and a stub credential for the throwaway wallet. The stub binds the token as the real service does, and the run ends by saying how many gateway calls carried it with a proof. Add `STUB_AUTH_REFUSE=true` to see a payment go ahead without one.

**A real session** also needs:
- `PRIVATE_KEY`: the wallet your Known to Atum credential is issued to. The same wallet pays.
- `CREDENTIAL_FILE`: the path to that credential, the JSON Atum issued during onboarding. `credential.json` is gitignored.
- `AUTH_URL`, only for another environment. It defaults to the testnet authorization service, `https://auth.production-testnet.atum.xyz`. Use the same environment as your credential: a testnet credential is not valid on mainnet.

**A failed renewal never fails a payment.** There is no refresh, so the source starts a new session shortly before the token expires, in the background, while the held token is still sent. If that fails, it keeps sending the held token while it is valid. Once none is valid, the calls go without one, as an anonymous caller, and the client prints why. It tries again no sooner than the service's `Retry-After`, or 10 seconds when the service named none.

## Project structure

```
src/
├── client.ts        # prepare → sign → submit
├── display.ts       # Shared terminal chrome (banner, corridor, amount)
├── purchase.ts      # waitForStatus until the payment is terminal
├── setup.ts         # settings and checks, gateway client, approval, session, outcome
├── stub-auth.ts     # in-process authorization service for stub session runs
└── stub-gateway.ts  # in-process gateway for stub runs and smoke tests
```

`display.ts` is a copy of `shared/display.ts`; `purchase.ts`, `setup.ts`, `stub-auth.ts` and `stub-gateway.ts` are copies of `shared/pgc/`, which [`pgc-make-payments-with-quote`](../pgc-make-payments-with-quote) also uses. Edit them there, not here.

## Further reading

- [Build with the SDK](https://docs.atum.xyz/get-started/start-building/build-with-the-sdk)
- [Using the CLI](https://docs.atum.xyz/get-started/start-building/using-the-cli)
- [Atum documentation](https://docs.atum.xyz)
