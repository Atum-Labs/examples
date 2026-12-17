# Jobs

One granular job per app: a payer or a merchant for one protocol, or one way of showing a credential. Each starts in stub mode with no funds, runs in CI on every change, and is wired to the testnet corridor we harden. Copy the parts you need into your own integration.

| App | The job |
| --- | --- |
| [`x402-accept-payments`](x402-accept-payments) | Accept a payment over x402 (merchant, port 4020) |
| [`x402-make-payments`](x402-make-payments) | Pay an x402 merchant |
| [`x402-make-payments-standard-scheme`](x402-make-payments-standard-scheme) | Pay an x402 merchant on the standard scheme (`exact`), from a wallet on another chain |
| [`mpp-accept-payments`](mpp-accept-payments) | Accept a payment over MPP (merchant, port 4030) |
| [`mpp-make-payments`](mpp-make-payments) | Pay an MPP merchant |
| [`pgc-make-payments`](pgc-make-payments) | Pay through the Payment Gateway client directly, with no merchant; the gateway chooses the settler |
| [`pgc-make-payments-with-quote`](pgc-make-payments-with-quote) | Pay through the Payment Gateway client directly, after seeing every settler's quote and awarding one |
| [`identity/show-for-session`](identity/show-for-session) | Show your credential once, and be recognized on every gateway call for a while |
| [`identity/show-for-each-payment`](identity/show-for-each-payment) | Show your credential on a single payment |

