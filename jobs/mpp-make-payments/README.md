# mpp-make-payments

An example client that programmatically pays for an HTTP-gated resource over the [Machine Payments Protocol (MPP)](https://mpp.dev) using Atum's `atum-escrow` method.

> Licensed under MIT — see the [root LICENSE](../../LICENSE). The packages, gateway, chains, assets, and corridors shown here are the hosted testnet defaults. Atum makes no promise of support, maintenance, compatibility, or production availability.

## How it works

The client handles the full payment flow automatically:

1. Requests the resource — receives a `402 Payment Required` with an `atum-escrow` challenge.
2. Reads the corridor terms from the challenge.
3. Checks the escrow, roles and amounts the challenge names against the Atum gateway it trusts, and refuses to sign the payment if they don't match — see [Who does the payer trust?](#who-does-the-payer-trust). A refused challenge stops here, before any request to `RPC_URL`.
4. With `RPC_URL` set (a real payment), checks that `RPC_URL` is on the challenge's chain and sends a one-off `approve(Permit2)` transaction if your allowance for the source token is short, waiting for it to confirm — see [Going to testnet / mainnet](#going-to-testnet--mainnet). Either failing stops the purchase.
5. Signs a Permit2 authorization for the source token — signing itself costs nothing on-chain, and the escrow deposit executes only when the merchant settles.
6. Retries the request with the signed credential.
7. If settlement outruns the gateway's synchronous window, re-attempts the **same purchase** until it reaches a terminal outcome — see [Retries and idempotency](#retries-and-idempotency).

## Who does the payer trust?

A merchant's challenge names the escrow contract that will hold your deposit and the parties allowed to move it. The client never takes those from the merchant on faith: a merchant that named its own contract as the escrow could take up to the whole spend cap.

- **The trust source is yours.** It is the gateway in `GATEWAY_URL` when set, otherwise Atum's production gateways (mainnet and testnet — which is why the [testnet run](#going-to-testnet--mainnet) needs no `GATEWAY_URL`). The client asks it `GET /v1/defaults?chain_id=…`. It is your configuration and is never read from the challenge.
- **What is compared.** The challenge's `escrow`, `reserver` and `releaser` must be the source chain's escrow, quote selector and fulfillment-verifier account, and its `fulfillmentProxy` the destination chain's fulfillment proxy.
- **What the spend cap may be.** Both tokens must be listed by the trust source and be the same money (the same symbol, or pegged to each other, e.g. USDC and pathUSD), and the cap may exceed the amount the merchant receives by at most 500 bps (5%). `registerClient`'s `maxMarkupBps` and `pegGroups` options change those limits.
- **On a local devnet or a staging deployment, set `GATEWAY_URL` to its gateway.** Atum's production gateways don't vouch for it, so every payment is refused with an `AtumEscrowTrustError` (for example `UNTRUSTED_ESCROW`, or `CHAIN_NOT_TRUSTED` for a chain they don't serve) and no payment is signed or approved.

The stub merchant answers `/v1/defaults` for its own placeholder corridor so the offline demo can pay; a real merchant never does, because a payer's trust source must never be the party being paid.

## Retries and idempotency

Cross-chain settlement can take longer than the gateway holds a connection open (~30s). Rather than the merchant hanging on — which is what runs into proxy timeouts — `verify()` reports the payment as still settling, and **re-attempting the same purchase collects the result.** The gateway resolves the re-attempt onto the same payment, so it costs nothing and cannot charge twice. [`src/purchase.ts`](src/purchase.ts) does this:

```
  ⏳  still settling (payment pay_…) — 31s elapsed, re-attempting in 5s
  ⏳  attempt 2/20 …
  ✅  Payment settled after 2 attempts. — payment pay_…
   Destination  Tempo (Moderato) pathUSD — arrived
Status: 200
```

A dropped connection is re-attempted the same way, without waiting: a server or proxy can close an idle keep-alive connection just as the payer reuses it, and a fresh connection usually succeeds. After three network errors in a row the payer stops and prints the cause, for example `did not complete: fetch failed: ECONNREFUSED` when nothing is listening at `MERCHANT_URL`.

Only the first attempt is slow — it creates the payment; re-attempts return immediately, so the interval paces the wait. Each attempt fetches a fresh `402` and signs a **new** credential: `quote_deadline` is an absolute timestamp, so a signed credential goes stale within seconds and `verify()` refuses it. What makes the attempts one payment is the **purchase identifier**. MPP gives the payer no channel to carry it, so the merchant needs it *before* it can build the challenge — this client therefore puts it in the URL, and the merchant stamps it into the challenge from there:

```
GET /paid/order_9f3c2a1b7d4e5c6a8b0f
```

### It names a payment, not an order

A payment that fails terminally spends its identifier for good, so an order that outlives a failed payment needs a new one for the next attempt:

```
order books-123 → payment 1 (books-123-1) → FAILED   ← that identifier is now dead
                → payment 2 (books-123-2) → settles  ← the order is paid
```

So derive it from both — your order id plus a counter you bump for each new payment attempt at that order: `` `${order.id}-${order.paymentAttempts}` ``. Reuse it on every attempt at one payment; never across two purchases — the second would resolve onto the first payment, so the buyer gets the goods twice and the merchant is paid once. Nothing can detect that, which is why the merchant keys fulfilment on the receipt's `paymentId` (see [`mpp-accept-payments`](../mpp-accept-payments)).

This example pays for one purchase per run, so it generates an identifier per run and prints it. Pass `PURCHASE_ID` **only** to resume a payment interrupted while still settling — never set it in `.env`, or every run would re-attempt the same payment and later runs would be served without paying.

## Pair with mpp-accept-payments

This example is designed to work alongside [`mpp-accept-payments`](../mpp-accept-payments), which runs the merchant server on `http://localhost:4030`. Run that first (its default stub submitter needs no funds), then run the client here.

## Prerequisites

- **Node.js 20+** — includes npm. On Node 20 the install prints `EBADENGINE` for a couple of transitive deps that declare `engines.node >= 22`; install and stub runs still succeed, and Node 22+ silences it.
- **A funded testnet wallet** — only for a real (non-stub) settlement: it needs the source token plus a little gas on the source chain. The client grants the Permit2 approval itself, so there is no manual approval step. Not needed against the merchant's default stub submitter.

## Quickstart

### 1. Install dependencies

```bash
npm install
```

### 2. Configure environment

```bash
cp .env.example .env
```

**A stub run needs no `.env` at all** — skip to `GATEWAY_URL=http://localhost:4030 npm run pay`. The payment is signed offline and never touches a chain, so with `PRIVATE_KEY` unset the client generates a throwaway key for the run and prints its address. Copy `.env.example` when you move to real settlement:

| Variable | Required | Description |
|---|---|---|
| `PRIVATE_KEY` | For real settlement | 0x-prefixed 32-byte hex private key for the payer wallet; the source account is derived from it. Must be funded. Leave it unset against the stub merchant and the client generates one per run. |
| `MERCHANT_URL` | No | Base URL of the MPP-gated resource; the client appends the purchase id. Defaults to `http://localhost:4030/paid`. |
| `GATEWAY_URL` | No | The Atum gateway this payer trusts. Before signing, the client checks the escrow and roles in the merchant's challenge against this gateway's `GET /v1/defaults` and refuses a payment through any other. Defaults to Atum's production gateways. Set `http://localhost:4030` against the stub merchant (it answers for its own placeholder corridor), or a local devnet's gateway. It is the payer's choice and never comes from the challenge. |
| `RPC_URL` | No | Source-chain RPC URL (Base Sepolia). When set, the client approves the source token (Permit2) before paying, so the escrow deposit does not revert at settlement. Leave blank against the stub merchant. |

> `PURCHASE_ID` is **not** a `.env` value — the client generates one per run and prints it. Pass it on the command line only, to resume an interrupted payment. See [Retries and idempotency](#retries-and-idempotency).

> **Switching wallets or environments?** If you previously exported `PRIVATE_KEY` in your shell (e.g. `export PRIVATE_KEY=0x…`), that value takes precedence over `.env` — `dotenv` does not replace variables already set in your environment. After editing `.env` you may silently keep signing with the old key. Run `unset PRIVATE_KEY` so the value from `.env` is used, then re-run the client.

### 3. Run the client

```bash
GATEWAY_URL=http://localhost:4030 npm run pay
```

Against the stub merchant, `GATEWAY_URL` points the client's trust check at the merchant, which answers for its placeholder corridor; drop it when paying a real merchant, and the client trusts Atum's production gateways. Expected output when paired with the stub merchant:

```
⚡  ATUM · MPP payer · stub  ·  no funds
🔑  No PRIVATE_KEY set — signing this stub run with a throwaway key (0x…).
Trusting the corridors vouched for by http://localhost:4030.
🎯  Purchase order_986d1b6ed264bde2bacd
📡  Requesting resource: http://localhost:4030/paid/order_986d1b6ed264bde2bacd
  ✅  Payment settled.
   Destination  Tempo (Moderato) pathUSD — arrived (stub)
Status: 200
Payment-Receipt header: present
{
  "status": "fulfilled",
  "message": "Payment received. Report delivered.",
  "report": {
    "id": "rpt_acme_q3_2026",
    "title": "ACME Q3 treasury operations brief",
    "format": "application/pdf",
    "pages": 14,
    "url": "/reports/rpt_acme_q3_2026"
  }
}
```

To watch the re-attempt loop that resolves a slow settlement, start the merchant with `STUB_PENDING_ATTEMPTS=2` (see [`mpp-accept-payments`](../mpp-accept-payments)) — no funds; point `GATEWAY_URL` at the merchant as in the stub run.

## Testing

```bash
npm test
```

This verifies the retry behavior described above against a server that fails a couple of times before succeeding — no live merchant needed. To test this client together with a real `mpp-accept-payments` merchant instead, run `npm test` from [`../mpp-accept-payments`](../mpp-accept-payments) — that test drives both apps together.

## Going to testnet / mainnet

The shipped `.env.example` is wired for the **Base Sepolia → Tempo** testnet corridor: `MERCHANT_URL=http://localhost:4030/paid` (the sibling merchant) and `RPC_URL=https://sepolia.base.org` (the Base Sepolia source chain) are already set. To pay for real:

1. `PRIVATE_KEY=` — the payer wallet's key.
2. Fund that wallet on **Base Sepolia**: the source token (**USDC**, ~`0.06` to cover the `0.05` charge plus the 3% markup cap) and a little **ETH** for the Permit2 approval's gas. With `RPC_URL` set, the client approves the source token (Permit2) for you before paying — via the `ensureSourceApproval` helper in `@atumlabs/mppx-atum-escrow/client` — so the escrow deposit does not revert at settlement.
3. Point `MERCHANT_URL` elsewhere only if the merchant isn't the local default.
4. Leave `GATEWAY_URL` unset (remove it from `.env` if you set it for the stub run), so the client trusts Atum's production gateways — see [Who does the payer trust?](#who-does-the-payer-trust).

On success the client prints — on the first run the approval line shows the Permit2 approval tx (below); on later runs, once the allowance is set, it reads `Source token already approved.`:

```
✍️  Approved source token (tx 0x1d6f4c2824186d333c612308420d9c563002cf878e8b1649af4e19fc790f2376).
🎯  Purchase order_…
📡  Requesting resource: http://localhost:4030/paid/order_…
  ✅  Payment settled.
   Destination  Tempo (Moderato) pathUSD — arrived
Status: 200
Payment-Receipt header: present
{
  "status": "fulfilled",
  "message": "Payment received. Report delivered.",
  "report": {
    "id": "rpt_acme_q3_2026",
    "title": "ACME Q3 treasury operations brief",
    "format": "application/pdf",
    "pages": 14,
    "url": "/reports/rpt_acme_q3_2026"
  }
}
```

Verify the movement on `sepolia.basescan.org` (USDC leaves the payer wallet) and `explore.testnet.tempo.xyz` (pathUSD arrives — import token `0x20c0000000000000000000000000000000000000`, 6 decimals). The merchant terminal also prints the source and destination transaction links.

For **mainnet** (where authorized by Atum), the steps are identical with Atum-authorized mainnet chains/tokens and a merchant settling through a production gateway.

## Project structure

```
src/
├── client.ts         # The mppx client — names the purchase and pays for the resource
├── display.ts        # Shared terminal chrome (banner, corridor, amount)
├── purchase.ts       # Re-attempts the purchase until settlement reaches a terminal outcome
└── purchase.test.ts  # Verifies pending is retried and a terminal failure is not
```

## Further reading

- [MPP](https://mpp.dev)
- [Atum documentation](https://docs.atum.xyz)
