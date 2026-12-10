# mpp-accept-payments

An example merchant server that accepts payments over the [Machine Payments Protocol (MPP)](https://mpp.dev) using Atum's `atum-escrow` payment method.

The merchant gates a route (`GET /paid/<purchase id>`) behind payment. Unlike x402, MPP has **no separate facilitator**: the server verifies the payment credential in-process with the `mppx` SDK, then submits it to Atum for settlement through a `PaymentSubmitter`.

> Licensed under MIT — see the [root LICENSE](../../LICENSE). The packages, gateway, chains, assets, and corridors shown here are the hosted testnet defaults. Atum makes no promise of support, maintenance, compatibility, or production availability.

## How it works

1. A client hits `GET /paid/<purchase id>` without a payment credential, naming the purchase it wants to pay for.
2. `mppx` returns `402 Payment Required` with an `atum-escrow` challenge — the corridor terms plus that purchase id — in a `WWW-Authenticate: Payment` header.
3. The client signs a payment credential and retries with an `Authorization: Payment` header.
4. `mppx` calls this method's `verify()` — it checks the signature and terms locally, then hands the request to your `PaymentSubmitter`.
5. The merchant returns `200 OK` with the protected resource and a `Payment-Receipt` header — or, if settlement is still in flight, a `402` telling the payer to re-attempt the same purchase.

By default this example uses a **stub submitter** that returns a canned completed payment, so you can run the full flow locally without a gateway or funds. Point it at a real Atum Payment Gateway when you're ready to settle for real.

## Who does the payer trust?

Before it signs, the payer checks the escrow and roles in the challenge against an Atum gateway it trusts (`GET /v1/defaults`) — by default Atum's production mainnet and testnet gateways, so settle through one of those unless your payers configure a different trust source. Offline there is no gateway, so in stub mode the merchant also answers `GET /v1/defaults?chain_id=…` for its own placeholder corridor; point the payer's `GATEWAY_URL` at the merchant to run the stub flow. In real mode the merchant serves no such route: a payer's trust source must never be the party being paid.

The payer also bounds what it will sign: by default it refuses a spend cap more than 500 bps (5%) above `FULFILLMENT_AMOUNT`, so keep `MARKUP_BPS` at or below 500 unless your payers raise their limit.

## Prerequisites

- Node.js 20+ — on Node 20 the install prints `EBADENGINE` for a couple of transitive deps that declare `engines.node >= 22`; install and stub runs still succeed, and Node 22+ silences it.
- npm

## Quickstart

### 1. Install dependencies

```bash
npm install
```

### 2. Configure environment

```bash
cp .env.example .env
```

The defaults run against the stub submitter — no changes needed to try the flow locally.

### 3. Start the server

```bash
npm run dev
```

You should see:

```
⚡  ATUM · MPP merchant · stub  ·  no funds
MPP merchant starting (stub (local, no funds))
📡  Merchant listening on http://localhost:4030/paid/<purchase id>
🛣️  0.05 pathUSD  ·  Base Sepolia USDC → Tempo (Moderato) pathUSD
```

### 4. Try a payment

Drive a payment through it with the sibling [`mpp-make-payments`](../mpp-make-payments) client (`GATEWAY_URL=http://localhost:4030 npm run pay` after this merchant is up, so the payer's trust check asks this stub) — a `curl` can't easily produce the signed credential MPP expects. You should get a `200` with a `Payment-Receipt` header.

## Testing

```bash
npm test
```

This boots the merchant (in stub mode) and drives real payments against it using the `mpp-make-payments` client, then checks for a successful `200` response with a receipt. It also covers a few things worth knowing your setup handles correctly: concurrent payments from different wallets, the same wallet paying more than once, and the server refusing to start when it's misconfigured for real settlement. The [session mode](#session-token-optional) cases run the merchant against an in-process authorization service and gateway, and check what each submission carried.

> This test drives the `mpp-make-payments` client too, so make sure you've also run `npm install` in [`../mpp-make-payments`](../mpp-make-payments) before running it.

> The end-to-end test that settles against the live gateway is **opt-in** — it moves real testnet funds. Run it with a funded Base Sepolia wallet and a Tempo receiving address:
>
> ```bash
> RUN_REAL_E2E=1 PRIVATE_KEY=0x... DEST_ADDRESS=0x... npm test
> ```
>
> It asserts a real on-chain Base → Tempo settlement (a hex payment id plus source-deposit and destination-payout tx links) and fails if it detects the stub, so it can never give a false pass. A fresh `MPP_SECRET_KEY` is generated per run; optional overrides: `GATEWAY_URL`, `FULFILLMENT_DEADLINE_SECONDS`, and each leg's source-chain RPC (`RPC_URL`, defaults to Base Sepolia; `REVERSE_RPC_URL`, defaults to Tempo Moderato). When settlement outruns the gateway's synchronous window the merchant answers "still settling" and the payer re-attempts the same purchase, so a slow corridor still resolves to a confirmed result. For the full walkthrough and independent on-chain verification, see [Settlement proof](../../docs/settlement-proof.md).
>
> **To settle a different corridor,** set `SOURCE_NETWORK` / `SOURCE_ASSET` / `DEST_NETWORK` / `DEST_ASSET` and the RPCs above in your **shell**, not in `.env`. `.env` configures the merchant you start by hand with `npm run dev` (see [Going to testnet / mainnet](#going-to-testnet--mainnet)); this test suite does not read it, so a leftover `.env` cannot change what it settles. Each leg prints its corridor before funds move.

## Settlement outcomes

Cross-chain settlement can take longer than the gateway holds a connection open (~30s). The submitter this example provides **submits and returns what the gateway said — it does not poll for completion.** Polling would hold the payer's own HTTP request open for the whole settlement window (the classic proxy timeout) and would hide the pending state that makes the payer's re-attempt safe. Passing the gateway's `status` through is what lets `verify()` tell these apart:

| `verify()` outcome | What happened | What the payer should do |
|---|---|---|
| a receipt | The payout is on chain: `finalizing`, or `completed` once its chain has made it final | Nothing; the resource is served |
| `SettlementPendingError` | Accepted and still settling, or the submission's outcome is unknown | **Re-attempt the same purchase** — it resolves onto this payment |
| `SettlementFailedError` | Terminal failure | **A new payment, under a new purchase id** — this one can never settle |
| `PaymentRetryableError` | The gateway could not take it this time; nothing charged | Re-attempt the same purchase shortly |
| `PaymentRejectedError` | Refused; nothing charged | Fix the request and pay the same purchase again |

The submitter maps the gateway's refusals onto the last two with `gatewayRefusalOf`. Any other error — a timeout, a `5xx`, a dropped connection — leaves the outcome unknown, since the gateway may have taken the payment, so the submitter answers it as still settling: the payer's re-attempt under the same purchase id resolves onto that payment if it exists, where a failure would send the payer to pay again under a new one.

**When to serve: `settleAt`.** This merchant passes `settleAt: "finalizing"` to `registerServer`, so it serves as soon as the payout is on chain. That is the fast path, and it accepts a risk: if a chain reorganization drops the payout before it is final, the payer is refunded and the resource was served unpaid. `settleAt: "completed"` waits until the payout's chain has made it final — seconds on some chains, minutes on others — and answers "still settling" until then. Choose by what you deliver: a report is cheap to serve twice, a shipment is not. The merchant's log marks a payout served before it was final: `settled — payment … (finalizing: payout on chain, not yet final)`.

Pending and failed demand **opposite** actions, so never collapse them into one "payment failed": reading pending as failed abandons a payment that was about to succeed and invites a second charge; reading failed as pending strands the payer retrying a dead payment. Both reach the payer as a `402` with problem details, distinguished by `type`, and both carry the gateway's `paymentId` as its own field for reconciliation. A `PaymentRetryableError` shares the pending `type` and carries the gateway's `code` instead. A pending answer whose `state` is `refund_available` means the payment was not delivered and its refund waits on the payer, so re-attempting cannot change it: the example payer stops there and says how to return the deposit, and not to pay again under a new purchase id while a late delivery can still complete it.

To watch it locally with no funds, start the merchant with `STUB_PENDING_ATTEMPTS=2`:

```
🎫  → 402: requesting payment (purchase order_986d…)
⏳  → 402: still settling (payment pay_stub_…)
✅  → 200: settled (stub — no funds moved) — payment pay_stub_…
   Destination  Tempo (Moderato) pathUSD — arrived (stub)
```

## Idempotency: what this merchant has to do

**Naming the purchase: point `intentId` at a value your route already has.** MPP needs a per-purchase identifier in the `402` challenge — the payer derives the payment's identity from it and refuses to sign a challenge without one. The merchant must therefore know which purchase a request is for *before* any payment exists, and the request is all it has to go on. This example puts it in the path (`GET /paid/<purchase id>`), the way real merchant routes already carry it:

```ts
// /invoices/4711/pdf, /orders/4711/download, /jobs/abc123/result — use what you have
buildChargeChallenge(corridor, source, FULFILLMENT_AMOUNT, { intentId: purchaseId });
```

A request that names no purchase is refused with a `400` rather than served a challenge the payer would reject anyway.

**Delivering once: your job.** A purchase identifier stops you being *paid* twice, not *delivering* twice: if a payer reuses one across two purchases, the second resolves onto the first payment and the gateway replays its receipt, so a merchant keying delivery on the request ships again. Key it on the receipt's `paymentId` instead — [`src/payments.ts`](src/payments.ts) shows the shape, and in production it is the payments table you already keep for reconciliation. It also makes an honest retry safe: a payer that never received the `200` is served the same result.

## Going to testnet / mainnet

The shipped `.env.example` is already wired for a live **testnet** corridor — it accepts **Base Sepolia USDC** and delivers **Tempo (Moderato) pathUSD**, settling through Atum's testnet gateway (`GATEWAY_URL=https://payment-gw.production-testnet.atum.xyz`). To settle for real instead of the stub, change three values in `.env`:

1. `USE_STUB_SUBMITTER=false` — switch from the canned stub to real settlement.
2. `MPP_SECRET_KEY=` — set a private one (`openssl rand -hex 32`). The default is a public placeholder and the server refuses to start with it once real settlement is enabled.
3. `DEST_ADDRESS=` — your receiving address on the destination chain (Tempo).

The corridor (`SOURCE_*` = Base Sepolia USDC, `DEST_*` = Tempo pathUSD), the amount (`FULFILLMENT_AMOUNT=50000`, i.e. `0.05`), and the markup/deadlines are already set — adjust them for a different corridor, keeping `MARKUP_BPS` within the payer's bound (see [Who does the payer trust?](#who-does-the-payer-trust)). The escrow, role, proxy, and verifier addresses are resolved from the gateway automatically via `corridorFromDefaults` — you don't configure them by hand. Each token's symbol and decimals, which the corridor must also declare, are not filled in by `corridorFromDefaults`: the merchant looks them up itself, at startup, in the same gateway's `GET /v1/defaults` token list — the list payers price the spend cap with. It refuses to start if the gateway does not list `SOURCE_ASSET` or `DEST_ASSET` on its chain, or if the resulting corridor is one the SDK would refuse (for example, two tokens that are not the same money). In stub mode the merchant uses its own small token table (`STUB_KNOWN_TOKENS` in `src/merchant.ts`) instead, and refuses to start on a token it does not list; add the token there to run the stub against it.

Two things to know when changing the corridor here:

- `FULFILLMENT_AMOUNT` is in **atomic units for a 6-decimal token** and does not rescale itself, so a destination asset with different decimals needs a new value.
- This `.env` corridor applies to the merchant you start with `npm run dev`. To repoint the **test suite**, export the same variables instead — see [Testing](#testing).

The payer funds the payment (source token + Base Sepolia gas) — see the [`mpp-make-payments`](../mpp-make-payments) example. Once both are running, a successful real settlement logs the source (Base) and destination (Tempo) transaction links (your ids and hashes will differ):

```
📡  Merchant listening on http://localhost:4030/paid/<purchase id>
🛣️  0.05 pathUSD  ·  Base Sepolia USDC → Tempo (Moderato) pathUSD
🎫  → 402: requesting payment (purchase order_…)
✅  → 200: settled — payment 0xcd49e71041cf5834d7f7599ed31b0028a16d08363d04c202ebdbe3223f404752
   Destination  Tempo (Moderato) pathUSD — arrived
   destination payout: https://explore.testnet.tempo.xyz/tx/0xf941a02fdc39dbff3a2a54aafa9f950fcd6301b28df32b845ca9ba9485408bf3
   source deposit:     https://sepolia.basescan.org/tx/0x4b5e59c9ee03f64fa85bcbda5a20a6ba4c0626e59d19b0a079acafdb0af9ec34
```

For **mainnet** (where authorized by Atum), the steps are identical — point `GATEWAY_URL` at a production gateway and set `SOURCE_*`/`DEST_*` to Atum-authorized mainnet chains and tokens.

> With a real gateway, `verify()` holds the inbound request while the gateway waits for settlement — up to its synchronous window (~30s), never longer. Make sure your server/proxy read timeout and the client's request timeout exceed that. Past the window the merchant answers "still settling" instead of holding on, which is what keeps the request bounded; the payer's re-attempt collects the outcome.

## Session token (optional)

A session token proves to Atum which merchant is calling. With `USE_SESSION_TOKEN=true`, every call the merchant makes to the Payment Gateway (the corridor lookups at startup and each payment it submits) carries one. The gateway does not require it, so this mode is off by default. [Session tokens](https://docs.atum.xyz/get-started/identity/session-tokens) explains what a session changes.

The token comes from Atum's authorization service. At startup the merchant signs a presentation of its own Known to Atum credential, the one with role `merchant`, and exchanges it for a short-lived token. `createSessionTokenSource` from `@atumlabs/payment-gateway-client/signing` keeps the token current, and the merchant hands it to the gateway client, which asks it for the headers of every call: `Authorization: DPoP <token>` and a fresh `DPoP` proof for that call's method and URL.

```ts
const session = createSessionTokenSource({ authUrl, credentials, signer: signerFromEthersWallet(wallet), onError });
const gateway = new PaymentGatewayClient({ BASE: GATEWAY_URL, session });
```

**Sign the session with the payout wallet's key.** Atum admits a merchant session only on a payment whose every destination is the session's own wallet, and refuses any other payment that carries it with `session_destination_mismatch`. So the credential is issued to your payout wallet, and `MERCHANT_PRIVATE_KEY` must be that wallet's key: the merchant refuses to start when its address is not `DEST_ADDRESS`.

To run the merchant with its session, set these in `.env` next to the [real-settlement values](#going-to-testnet--mainnet):

| Variable | Description |
|---|---|
| `USE_SESSION_TOKEN` | `true` turns the mode on. It needs `USE_STUB_SUBMITTER=false`: the stub submits in-process, so it makes no gateway call to carry a token. |
| `MERCHANT_PRIVATE_KEY` | The private key of the payout wallet in `DEST_ADDRESS` (0x-prefixed 32-byte hex). It signs the session, never a payment. |
| `CREDENTIAL_FILE` | The path to your merchant's Known to Atum credential (role `merchant`), the JSON Atum issued to the payout wallet. `credential.json` is gitignored. |
| `AUTH_URL` | Only for another environment. Defaults to the testnet authorization service, `https://auth.production-testnet.atum.xyz`. Use the same environment as your credential: a testnet credential is not valid on mainnet. |

With a token in hand, startup prints whom it is for before the merchant listens:

```
🎫  Session token for 0x…, sent on every gateway call
📡  Merchant listening on http://localhost:4030/paid/<purchase id>
```

If the authorization service issues no token, the merchant names the service's answer (its HTTP status and error code) and exits with status `1` instead of serving without one:

```
No session token (<status> <code>): the authorization service at https://auth.production-testnet.atum.xyz issued none for the credential in CREDENTIAL_FILE. The merchant does not start without one when USE_SESSION_TOKEN=true.
```

**After startup, a failed renewal never fails a payment.** The source starts a new session shortly before the token expires, while it keeps sending the held one. If that fails, it sends the held token while it is valid, and after that the calls go without one until a renewal succeeds; the merchant logs each failure as `No session token (…)`.

To settle the funded test with the merchant's session, export the same variables alongside `RUN_REAL_E2E=1 PRIVATE_KEY=… DEST_ADDRESS=…`; the test then also checks that the merchant started its session.

## Project structure

```
src/
├── merchant.ts     # The mppx server — gate a route behind MPP payment
├── display.ts      # Shared terminal chrome (banner, corridor, amount)
├── payments.ts     # What has been delivered, keyed by payment — so nothing ships twice
├── session.ts      # Optional session mode: the merchant's session token for each gateway call
├── stub-auth.ts    # In-process authorization service for the session tests
├── session.test.ts # Session mode against in-process stand-ins: headers, payout key, refusals
└── smoke.test.ts   # End-to-end check: boots both apps together and verifies a payment succeeds
```

## Further reading

- [MPP](https://mpp.dev)
- [Atum documentation](https://docs.atum.xyz)