[`identity/`](identity) explains the identity apps and the order to read them in. For the environments these apps run against, see the [root README](../README.md#environments).

## First run (local stub)

Confirm the `402 → pay → 200` wiring locally before touching funded settlement. **Stub mode needs no gateway, facilitator, funds, or keys** — the payer signs offline, so when `PRIVATE_KEY` is unset it generates a throwaway key for the run and prints the address.

The apps install `@atumlabs/x402-atum-escrow`, `@atumlabs/mppx-atum-escrow`, and `@atumlabs/payment-gateway-client` from public npm — no org invite.

### Host defaults

Do not hardcode a gateway or facilitator URL in example source. The PGC apps use the published client's `defaultGateway` (`GATEWAY_URL` still overrides it for a local run). The hosts table in the root README is a snapshot of today's testnet hosts for humans; if it disagrees with the published client, follow the client.

CI runs `scripts/check-host-literals.sh` and fails if a reachable `atum.network` or `atumlabs.xyz` URL is checked in. After you change a host in the published client, bump the `@atumlabs/payment-gateway-client` version here — this repo does not read protocol's `hosts.yaml`.

### Node.js

**Node.js 22+** is the floor; CI covers 22 and 24. Use a release with the Brotli fix for CVE-2026-111497: 22.23.4 or later on 22, 24.22.1 or later on 24.

### Run it

From the repo root:

1. Install every app:

```bash
npm run install:all
```

2. **Terminal 1** — x402 merchant (port 4020):

```bash
cd jobs/x402-accept-payments
cp .env.example .env
npm run dev
```

3. **Terminal 2** — x402 payer. No `.env` needed for a stub run; `GATEWAY_URL` points the payer's trust check at the stub merchant, which stands in for Atum's gateway:

```bash
cd jobs/x402-make-payments
GATEWAY_URL=http://localhost:4020 npm run pay
```

You should see a generated payer address, then `Status: 200` and `Report delivered`. MPP is the same pair on port **4030**: `mpp-accept-payments` + `mpp-make-payments`, with `GATEWAY_URL=http://localhost:4030` on the payer. PGC has no merchant — `cd jobs/pgc-make-payments && npm run pay` runs prepare → sign → submit against an in-process stub, and `cd jobs/pgc-make-payments-with-quote && npm run quote` asks for quotes and awards the cheapest.

The identity apps both show the Known to Atum credential: `cd jobs/identity/show-for-session && npm run token` shows it once for a session token and sends the token on gateway calls, and `cd jobs/identity/show-for-each-payment && npm run pay` shows it on a payment. Each prints what Atum checked, and `TAMPER` breaks one rule at a time.

Set `PRIVATE_KEY` in `.env` (copied from `.env.example`) when you move to real settlement — see [Environments](../README.md#environments).

## Running the tests

Each app is a standalone project with its own tests, but the repo root has a thin orchestration `package.json` (scripts only, no dependencies) that runs them all together. Everything below runs from the repo root; the commands at a glance:

| Command | What it runs | Funds |
| --- | --- | --- |
| `npm run install:all` | `npm install` in every app and demo | — |
| `npm test` | `test:smoke` (every job), then `test:demos` (the typecheck and offline tests of each demo that opts in) | None |
| `npm run test:smoke:pending` | The same suites, with the stubs reporting settlement as still in flight — exercises the payer's re-attempt / wait path | None |
| `npm run test:e2e` | Real, funded settlement for x402, MPP, and PGC against production-testnet | Real testnet funds (both chains) |
| `npm run test:e2e:pgc-quote` | One real payment through a quote with `pgc-make-payments-with-quote`: request quotes, award the cheapest, collect | Real testnet funds (Base Sepolia) |
| `npm run test:all` | Smoke, then the funded e2e | Real testnet funds |
| `npm run typecheck` | `tsc --noEmit` across every app | — |

### Step 1 - Install

```bash
npm run install:all
```

### Step 2 - Smoke test — no funds (start here)

```bash
npm test
```

Hermetic: x402/MPP run the full `402 → pay → 200` flow in-process against a stub; the PGC apps run prepare → sign → submit → collect, and quote request → award → collect, against their own stub; the identity apps run against stub authorization and gateway services — no gateway, no facilitator, no funds, no key required. It's the fast "is the wiring intact?" check; the funded e2e tests auto-skip.

### Step 3 - Funded settlement — real testnet funds

Settles real payments over the hosted testnet, for both protocols and in **both directions** of the corridor, so one run proves it settles either way.

**1. Bring your own testnet wallet.** The examples never ship or fund a key — you supply one you control. A single EOA is enough: it has the same address on every EVM chain, so one key pays on both sides of the corridor. Fund it on each chain it spends from. For the shipped **Base Sepolia ↔ Tempo** corridor:

- **Base Sepolia** — testnet USDC from [Circle's faucet](https://faucet.circle.com) to spend, plus a little ETH for gas from any Base Sepolia faucet.
- **Tempo (Moderato)** — pathUSD, which also covers gas (Tempo has no native gas token). Fund it from the faucet:

```bash
cast rpc tempo_fundAddress 0xYourWallet --rpc-url https://rpc.moderato.tempo.xyz   # mints 1M pathUSD
```

**2. Approve Permit2 — handled for you.** Real settlement pulls your funds through Permit2, so each source token needs an `approve(Permit2)` per chain. Both payers do this themselves via `ensureSourceApproval` when `RPC_URL` is set: they read the current allowance and send an approval only if it falls short, so it happens once and is a no-op thereafter. The wallet just needs gas on the source chain.

**3. Export your key and receiving address.**

```bash
export PRIVATE_KEY=0xYourOwnTestnetKey  # the wallet you funded above
export DEST_ADDRESS=0xYourReceivingEOA  # your receiving address; used on whichever chain is the destination
```

**4. Run it.**

```bash
npm run test:e2e
```

Each `accept` app spawns the **real** `make` client against the hosted facilitator/gateway, so this exercises both sides (payer *and* merchant) of each protocol, each direction — four real settlements. Each prints a heartbeat (`⏳ … still settling — Ns elapsed`) while it settles (typically 25–40s per leg) and, on success, a direction-tagged summary with the corridor, amount, and on-chain transaction links. See the [settlement proof](../docs/settlement-proof.md) to verify the result on-chain.

PGC runs alongside them as a fifth real settlement (`npm run pay` against `USE_STUB_GATEWAY=false`). It has no merchant pair — see [`pgc-make-payments`](pgc-make-payments). Unlike the x402/MPP suites, PGC's real run is not wrapped in a test that skips quietly when `PRIVATE_KEY` is unset — it exits non-zero. `npm run test:e2e:pgc-quote` settles one more PGC payment through a quote, with [`pgc-make-payments-with-quote`](pgc-make-payments-with-quote), on its own: `test:e2e` does not run it.

**Options.** Set `SKIP_REVERSE=1` to run the forward leg only (a quick check, or a wallet funded on just one chain). A slow corridor needs no special handling — the payer re-attempts the purchase until it settles. To run one app alone, `cd` into it and `npm test` (add `RUN_REAL_E2E=1` for the funded legs).

`.env` configures the apps you start **by hand** (`npm run dev`, `npm run pay`). The test suites deliberately do not read it, so a `.env` left over from local work cannot change what a funded run settles — set these in your **shell** instead: `FACILITATOR_URL`, `GATEWAY_URL`, the corridor (`SOURCE_NETWORK`, `SOURCE_ASSET`, `DEST_NETWORK`, `DEST_ASSET`), and each leg's source-chain RPC (`RPC_URL` forward, `REVERSE_RPC_URL` reverse). All default to the shipped corridor, and each leg prints the corridor it is about to settle before any funds move.

> **Other corridors:** Base ↔ Tempo is what these examples are hardened against and wired to out of the box. Atum supports [other corridors](https://docs.atum.xyz/get-started/reference/supported-assets) — export the variables above to exercise one (`.env` is for the by-hand `npm run dev`); see [`settlement-proof.md`](../docs/settlement-proof.md). Two values don't follow the corridor: each leg's RPC must point at that leg's own **source** chain, and `FULFILLMENT_AMOUNT` is atomic units for a **6-decimal** token. PGC (`pgc-make-payments`, `pgc-make-payments-with-quote`) also needs `MAX_SOURCE_AMOUNT` whenever `FULFILLMENT_AMOUNT` is exported: the most the payer authorizes from the source, in atomic units of the **source** token. The client never derives it, because that needs both tokens' decimals and a price.

## Evaluating settlement

Taking an integration toward production and want to confirm that settlement over these protocols is real and independently verifiable? See **[Settlement proof: verifying real settlement over x402 and MPP](../docs/settlement-proof.md)**. It walks through a self-serve, on-chain-verifiable real settlement for both protocols, the reliability differences between them, and what the examples deliberately leave to the layer above.
