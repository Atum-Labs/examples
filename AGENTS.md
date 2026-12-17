# AGENTS.md

Atum examples for accepting and making payments over **x402**, **MPP**, and the direct Payment Gateway client (**PGC**), and for carrying identity on a payment (**Atum ID**, under `jobs/identity/`). Licensed under MIT — see [`LICENSE`](./LICENSE).

**Tested corridor:** Atum supports many corridors ([supported assets](https://docs.atum.xyz/get-started/reference/supported-assets)); the corridor these examples are hardened against is **Base Sepolia USDC ↔ Tempo (Moderato) pathUSD**. The [root README](./README.md) is the source of truth for that hardened corridor and its status; each app's `.env.example` holds the exact chains, assets, and addresses it's wired to. Other supported corridors work but aren't hardened here — prefer the hardened one for anything you need to rely on.

## Layout

Two top-level folders:

- **`jobs/`** — granular apps, one job each, stub mode by default, run in CI on every change. They are the source of truth for how a payment or a presentation works. Every app below lives here.
- **`demos/`** — end-to-end solutions, with or without a UI, built from the jobs. A demo with a stub mode can opt in to CI (root `ci:all` and `test:demos`); funded runs never run in CI. Never copy logic into a demo that a job should own: fix it there and reuse it.

Each app is a standalone npm package (no workspaces). The repo root has a thin orchestration `package.json` (scripts only, no deps) to install/typecheck/test all apps at once — see [`jobs/README.md`](./jobs/README.md#running-the-tests). x402 and MPP pair by protocol: an `accept` merchant + a `make` payer. PGC is a client-only path with no merchant pair: `pgc-make-payments` lets the gateway choose the settler (prepare → sign → submit → collect), and `pgc-make-payments-with-quote` shows every quote and awards one (quote request → award → collect).

| App, under `jobs/` | Role | Port | Pairs with |
| --- | --- | --- | --- |
| `x402-accept-payments` | merchant | 4020 | `x402-make-payments` |
| `x402-make-payments` | payer | — | `x402-accept-payments` |
| `x402-make-payments-standard-scheme` | payer | — | — (any merchant on the standard x402 scheme) |
| `mpp-accept-payments` | merchant | 4030 | `mpp-make-payments` |
| `mpp-make-payments` | payer | — | `mpp-accept-payments` |
| `pgc-make-payments` | payer | — | — (direct Payment Gateway client; the gateway chooses the settler) |
| `pgc-make-payments-with-quote` | payer | — | — (direct Payment Gateway client; you see every quote and award one) |
| `identity/show-for-each-payment` | payer | — | — (presents a credential on a payment) |
| `identity/show-for-session` | session client | — | — (session token on gateway calls) |

Demos, under `demos/`: [`bring-your-own-credential`](./demos/bring-your-own-credential) runs an agent (payer) and a merchant in one process; the merchant checks a third-party credential before it settles.

- Each app has its own `README.md` — read it before changing that app. [`jobs/identity/README.md`](./jobs/identity/README.md) explains the identity examples and the order to read them in.
- Cross-cutting settlement/reliability guide: [`docs/settlement-proof.md`](./docs/settlement-proof.md).

## Setup, run, test

- Node.js 20+. Each app runs standalone (`cd jobs/x402-accept-payments`); the repo root has orchestration scripts to run every app together. On Node 20, MPP installs print `EBADENGINE` for transitive deps that declare `>=22` — install and stub runs still succeed; Node 22+ silences it. The x402 apps are unaffected.
- Run: merchants use `npm run dev`; payers use `npm run pay`, except `pgc-make-payments-with-quote`, which uses `npm run quote`. **Stub mode is the default** — x402/MPP run the full `402 → pay → 200` flow locally, and the PGC apps run prepare → sign → submit → collect and quote request → award → collect against an in-process stub. No hosted gateway, facilitator, funds, or keys: the payer signs offline, so with `PRIVATE_KEY` unset it generates a throwaway key per run and logs the address. The x402 (`atum-escrow`) and MPP payers check the escrow and roles a merchant names against an Atum gateway they trust before signing, so their stub runs set `GATEWAY_URL` to the stub merchant (`http://localhost:4020` for x402, `http://localhost:4030` for MPP): it answers `/v1/defaults` for its own placeholder corridor. `PRIVATE_KEY` is still required when `RPC_URL` is set (or, for PGC, `USE_STUB_GATEWAY=false`), which is what marks a run as real settlement.
- Verify from the repo root: `npm run typecheck` and `npm test` (smoke, no funds) run every app; `npm run test:e2e` runs the funded settlement for x402 and MPP — **both directions of the shipped corridor by default** (the hardened Base ↔ Tempo), needing `PRIVATE_KEY` + `DEST_ADDRESS` exported. The reverse leg spends pathUSD on Tempo (also covers gas — Tempo has no native gas token; fund via `cast rpc tempo_fundAddress <addr> --rpc-url https://rpc.moderato.tempo.xyz`); its source RPC defaults to the public Moderato endpoint (override `REVERSE_RPC_URL`). Set `SKIP_REVERSE=1` to limit a run to the forward leg. Every app has its own `npm test`; the funded x402/MPP e2e lives in the `accept` apps and spawns the real `make` client, so it covers both sides. `npm test` also runs `test:demos`, the demo's typecheck and offline tests (in CI too); its funded run is separate, `npm run test:e2e:demos` (`PRIVATE_KEY` funded on Tempo, `DEST_ADDRESS` on Base Sepolia). Tests are Node's built-in runner via `tsx`. The demo kit in `demos/kit` needs Node 24 and isn't in `npm test`: install it with `npm run ci:demos:node24` (which also installs `jobs/x402-make-payments-standard-scheme`, whose `.ts` files the kit imports) and test it with `npm run test:demos:node24`.
- `.env` is gitignored; copy from each app's `.env.example`. Never commit secrets.

## Domain gotchas (agents get these wrong)

- **Retry by re-attempting the purchase, not by replaying bytes.** Deadlines are absolute timestamps, so a signed payment goes stale within seconds. On x402/MPP: fetch a fresh 402, re-sign, and keep the same purchase identifier — that is what makes the attempts one payment. On `pgc-make-payments` there is no 402: reuse the same `request_id` (re-sign with fresh deadlines is fine; the economics must not change). `pgc-make-payments-with-quote` differs: see the quote request rule below. See `jobs/*/src/purchase.ts`.
- **x402 (`atum-escrow`)/MPP: never poll for settlement, and never hold a request open for it.** When settlement outruns the gateway's ~30s synchronous window, the merchant reports the payment as still settling and the payer's re-attempt collects the outcome. Both of those protocols behave identically here.
- **PGC is the exception: `waitForStatus` is the SDK's collection mechanism** (and what `send-payment --wait` uses). There is no merchant and no 402 to re-attempt. Do not invent a purchase loop, and do not hold a caller open by blocking on submit — submit, then wait or re-run under the same `request_id`.
- **`x402-make-payments-standard-scheme` is the other exception: it polls.** The merchant is a stock x402 merchant that knows nothing of Atum, so the payer polls the payment's status for the settlement operator's transfer authorization (keeping on through a failed check), then hands it to the merchant. An interrupted run resumes under the same `REQUEST_ID`, and reads the chain before sending, so a transfer is never sent twice. Real mode is `USE_STUB_GATEWAY=false` with a pinned `FULFILLMENT_PROXY`. Once the payment is submitted, or on any `REQUEST_ID` resume, it never exits 1 ("nothing deposited"). See `jobs/x402-make-payments-standard-scheme/src/client.ts`.
- **Pending and failed need opposite actions.** Pending → re-attempt the same purchase / `request_id`. Terminal failure → that identifier is spent for good; the same goods need a NEW id. Never collapse them into "payment failed".
- **A PGC quote request is awarded once.** `pgc-make-payments-with-quote` awards under the bare `REQUEST_ID`, the id `pgc-make-payments` would submit under: one id is one payment whichever app made it, both sign the same Permit2 nonce, so at most one deposit lands, and under the same `USE_SESSION_TOKEN` setting the gateway refuses the other app's terms with `IDEMPOTENCY_TERMS_MISMATCH`. A re-run under the same `REQUEST_ID` (and the same `USE_SESSION_TOKEN` setting) follows the payment of the quote that carries `awarded_payment_id`: it signs nothing and never awards a cheaper new quote. See `jobs/pgc-make-payments-with-quote/src/client.ts`.
  - **The two PGC apps pay the same way.** Their `src/setup.ts`, `src/purchase.ts`, `src/stub-gateway.ts` and `src/stub-auth.ts` are copies of the files in [`shared/pgc/`](./shared/pgc). Edit them there and run `npm run sync:shared`, never in an app: `scripts/display-parity.test.mjs` fails if a copy drifts.
- **Key fulfilment on the payment id the receipt names, never on the request.** An identifier stops you being paid twice, not delivering twice. See `jobs/*/src/payments.ts`. PGC has no fulfilment layer in this repo — still key any delivery you add on `payment_id`, not `request_id`.
- **Real settlement is opt-in and moves real testnet funds:** `USE_STUB_FACILITATOR=false` (x402 `atum-escrow`) / `USE_STUB_SUBMITTER=false` (MPP) / `USE_STUB_GATEWAY=false` (PGC and `x402-make-payments-standard-scheme`), or `RUN_REAL_E2E=1 PRIVATE_KEY=… DEST_ADDRESS=… npm test`. Startup guards refuse the placeholder MPP secret and an invalid `DEST_ADDRESS` in real mode — keep those guards intact.
- **Real settlement needs an `approve(Permit2)` per source token/chain** — the payers handle it via `ensureSourceApproval` when `RPC_URL` (`SOURCE_RPC_URL` for `x402-make-payments-standard-scheme`) is set, so there is no manual step. Do not reintroduce one.
- Corridor contract addresses come from the gateway's `GET /v1/defaults` at startup — do not hardcode them. The one exception is the demo kit's deposit pins: a demo's stack names the settlement vault, reserver and releaser its wallet checks a deposit against, on purpose, so the gateway being paid can't choose them. Don't switch them to `/v1/defaults`; see "Deposit pins" in [`demos/kit/README.md`](./demos/kit/README.md).
- **Identity is not authorization.** A presentation says who signed the payment; it never authorizes a transfer, and a payment without one still settles. Under `audit` and `permissive` enforcement a failed presentation gets the same response as a verified one, so never read a `completed` payment as proof the credential passed.
  - **The two identity apps judge a credential the same way.** `src/checks.ts` and `src/stub-issuer.ts` are identical in both, and `scripts/display-parity.test.mjs` fails if they drift: change both. `TAMPER` names mean the same rule in both apps.
  - **A payment's presentation names the payment's content hash** (`computeRequestHash`), not its `request_id`, and the environment by its exact `did:web`. Sign the document (`signDeclaration`) and the presentation with the wallet that signed `sender_auth`.

## Conventions

- TypeScript, strict, ESM (`"type": "module"`); import local files with the `.js` extension.
- Every `src/**` file carries the [`SOURCE-HEADER.txt`](./SOURCE-HEADER.txt) copyright notice — preserve it; add it to new source files. (Markdown docs don't carry it.)
- Keep examples self-contained and readable: comments explain *why* (protocol/settlement intent), not *what*.
- **`display.ts` has one source: [`shared/display.ts`](./shared/display.ts).** Edit it there and run `npm run sync:shared`, which copies it into every app listed in [`scripts/sync-shared.mjs`](./scripts/sync-shared.mjs). Each app keeps its committed copy so it still runs standalone. `scripts/display-parity.test.mjs` fails if a copy drifts, or if an app's `display.ts` isn't listed — add a new app there.
