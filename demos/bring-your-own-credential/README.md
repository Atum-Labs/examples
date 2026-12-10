# Bring your own credential

**Bring your own credential**: an agent pays with a credential it already holds from a third party, and the merchant trusts that credential without any prior relationship with the agent.

**Atum makes this work over [x402](https://x402.org).** Atum's `atum-escrow` scheme gives every payment a place for the agent's credentials: they ride inside the signed payment, bound to it, so the merchant receives and checks them together with the payment, **before any money moves**. Atum then settles the payment across chains, from the chain the agent pays on to the chain the merchant is paid on.

In this demo an agent buys a dataset. A third-party issuer has vouched for the agent's wallet; the merchant checks that credential, Atum settles the payment cross-chain (by default Tempo (Moderato) pathUSD → Base Sepolia USDC), and the merchant delivers. The agent's key then changes: the new key, under the same agent ID, still passes, and a revoked key is refused.

By default the demo runs a **stub**: everything runs locally with a throwaway wallet and no funds. Set one variable to settle for real on Atum's hosted testnet.

> Licensed under MIT — see the [root LICENSE](../../LICENSE). The issuer, its credential and the agent directory are stand-ins written for this demo; they model the roles, not any real system. The packages, facilitator, gateway, chains, assets and corridor shown here are the hosted testnet defaults. Atum makes no promise of support, maintenance, compatibility, or production availability.

## Why bring your own credential

A wallet address says nothing about who stands behind it. A merchant that sells to agents often needs to know more before it takes a payment: that an accountable party has verified the agent's owner, or that the agent may buy this kind of thing.

A **verifiable credential** ([W3C](https://www.w3.org/TR/vc-data-model/)) carries that knowledge. It is a statement signed by an **issuer** about a **subject**: here, "this wallet's owner is verified, and this wallet runs agent `agent_7f3c`". Anyone with the issuer's public key can check it offline: no call to the issuer, no shared database.

The issuer is a third party, not Atum and not the merchant: any organisation that already verifies people or businesses and that merchants already trust. The agent brings its own credential from that issuer, so it is not onboarded again by every merchant it buys from, and a merchant can accept an agent it has never seen.

Where this helps:

- Sell only to agents whose owner a trusted party has verified.
- Gate restricted goods or data on a claim the issuer vouches for (verified business, licensed buyer, age, region).
- Recognise the same agent across key changes, for allowlists, account history or rate limits.
- Cut off a compromised agent key at once, while the agent keeps its identity and its credential.

## What Atum's x402 adds

- **A place for credentials in the payment.** An `atum-escrow` payment carries a `presentation`: a W3C Verifiable Presentation that the paying wallet signs, with the payment's request hash as its challenge. The credential arrives with the payment it vouches for, needs no side channel, and cannot be lifted onto another payment.
- **The merchant decides first.** In x402 the merchant holds the payment before it calls the facilitator, so it can check the credential and refuse; a refused payment never reaches Atum and moves no funds.
- **Checkers in the SDK.** `@atumlabs/payment-gateway-client/signing` publishes `verifyVCProof` and `verifyEnvelope`, so a merchant verifies the issuer's signature and the binding to the payment without a credential library of its own.
- **Cross-chain settlement.** The agent pays from one chain and the merchant is paid on another; Atum settles between them. This demo defaults to Tempo (Moderato) → Base Sepolia, and any [supported corridor](https://docs.atum.xyz/get-started/reference/supported-assets) is a few variables away (see [Changing the corridor](#changing-the-corridor)).
- **Plain x402 on both sides.** The agent is a stock `@x402/fetch` client with Atum's scheme registered; the merchant is an ordinary x402 server. Re-attempting a slow payment resolves onto the same payment, so it cannot charge twice.

## How it works

The demo's roles:

- **Issuer** ([`src/issuer.ts`](src/issuer.ts)): signs the credential, with a key generated per run. Its vocabulary is [`context.jsonld`](context.jsonld).
- **Agent directory** ([`src/directory.ts`](src/directory.ts)): in memory. Maps an agent ID to the wallet that claimed it and to the agent's keys, each `current` or `revoked`.
- **Agent** ([`src/agent.ts`](src/agent.ts)): an x402 payer, as in [`x402-make-payments`](../../jobs/x402-make-payments).
- **Merchant** ([`src/merchant.ts`](src/merchant.ts), [`src/checks.ts`](src/checks.ts)): gates `GET /dataset` behind payment, as in [`x402-accept-payments`](../../jobs/x402-accept-payments), and runs [five checks](#the-merchants-checks) before it calls Atum.

A payment, step by step (these are the steps `npm start` prints):

1. **The issuer signs a credential.** Its subject is the agent's wallet (a `did:pkh` on the source chain); its claims are `cardholderVerified: true` and the agent ID, with an expiry 90 days out. It is a standard W3C credential with an Ed25519Signature2020 proof.
2. **The wallet claims the agent ID.** It signs `agent_7f3c is controlled by 0x…` (EIP-191) once. The directory stores that signature and the agent's first key, `K1`.
3. **The agent asks for the dataset.** The merchant answers `402 Payment Required` with its price and corridor.
4. **The agent pays.** The wallet signs the payment request, and the agent wraps the credential in a presentation bound to that request's hash. An `Agent-Signature` header carries the agent key's signature over the same hash.
5. **The merchant checks** the payment, in order, stopping at the first failure. A failure answers `403` with `{check, reason}`, and nothing is sent to Atum.
6. **Atum settles.** Only a payment that passed every check reaches the facilitator's `/verify` and `/settle`.
7. **The merchant delivers the dataset.**
8. **The agent's key changes.** The directory makes `K2` current and revokes `K1`. A payment signed with `K2` passes every check and settles; the credential is unchanged. Then `K2` is revoked, and the next payment is refused at `agent-key-current`.

### The merchant's checks

| # | Check | Passes when | Tamper mode that fails here |
| --- | --- | --- | --- |
| 1 | `issuer-signature` | The payment carries one credential from the issuer, and its proof verifies against the issuer's key | `changed-claim`, `wrong-issuer-key` |
| 2 | `not-expired` | The credential was issued in the past and has not expired | `expired` |
| 3 | `about-payer` | The credential's subject is the paying wallet | `other-subject` |
| 4 | `bound-to-payment` | The paying wallet signed the presentation, for this payment's request hash | `other-payment` |
| 5 | `agent-key-current` | The `Agent-Signature` names the credential's agent ID; the directory links that ID to the paying wallet by the wallet's own signature; the signature covers this payment and its key is current | `revoked-key` |

The issuer's key and every JSON-LD context are local, so no check fetches anything.

After the checks, the merchant serves each payment request once. It remembers the request hash of every payment it sends to Atum, and answers a copy of one with `409`, without calling Atum. Atum would not charge a copy twice, but without this the merchant would deliver twice. An honest re-attempt is a new payment request with a new hash (see [Settlement outcomes](#settlement-outcomes)), so it is not affected. The merchant forgets a hash after five minutes, because by then a copy fails `bound-to-payment`.

## Prerequisites

- Node.js 22+
- npm

## Quickstart (stub, no funds)

### 1. Install dependencies

```bash
npm install
```

### 2. Configure environment

```bash
cp .env.example .env
```

The defaults run the stub — no changes needed to try the flow locally.

### 3. Run the demo: `npm start`

```bash
npm start
```

`npm start` runs the whole story in one process. It starts the merchant on a free local port, creates the issuer, the directory and the agent, and has the agent pay the merchant over HTTP: the eight steps above, with two payments and one refusal. It exits `0` only if both payments settle and the revoked key is refused before anything reaches Atum.

In a stub run the wallet is a throwaway one and the merchant settles in-process with a canned success: no gateway, no chain, no funds. You should see:

```
⚡  ATUM · bring your own credential · stub  ·  no funds
Stub run: a throwaway wallet, and a merchant that settles in-process. Set PRIVATE_KEY for a real run.

  1. Issuer signed a credential for 0x7699824BE3eFd6d81c098268858f1b203B89418B: cardholderVerified · agent_7f3c · expires 2027-03-07
  2. Wallet signed "agent_7f3c is controlled by 0x7699824BE3eFd6d81c098268858f1b203B89418B"; agent key K1 is agent_7f3c's current key
  3. Agent → merchant: GET /dataset → 402: pay 0.05 USDC, Tempo (Moderato) pathUSD → Base Sepolia USDC
  4. Agent paid: payment signed, credential attached and bound to it, signed with K1
  5. Merchant checked, before any money moved:
     ✔ signed by the issuer  ✔ not expired  ✔ about 0x7699824BE3eFd6d81c098268858f1b203B89418B  ✔ for this payment  ✔ K1 current for agent_7f3c
  6. Settled in-process (stub, no funds moved): payment pay_stub_2b489d55b04ca9539db11de5b0fda6f9
  7. Dataset delivered: Stablecoin FX rates, Q4 2026 (92,160 rows)
  8. Key change: K2 is now agent_7f3c's current key, K1 is revoked
     ✔ paid with K2, every check passed · payment pay_stub_1c896798b31855671a18ee65cef574f7
     K2 revoked → ✘ merchant refused at agent-key-current (K2 is revoked for agent_7f3c), nothing paid
```

### 4. Try to cheat: `npm run tamper`

```bash
npm run tamper               # every mode
npm run tamper -- expired    # one mode
```

`npm run tamper` shows that a bad credential never gets paid. For each mode it builds a payment that is valid except for one thing, pays the merchant once, and expects a `403` at exactly the check that covers that thing, before the merchant calls Atum's `/verify` or `/settle`. It exits non-zero if any mode is refused elsewhere, or not at all.

| Mode | What is wrong | Refused at |
| --- | --- | --- |
| `changed-claim` | The agent ID in the signed credential is changed | `issuer-signature` |
| `wrong-issuer-key` | The credential is signed with a key the issuer does not publish | `issuer-signature` |
| `expired` | The credential expired yesterday | `not-expired` |
| `other-subject` | The credential is about another wallet | `about-payer` |
| `other-payment` | The presentation is bound to another payment | `bound-to-payment` |
| `revoked-key` | The agent signs with a key its directory lists as revoked | `agent-key-current` |

```
⚡  ATUM · bring your own credential · tamper · stub  ·  no funds

  changed-claim: the agent ID in the signed credential is changed
     ✘ refused at issuer-signature (the issuer's signature does not verify (signatureInvalid)), nothing sent to Atum ✔
  …
  revoked-key: the agent signs with a key its directory lists as revoked
     ✘ refused at agent-key-current (K0 is revoked for agent_7f3c), nothing sent to Atum ✔

Every tampered payment was refused at its check.
```

## Going to testnet / mainnet

The demo ships pointed at Atum's hosted testnet (`production-testnet`). To settle for real, set two values in `.env` (or in your shell):

1. `PRIVATE_KEY=` — the agent's wallet. Setting it makes the run real.
2. `DEST_ADDRESS=` — the merchant's receiving address on the destination chain (Base Sepolia by default).

On the default corridor the agent pays from **Tempo (Moderato)** in pathUSD, which also covers gas (Tempo has no native gas token). Fund the wallet from the faucet:

```bash
cast rpc tempo_fundAddress 0xYourWallet --rpc-url https://rpc.moderato.tempo.xyz
```

The agent approves Permit2 for pathUSD itself before it pays, so there is no manual step. The escrow and role addresses come from the gateway's `/v1/defaults`.

**`npm start`** then runs the same eight steps, with a real merchant that settles through Atum's x402 facilitator: two real payments, each 0.05 USDC to `DEST_ADDRESS` for up to 0.0515 pathUSD. Step 6 names the payment and links both legs:

```
⚡  ATUM · bring your own credential · real settlement
Settling through https://payment-gw.production-testnet.atum.xyz · presentation domain did:web:testnet.atum.network
  …
  6. Atum settled: payment 0x…
     status:  https://payment-gw.production-testnet.atum.xyz/v1/payments/0x…/status
     Tempo (Moderato) deposit:  https://explore.testnet.tempo.xyz/tx/0x…
     Base Sepolia payout:  https://sepolia.basescan.org/tx/0x…
```

It exits non-zero unless Atum names the payment and both of its transactions: the payout from the settlement, the deposit from the payment's status. To verify them on-chain, see [Settlement proof](../../docs/settlement-proof.md#independent-verification).

**`npm run tamper`** runs every mode against the same real merchant. Nothing is paid: the merchant refuses before it calls Atum, and the agent skips the token approval.

| Variable | Default | What it is |
| --- | --- | --- |
| `PRIVATE_KEY` | unset (stub) | The agent's wallet |
| `DEST_ADDRESS` | — (required in a real run) | The merchant's receiving address on the destination chain |
| `GATEWAY_URL` | `https://payment-gw.production-testnet.atum.xyz` | The Atum gateway the agent trusts and the merchant settles through; its facilitator is under `/x402/v1` |
| `PRESENTATION_DOMAIN` | `did:web:testnet.atum.network` | The domain the presentation is bound to: the DID of the Atum environment that settles. Change it together with `GATEWAY_URL` |
| `RPC_URL` | `https://rpc.moderato.tempo.xyz` | The **source** chain's RPC, for the Permit2 approval |
| `SOURCE_NETWORK`, `SOURCE_ASSET` | `eip155:42431`, Tempo pathUSD | The chain and token the agent pays from |
| `DEST_NETWORK`, `DEST_ASSET` | `eip155:84532`, Base Sepolia USDC | The chain and token the merchant is paid in |
| `FULFILLMENT_AMOUNT` | `50000` | What the merchant receives, in atomic units of `DEST_ASSET` (0.05 of a 6-decimal token) |
| `MARKUP_BPS` | `300` | Added on top of `FULFILLMENT_AMOUNT` for the agent's spend cap on the source chain (100 bps = 1%) |
| `STUB_PENDING_ATTEMPTS` | `0` | Stub only: how many attempts at each purchase report it as still settling |

### Changing the corridor

The corridor is the merchant's business config: set `SOURCE_NETWORK` / `SOURCE_ASSET` / `DEST_NETWORK` / `DEST_ASSET` to any [supported corridor](https://docs.atum.xyz/get-started/reference/supported-assets) between EVM chains (the agent signs with ethers + Permit2). For example, the reverse of the default:

```bash
SOURCE_NETWORK=eip155:84532 SOURCE_ASSET=0x036CbD53842c5426634e7929541eC2318f3dCF7e \
DEST_NETWORK=eip155:42431 DEST_ASSET=0x20c0000000000000000000000000000000000000 \
RPC_URL=https://sepolia.base.org \
  npm start
```

The escrow and role addresses for any corridor come from the gateway's `/v1/defaults`. Three values do not follow the corridor on their own:

- `RPC_URL` must point at the new **source** chain; the agent checks this and refuses to approve on another chain.
- `FULFILLMENT_AMOUNT` is atomic units for a **6-decimal** token and does not rescale itself.
- The agent refuses a spend cap more than 500 bps above `FULFILLMENT_AMOUNT`, so keep `MARKUP_BPS` at or below 500.

The wallet then needs the source token and gas on the new source chain (for Base Sepolia: USDC from [Circle's faucet](https://faucet.circle.com) and a little ETH).

### Mainnet

For **mainnet** (where authorized by Atum), point `GATEWAY_URL` and `PRESENTATION_DOMAIN` at the production values Atum provides. Taking the pattern to production also replaces the stand-ins:

- **The issuer publishes its key.** The merchant resolves the issuer's DID to its current key from a source it trusts, instead of a key generated per run.
- **The directory is a service** the merchant trusts to answer which keys are current for an agent ID. The merchant still verifies the wallet link itself, as [`src/checks.ts`](src/checks.ts) does.
- **Every check stays ahead of `/verify` and `/settle`,** so a refused payment never reaches Atum.
- **The served request hashes and the purchases at Atum live in a store** every merchant instance shares, so a copy sent to another instance or after a restart is still refused, and a re-attempt there still collects its purchase. The demo keeps both in memory.
- **The paid route stays rate-limited.** Every paid request runs signature checks; the demo allows 60 requests a minute per client address. Behind a load balancer or proxy, set Express's [`trust proxy`](https://expressjs.com/en/guide/behind-proxies.html) to match it, or every agent shares the proxy's address and one limit.

## Testing

```bash
npm run typecheck
npm test
```

`npm test` is offline. It pins the issuer's signature against the SDK's checker, runs the checks against a valid payment and each tamper mode, drives the agent against the merchant (including re-attempts while a payment settles), and runs `npm start` and `npm run tamper` in stub mode.

From the repo root, `npm run test:demos` runs the same, and `npm run test:e2e:demos` runs `npm start` and `npm run tamper` for real (export `PRIVATE_KEY` and `DEST_ADDRESS` first; it moves real testnet funds).

## Settlement outcomes

Settlement behaves as in [`x402-accept-payments`](../../jobs/x402-accept-payments/README.md#settlement-outcomes): when it outruns the gateway's synchronous window (~30s), the merchant answers that the payment is still settling, and the agent re-attempts the same purchase until it has an outcome. Each attempt is fresh: the agent signs a new presentation bound to it, and the attempt resolves onto the original payment.

The merchant runs all five checks before a purchase first reaches Atum. A re-attempt of a purchase Atum has already taken (the same wallet, purchase identifier and `request_id`) is checked only for `bound-to-payment`, because it was paid for when every check passed: the wallet's fresh signature over the new attempt is what ties it to that purchase, so neither the credential nor the agent key is checked again. The merchant remembers such a purchase for 10 minutes from Atum's first answer; a re-attempt after that is checked in full. So if the agent's key is revoked while its payment settles, that purchase is still delivered, and the next purchase with the key is refused. If the merchant answers a re-attempt without a settlement report (for example `429` from the rate limit), the agent keeps re-attempting, and names the payment if it gives up.

To watch it locally with no funds:

```bash
STUB_PENDING_ATTEMPTS=2 npm start
```

```
  5. Merchant checked, before any money moved:
     ✔ signed by the issuer  ✔ not expired  ✔ about 0x17F7…  ✔ for this payment  ✔ K1 current for agent_7f3c
     ⏳  still settling (payment pay_stub_b252730a5053fc08cad0db6a5af5d212), re-attempting in 5s
     ⏳  still settling (payment pay_stub_b252730a5053fc08cad0db6a5af5d212), re-attempting in 5s
  6. Settled in-process (stub, no funds moved): payment pay_stub_b252730a5053fc08cad0db6a5af5d212
```

## Project structure

```
context.jsonld          # The credential's vocabulary
contexts/               # The W3C credential and Ed25519Signature2020 contexts, so nothing is fetched
src/
├── main.ts             # npm start: the eight steps
├── tamper.ts           # npm run tamper: each tamper mode once
├── tampers.ts          # The tamper modes, and the check each must fail
├── issuer.ts           # The issuer: signs the credential, resolves its own key
├── directory.ts        # The agent directory: agent ID → wallet link and keys
├── agent.ts            # The agent: an x402 payer that attaches the credential and signs with its agent key
├── agent-signature.ts  # The Agent-Signature header
├── merchant.ts         # The merchant: 402, checks, then the facilitator (stub or real)
├── checks.ts           # The five checks
├── purchase.ts         # Re-attempts a purchase while it settles
├── setup.ts            # Settings from the environment, shared by main and tamper
├── display.ts          # Shared terminal chrome (banner, corridor, amount)
└── *.test.ts           # Tests
```

## Further reading

- [`x402-accept-payments`](../../jobs/x402-accept-payments) and [`x402-make-payments`](../../jobs/x402-make-payments) — the x402 merchant and payer, without credentials
- [Settlement proof](../../docs/settlement-proof.md) — verify a real settlement on-chain
- [W3C Verifiable Credentials Data Model](https://www.w3.org/TR/vc-data-model/)
- [x402 Facilitator API reference](https://docs.atum.xyz/api-reference/x402/introduction)
- [Atum documentation](https://docs.atum.xyz)
