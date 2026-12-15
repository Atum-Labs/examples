# pgc-make-payments-with-quote

An example client that asks settlers for quotes through the Atum Payment Gateway, shows every quote, awards the cheapest that checks out, and collects the payment, using [`@atumlabs/payment-gateway-client`](https://www.npmjs.com/package/@atumlabs/payment-gateway-client).

There is no paired merchant. Like [`pgc-make-payments`](../pgc-make-payments), this is the direct gateway path (quote request → award → collect), not an HTTP-gated `402` resource.

> Licensed under MIT — see the [root LICENSE](../../LICENSE). The packages, gateway, chains, assets, and corridors shown here are testnet defaults. Atum makes no promise of support, maintenance, compatibility, or production availability.

## How it differs from pgc-make-payments

|  | [`pgc-make-payments`](../pgc-make-payments) (`npm run pay`) | This app (`npm run quote`) |
| --- | --- | --- |
| Gateway calls | `POST /v1/payments` | `POST /v1/payments/quote-requests`, then `POST /v1/payments/awards` |
| Who chooses the settler | The gateway, from the settlers' quotes | You: you see every quote first |
| What you sign | The payment, up to `MAX_SOURCE_AMOUNT`, before any settler quotes | No payment until you choose; then the deposit for that quote's exact source amount |

Both apps use the same settings, corridor and stub, and collect the payment the same way: their `src/setup.ts`, `src/purchase.ts`, `src/stub-gateway.ts` and `src/stub-auth.ts` are copies of the files in [`shared/pgc/`](../../shared/pgc). To change them, edit them there and run `npm run sync:shared` from the repo root. [`pgc-make-payments`](../pgc-make-payments) explains the settings, the retries and statuses, and the session token in full.

## How it works

`npm run quote` asks settlers for quotes before anything is signed, shows every quote, and awards one:

1. Opens a quote request for the corridor, amount and `MAX_SOURCE_AMOUNT` in your settings. Opening it authorizes no payment.
2. Reads the quotes once the quote window closes, and lists each one, cheapest first, with what was checked or why it cannot be awarded.
3. Awards the cheapest quote whose settler signature verifies, that is within `MAX_SOURCE_AMOUNT`, and whose award deadline has not passed. The award signs the deposit for exactly that quote's source amount.
4. Collects the payment as `pgc-make-payments` does, with the same output and exit codes: `0` once the payment completes, `5` if the wait ends with the payout on chain but not yet final.

## Prerequisites

- **Node.js 20+** — includes npm.
- **A funded testnet wallet** — only for a real (non-stub) settlement: it needs the source token plus a little gas on the source chain. The client grants the Permit2 approval itself. Not needed against the default stub.

## Quickstart

```bash
npm install
npm run quote
```

**A stub run needs no `.env` at all.** Nothing is signed on a chain, so with `PRIVATE_KEY` unset the client generates a throwaway key for the run and prints its address. For real settlement, copy `.env.example` to `.env`; the variables are the same as [`pgc-make-payments`](../pgc-make-payments#2-configure-environment).

Expected output on the stub:

```
⚡  ATUM · Payment Gateway client · quote · stub  ·  no funds
🔑  No PRIVATE_KEY set — signing this stub run with a throwaway key (0x…).
🎯  Request pmt_f45bb75a9adc49258f64
🛣️  0.05 pathUSD  ·  Base Sepolia USDC → Tempo (Moderato) pathUSD
📡  Requesting quotes via stub gateway
💬  2 quotes (qr_stub_0000000000000000)
    0.050005 USDC from settler 0x00000000000000000000000000000000000000a2  ·  stub quote, signature not checked
    0.05001 USDC from settler 0x00000000000000000000000000000000000000a1  ·  stub quote, signature not checked
🏆  Awarding 0.050005 USDC from settler 0x00000000000000000000000000000000000000a2
  ✅  Payment settled. — payment pay_stub_0000000000000000
   Destination  Tempo (Moderato) pathUSD — arrived (stub)
Status: completed
```

The stub's quotes come from no settler, so they carry no signature, and the stub run does not check one. Against a real gateway a quote line shows `✓ signed by did:pkh:…` with the settler's DID, or `✗` and the reason the quote is skipped.

## Choosing settlers

A valid signature says only that some key signed the quote. To award only settlers you trust, add your own list to [`src/client.ts`](src/client.ts) and compare `signerDID` with it in `check`, right after the signature is verified:

```ts
// beside the other settings, at the top of the file
const trustedSettlers = new Set(["did:pkh:eip155:84532:0xYourTrustedSettler"]);

// in check, after `const verified = await verifyFulfillmentQuote(quote);`
if (verified.valid && !trustedSettlers.has(verified.signerDID ?? "")) return { problem: "settler not trusted" };
```

## Resuming

The award uses the printed request id as its own. One request id is one payment, whether this app or `pgc-make-payments` made it: both sign the same deposit nonce, so at most one deposit can land.

If a run stops after its award, re-run it under the request id it printed, for example `REQUEST_ID=pmt_f45bb75a9adc49258f64 npm run quote`, with `USE_SESSION_TOKEN=true` in front if the run had it. The re-run re-opens the same quote request, finds the quote it awarded, and follows that quote's payment to its outcome: it signs nothing and never awards a second quote. If the first run stopped before any award was recorded, the re-run awards as a first run does.

Under the same `USE_SESSION_TOKEN` setting, a request id that `pgc-make-payments` used is refused, and the run names the app and script to resume it with. A quote request whose quotes all passed their award deadline, with none awarded, cannot be awarded; a run without `REQUEST_ID` asks for new quotes.

## Session token (optional)

With `USE_SESSION_TOKEN=true`, every gateway call (the quote request, the award and each status check) carries the session token, and the wallet signs the quote request, as `pgc-make-payments` signs its payment request. The run prints `🔏  Quote request signed by 0x…, the session's wallet`. A stub run needs nothing more: `USE_SESSION_TOKEN=true npm run quote`. See [`pgc-make-payments`](../pgc-make-payments#session-token-optional) for what a real session needs.

## Quotes from the CLI

The same package ships command-line tools for the quote flow. After `npm install` they are on `npx`. They talk to a live gateway, not the stub, and an award needs the same Permit2 approval (`npx approve-permit2`, see [`pgc-make-payments`](../pgc-make-payments#cli-copy-paste)).

```bash
export SENDER=0xYourPayerAddress
export DEST=0xYourReceivingEOA
export GATEWAY=https://payment-gw.production-testnet.atum.xyz
export SOURCE=eip155:84532/erc20:0x036CbD53842c5426634e7929541eC2318f3dCF7e
export DESTINATION=eip155:42431/erc20:0x20c0000000000000000000000000000000000000
```

From a script, `request-quote` opens the quote request, prints the quotes and the body it sent as JSON, and signs nothing:

```bash
# 1. ask for quotes, sign nothing
npx request-quote --gateway "$GATEWAY" \
  --max-source-amount 50010 \
  --request-id quote_demo_1 \
  "$SENDER" 50000 "$SOURCE" "$DEST" "$DESTINATION" \
  > quotes.json
```

```bash
# 2. award the cheapest quote in the file, and wait for the payout
npx award-quote --from quotes.json --gateway "$GATEWAY" --wait
```

Award before the quotes' `award_deadline`. `award-quote` checks each quote's settler signature first, and its exit codes are those of `send-payment`. Re-running the same award returns the payment the first one made.

At a terminal, `request-quote` does both steps in one run: it lists the quotes, you pick one with ↑/↓ and Enter and confirm what you pay, and it pays it:

```bash
npx request-quote --gateway "$GATEWAY" --wait \
  --max-source-amount 50010 \
  --request-id quote_demo_2 \
  "$SENDER" 50000 "$SOURCE" "$DEST" "$DESTINATION"
```

List a quote request's quotes again with `npx quote-status --gateway "$GATEWAY" qr_…`. To take quotes only from settlers you trust, add `--allow-settler` with a settler's DID to `request-quote`, once per settler.

## Testing

```bash
npm test
```

Hermetic: the quote flow from quote request to award and collection runs against the in-process stub — no gateway, no funds, no key required. The session-token cases run against an in-process authorization service as well, and check that the quote request's document proof verifies and recovers to the payer's wallet.

From the repo root, `npm run test:e2e:pgc-quote` settles one real payment through a quote on production-testnet. It needs the same settings as a real `pgc-make-payments` run.

## Project structure

```
src/
├── client.ts        # quote request → list quotes → award one
├── quotes.ts        # which quote to award, and the quote request body the award signs
├── display.ts       # Shared terminal chrome (banner, corridor, amount)
├── purchase.ts      # waitForStatus until the payment is terminal
├── setup.ts         # settings and checks, gateway client, approval, session, outcome
├── stub-auth.ts     # in-process authorization service for stub session runs
└── stub-gateway.ts  # in-process gateway for stub runs and smoke tests
```

`display.ts` is a copy of `shared/display.ts`; `purchase.ts`, `setup.ts`, `stub-auth.ts` and `stub-gateway.ts` are copies of `shared/pgc/`. Edit them there, not here.

## Further reading

- [Build with the SDK](https://docs.atum.xyz/get-started/start-building/build-with-the-sdk)
- [Using the CLI](https://docs.atum.xyz/get-started/start-building/using-the-cli)
- [Atum documentation](https://docs.atum.xyz)
