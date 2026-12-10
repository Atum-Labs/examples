# show-for-session

The job: show your credential once, and be recognized on every gateway call for a while.

An example client that requests an Atum **session token** with its **Known to Atum** credential and sends it on Payment Gateway calls, using [`@atumlabs/payment-gateway-client`](https://www.npmjs.com/package/@atumlabs/payment-gateway-client).

A session token tells the Payment Gateway which wallet is calling. It is not permission to move money: every payment still carries its own signature. See [Show ID for a session](https://docs.atum.xyz/get-started/identity/session-tokens) for what a session changes.

This app shows the session on its own. To see it on every call of a real payment, run [`pgc-make-payments`](../../pgc-make-payments#session-token-optional) with `USE_SESSION_TOKEN=true`.

> Licensed under MIT — see the [root LICENSE](../../../LICENSE). The packages, hosts and values shown here are testnet defaults. Atum makes no promise of support, maintenance, compatibility, or production availability.

## Once per session, or on each payment

Both identity examples show the same credential. They differ in when you show it:

| | [`show-for-session`](../show-for-session) | [`show-for-each-payment`](../show-for-each-payment) |
| --- | --- | --- |
| The credential | Known to Atum | Known to Atum |
| Shown | Once, in exchange for a token | With every payment |
| The presentation names | A single-use nonce from the authorization service | One payment, by its hash |
| A failed check | Always refused, with a code naming the rule | Depends on the environment's enforcement stage. The hosted testnet and mainnet run audit: the payment goes ahead, and the response looks the same |
| A real run | Testnet and mainnet | Testnet and mainnet |

A session accepts only Known to Atum, and only from Atum. A credential from another issuer cannot open one.

## How it works

1. **Nonce.** The client asks the authorization service for a single-use nonce (`POST /v1/auth/nonce`). The answer also names the environment the presentation must be bound to.
2. **Presentation.** It signs a presentation of your Known to Atum credential that answers that nonce, with the key of the wallet the credential is issued to. The key signs locally and never leaves the process.
3. **Token.** It exchanges the presentation for a token (`POST /v1/auth/token`). The token is bound to a key the client holds (DPoP, RFC 9449), so a copy of the token is no use without that key.
4. **Use.** It passes the session to the Payment Gateway client, which sends `Authorization: DPoP <token>` and a fresh proof for that call's method and URL on every call.

All four are `createSessionTokenSource` from `@atumlabs/payment-gateway-client/signing`:

```ts
const session = createSessionTokenSource({ authUrl, credentials, signer: signerFromEthersWallet(wallet) });
const client = new PaymentGatewayClient({ BASE: gatewayUrl, session });
```

## What the authorization service checks

| Check | What it stops | Refused with |
| --- | --- | --- |
| It answers a nonce this service issued, unused | Replaying a presentation from an earlier session | `401 CHALLENGE_REPLAYED`, or `CHALLENGE_EXPIRED` |
| It names this environment | Reusing a testnet presentation on mainnet, or the reverse | `401 INVALID_PRESENTATION` |
| It was signed to log in | A presentation signed for some other purpose | `401 INVALID_PRESENTATION` |
| It carries a Known to Atum credential | A presentation with no credential Atum issued | `403 CREDENTIAL_MISSING` |
| Known to Atum comes from Atum | A Known to Atum credential from any other issuer | `403 CREDENTIAL_UNTRUSTED` |
| Known to Atum is about the holder | Presenting a credential issued to a different wallet | `403 CREDENTIAL_MISSING` |
| Known to Atum has not expired | A stale credential | `403 CREDENTIAL_MISSING` |

The last four are the same checks [`show-for-each-payment`](../show-for-each-payment) runs, from the same [`src/checks.ts`](src/checks.ts). The stub does not verify the presentation's own signature, or the issuer's signature on Known to Atum, because the published client exposes no verifier for them. The real service verifies both.

## What a failed check does

A session is always enforced. Any failed check means no token, and the refusal's code says which rule was broken. There is no audit stage, unlike a payment.

A refused session is not a failed payment. Gateway calls go without a token, as an anonymous caller, and the gateway serves them.

## Renewal, not refresh

A session token has no refresh. Before it expires, the source starts a **new session** in the background: a fresh nonce, a new presentation, a new token. It keeps sending the token it holds until the new one arrives.

A token lasts until the earliest of the service's token lifetime, 24 hours, and your credential's expiry. A renewal fails once the credential has expired.

A failed renewal never fails a call. Once no valid token is left, calls go without one. Never resend a presentation: a nonce is single use, and a refused exchange spends it.

## Prerequisites

- Node.js 22+
- For a real session (not the stub):
  - the **Known to Atum** credential Atum issued to your wallet during onboarding, saved as JSON;
  - that wallet's private key.

A testnet credential is valid only on testnet, and a mainnet credential only on mainnet.

## Quickstart

```bash
npm install
npm run token
```

No `.env` is needed. The client starts an in-process authorization service and gateway, signs with a throwaway wallet, and prints what the service checked and the headers each gateway call carried:

```
⚡  ATUM · Show your credential for a session · stub
👛  Holder   0xE67c…
🔍  What the authorization service checked
    ✓ It answers a nonce this service issued, unused
    ✓ It names this environment
    ...
⚖️  Every check passed, so the service issues a token.
🔑  Session token, valid for 60 minutes (until 2026-11-28T00:05:05.184Z)
    bound to a key this process holds: a copy of the token is no use without it
📡  Two gateway calls, each carrying the session
    GET /v1/defaults  Authorization: DPoP, proof dkG7W0xg
    GET /v1/defaults  Authorization: DPoP, proof kisi4MCg
    a new proof on every call, so a captured one cannot be replayed
```

### Break it on purpose

`TAMPER` breaks one rule, and the run shows what catches it. The names are the same in both identity examples; `wrong-purpose` is a session's own:

| `TAMPER=` | What it breaks | Caught by |
| --- | --- | --- |
| `env` | The presentation names a different environment | The service: `401 INVALID_PRESENTATION` |
| `replay` | The presentation was made for an earlier session | The service: `401 CHALLENGE_REPLAYED` |
| `wrong-purpose` | The presentation was signed for something other than logging in | The service: `401 INVALID_PRESENTATION` |
| `untrusted-issuer` | The Known to Atum credential comes from an issuer other than Atum | The service: `403 CREDENTIAL_UNTRUSTED` |
| `expired` | The credential has expired | The service: `403 CREDENTIAL_MISSING` |
| `wrong-type` | The credential is not a Known to Atum credential | The service: `403 CREDENTIAL_MISSING` |
| `wrong-wallet` | The credential is about a different wallet | The client, before anything is sent |
| `missing` | No credential is presented | The client, before anything is sent |

```bash
TAMPER=replay npm run token
```

`STUB_AUTH_REFUSE=true` makes the stub refuse every session as unavailable (`503`), to see a payment go ahead without one.

### A real session

```bash
cp .env.example .env
```

Set in `.env`:

```bash
USE_STUB_AUTH=false
PRIVATE_KEY=0x...                  # the wallet your credential is issued to
CREDENTIAL_FILE=./credential.json  # your Known to Atum credential (gitignored)
```

`AUTH_URL` defaults to production-testnet, and the gateway to the published client's default. Then `npm run token`.

The client first checks your credential locally, as above, and sends nothing if it fails. The real service names only a refusal code, not the check that failed, so this is the place to catch it. The local check does not cover the issuer: the service checks that Atum issued the credential. `TAMPER` is refused in a real run.

## Errors

A refusal from the authorization service is a `SessionTokenError`, carrying the HTTP `status`, the error `code` and, when the service sent one, `retryAfterSeconds`. The client prints all three. Each code is described in [Errors](https://docs.atum.xyz/errors).

## Testing

```bash
npm test
```

Runs the client once per `TAMPER` value and checks that only the expected check fails, with the service's code. Also checks that a real run sends nothing when the credential fails locally, and that every gateway call carries the token with its own proof. No credential, network or key is needed.

## Project structure

```
src/
├── client.ts        # a session, then gateway calls that carry it, with TAMPER
├── checks.ts        # the credential checks, shared with show-for-each-payment
├── stub-auth.ts     # in-process authorization service that runs those checks
├── stub-gateway.ts  # in-process gateway that records the headers each call carried
├── stub-issuer.ts   # stand-in for the Known to Atum credential Atum issues
└── display.ts       # terminal output shared by every example
```

`checks.ts` and `stub-issuer.ts` are identical in both identity examples, and a test keeps them so.

## Further reading

- [Show ID for a session](https://docs.atum.xyz/get-started/identity/session-tokens)
- [Known to Atum](https://docs.atum.xyz/get-started/identity/known-to-atum): the credential, and how Atum issues it
- [`show-for-each-payment`](../show-for-each-payment): the same credential, shown on each payment
