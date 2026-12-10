# show-for-each-payment

The job: show your credential on a single payment, so the gateway knows which wallet is paying.

An example payer that presents its **Known to Atum** credential on a payment, using [`@atumlabs/payment-gateway-client`](https://www.npmjs.com/package/@atumlabs/payment-gateway-client).

The payment is the same one [`pgc-make-payments`](../../pgc-make-payments) makes. What this example adds is the **presentation**: the payer's credential, wrapped and signed by the payer for this payment and this environment, sent with the payment. The gateway checks it and decides what to do with the result.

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

## Three signatures, one payment

A payment can carry three signatures. All three come from the payer's wallet, and only one of them says who the payer is:

| Signature | Made by | What it does |
| --- | --- | --- |
| `sender_auth` | `signPaymentRequest` | Lets the escrow take the funds |
| `proof` | `signDeclaration` | Attests the payment document |
| `presentation` | `buildEnvelope` | Carries credentials about the account that signed the payment |

Without a presentation, the payment is still valid. It just comes from an account the gateway knows nothing about.

## How it works

1. **Prepare and authorize** the payment, exactly as `pgc-make-payments` does.
2. **Load the credential.** Atum issues Known to Atum to your wallet during onboarding. Here a stub issuer stands in. The credential's subject is the wallet itself, so the address is the lasting part and the credential is a signed fact about it.
3. **Present it.** [`src/presentation.ts`](src/presentation.ts) signs the payment document, computes the payment's hash, and wraps the credential in a presentation that names that hash and the environment. This is the part to copy.
4. **Submit.** The presentation rides on the same `POST /v1/payments` as the payment.
5. **The gateway checks it.** [`src/verify.ts`](src/verify.ts) runs the checks the gateway runs, and the stub prints each one.

```ts
const document = await signDeclaration(request, signer, { chainId: 84532 });
const challenge = await computeRequestHash(document);
const presentation = await buildEnvelopeForAccount("eip155:84532", wallet.address.toLowerCase(), {
  holderVCs: [knownToAtumCredential],
  signer,
  challenge, // this payment
  domain,    // this environment
});
await client.payments.submitPayment({ requestBody: { ...document, presentation } });
```

## What the gateway checks

| Check | What it stops |
| --- | --- |
| A presentation travels with the payment | A payment from an account the gateway knows nothing about |
| The payment document is signed | A document whose signature was made for something else |
| The presentation's holder is the account that signed the payment | Attaching someone else's identity to your payment |
| It names this payment | Lifting a presentation off one payment and reusing it on another |
| It names this environment | Reusing a testnet presentation on mainnet, or the reverse |
| It carries a Known to Atum credential | A presentation with no credential Atum issued |
| Known to Atum comes from Atum | A Known to Atum credential from any other issuer |
| Known to Atum is about the holder | Presenting a credential issued to a different wallet |
| Known to Atum has not expired | A stale credential |

The last four are the same checks [`show-for-session`](../show-for-session) runs, from the same [`src/checks.ts`](src/checks.ts). They judge Known to Atum only. Any other credential in the presentation, such as a partner credential, is passed through unchanged: Atum does not check it, and the business that receives the payment decides whether to trust it.

The stub does not verify the presentation's own signature, or the issuer's signature on Known to Atum, because the published client exposes no verifier for them. The real gateway verifies the presentation's signature always, and the issuer's signature where the environment is configured to.

## What a failed check does

It depends on the environment's enforcement stage. The hosted testnet and mainnet run `audit`.

| Stage | Every check passes | A check fails |
| --- | --- | --- |
| `audit` | Recorded as verified | Recorded; the payment goes ahead |
| `permissive` | Recorded as verified | Recorded as a failure; the payment goes ahead |
| `strict` | The payment goes ahead | The payment is rejected with `401 UNAUTHENTICATED` |

Under audit and permissive, the gateway answers a payment with a failed presentation exactly as it answers one with a verified presentation. The result is only in Atum's logs. The stub prints what it found so you can see it; a real gateway does not. A session, by contrast, is always enforced.

Under strict, a rejected payment never started, so its `request_id` is still unused: fix the presentation and submit the same id.

## Prerequisites

- Node.js 22+
- For a real payment (not the stub):
  - the **Known to Atum** credential Atum issued to your wallet during onboarding, saved as JSON;
  - that wallet's private key, funded with Base Sepolia USDC.

## Quickstart

```bash
npm install
npm run pay
```

No `.env` is needed. Expected output, shortened:

```
⚡  ATUM · Show your credential on a payment · stub  ·  no funds
👛  Payer    0xA40b…
🪪  Presentation
    holder        did:pkh:eip155:84532:0xa40b…
    names payment 0xda61…
    names env     did:web:127.0.0.1%3A56240
    credential    KnownToAtumVerifiableCredential  (role: psp)
📡  Submitting to the stub gateway  ·  enforcement: audit
🔍  What the gateway checked
    ✓ A presentation travels with the payment
    ✓ The payment document is signed
    ✓ The presentation's holder is the account that signed the payment
    ...
Status: completed
```

### Break it on purpose

`TAMPER` breaks one rule, and the run shows what catches it. The names are the same in both identity examples; `other-holder` and `forged-document` are a payment's own:

| `TAMPER=` | What it breaks | Caught by |
| --- | --- | --- |
| `env` | The presentation names a different environment | It names this environment |
| `replay` | The presentation was made for a different payment | It names this payment |
| `untrusted-issuer` | The Known to Atum credential comes from an issuer other than Atum | Known to Atum comes from Atum |
| `expired` | The credential has expired | Known to Atum has not expired |
| `wrong-type` | The credential is not a Known to Atum credential | It carries a Known to Atum credential |
| `wrong-wallet` | The credential is about a different wallet | Known to Atum is about the holder |
| `missing` | No presentation is attached | A presentation travels with the payment |
| `other-holder` | A different account signed the presentation | The presentation's holder is the account that signed the payment |
| `forged-document` | The payment document carries a signature made for another payment | The payment document is signed |

Each one completes under the default `audit` stage. Add `ENFORCEMENT=strict` to see the payment rejected:

```bash
TAMPER=replay ENFORCEMENT=strict npm run pay
```

### A real payment

```bash
cp .env.example .env
```

Set in `.env`:

```bash
USE_STUB_GATEWAY=false
PRIVATE_KEY=0x...                           # the funded wallet your credential is issued to
CREDENTIAL_FILE=./credential.json           # your Known to Atum credential (gitignored)
PRESENTATION_DOMAIN=did:web:testnet.atum.network
DEST_ADDRESS=0x...                          # where the payment goes
RPC_URL=https://sepolia.base.org            # to approve the source token, once
```

The gateway defaults to the published client's. Then `npm run pay`. This moves testnet funds.

The client first checks your credential locally, and sends nothing if it fails. The gateway's answer will not tell you whether the presentation passed, so this is the place to catch it. The local check does not cover the issuer: the gateway checks that Atum issued the credential. `TAMPER` and `ENFORCEMENT` are refused in a real run.

Good to know before a real run:

- **The environment value.** A presentation names the environment exactly, and the value is not derived from the gateway URL. A payment names `did:web:testnet.atum.network` on the hosted testnet, and `did:web:atum.network` on mainnet. A session names a different value, which the authorization service sends with each nonce.
- **The client's type does not model the field.** The gateway reads `presentation` on `POST /v1/payments`. The `PaymentRequest` type in `@atumlabs/payment-gateway-client` 6.0.0 has no such field, so the example passes the body as is.
- **The response does not say whether the presentation passed.** Under audit, which the hosted testnet and mainnet run, a payment with a failed presentation is answered exactly as one that passed. The result is in Atum's logs.

## Testing

```bash
npm test
```

Runs the client once per `TAMPER` value and checks that only the expected check fails, that audit lets the payment through, and that strict rejects it. Also checks that a real run sends nothing when the credential fails locally, that the presentation names the payment's hash, that altering the payment breaks that binding, and that a partner credential in the same presentation fails no check. No gateway, funds, credential or key are needed.

## Project structure

```
src/
├── client.ts         # prepare → authorize → present → submit, with TAMPER and ENFORCEMENT
├── presentation.ts   # sign the document, then the presentation that names it (copy this)
├── checks.ts         # the credential checks, shared with show-for-session
├── verify.ts         # the payment's own checks, then the credential checks
├── stub-gateway.ts   # in-process gateway that runs those checks under an enforcement stage
├── stub-issuer.ts    # stand-in for the Known to Atum credential Atum issues
└── display.ts        # terminal output shared by every example
```

`checks.ts` and `stub-issuer.ts` are identical in both identity examples, and a test keeps them so.

## Further reading

- [Known to Atum](https://docs.atum.xyz/get-started/identity/known-to-atum)
- [Show ID for every payment](https://docs.atum.xyz/get-started/identity/show-id-for-every-payment)
- [Bring your own credential](https://docs.atum.xyz/get-started/identity/bring-your-own-credential): what a partner credential is, and how the merchant checks it
- [`show-for-session`](../show-for-session): the same credential, shown once per session
