# Identity (Atum ID)

Runnable examples of how a payer proves who it is when it pays.

## The idea in one minute

Think of a **credential** as an ID card for a wallet.

- Atum gives you one when you onboard. It says "Atum knows this wallet." Atum calls it **Known to Atum**.
- Other organizations could give you their own, for example one that says "this business passed KYB." Atum does not accept those yet.

The card is about the wallet itself, so it stays valid as long as you keep using that wallet.

You never hand the card over loose. You show it inside a wrapper you sign, stamped with what you are using it for. That stamp is what stops anyone from copying your card onto something else.

Showing a card is not permission to move money. Every payment still needs its own signature, and a payment with no card still goes through.

## Pick the job you need

Both jobs show the same card, Atum's Known to Atum credential. They differ in when you show it:

| Example | The job | In everyday terms | A real run |
| --- | --- | --- | --- |
| [`show-for-session`](show-for-session) | Show your card once, and be recognized on every call for a while | Show your ID at the door and get a wristband for the night | Testnet and mainnet |
| [`show-for-each-payment`](show-for-each-payment) | Show your card on a single payment | Show your ID with each check you write, stamped with that check's number | Needs a value Atum does not publish yet |

A card from someone other than Atum is not covered yet. A session accepts only Known to Atum. On a payment, each environment decides which issuers it trusts, and today every environment trusts only Atum.

Everything runs offline by default: no gateway, no funds, no card, no key.

```bash
cd reference-implementations/identity/show-for-session && npm install && npm run token
cd reference-implementations/identity/show-for-each-payment && npm install && npm run pay
```

The two are built alike. Both check the card the same way, with the same code, and in both a `TAMPER` switch breaks one rule at a time, under the same names, so you can see what each check protects against:

```bash
TAMPER=expired npm run token
TAMPER=expired npm run pay
```

## The checks, in plain terms

Whenever you show your card, Atum asks:

- Is the wrapper stamped for this use, and not copied from an earlier one? For a session that is a single-use code Atum just gave you; for a payment, that payment.
- Is it stamped for this environment (testnet or mainnet)?
- Is it Atum's card?
- Is the card about the wallet that signed the wrapper?
- Was the card given out by someone this environment trusts? Today that is only Atum.
- Has the card expired?

A payment adds: is that wallet the one paying?

What happens when a check fails is where the two jobs differ:

- **A session** is always refused, and the refusal says which rule was broken.
- **A payment** depends on the environment. Some only note the failure and let the payment through. Others reject the payment. When a failure is only noted, the payment looks exactly like one that passed, so a payment going through tells you nothing about whether the card passed.

## Terms you will meet in the code

| In the code | In this README |
| --- | --- |
| Verifiable credential (VC), `KnownToAtumVerifiableCredential` | The card |
| Verifiable presentation, `PaymentRequestEnvelope`, `buildEnvelope` | The signed wrapper |
| Holder | The wallet that signs the wrapper |
| Issuer, trust list | Who gave out the card, and whom an environment accepts cards from |
| `challenge` | The stamp naming the payment (or the session) |
| `domain` | The stamp naming the environment |
| Nonce | The single-use code a session's wrapper is stamped with |
| Enforcement stage: `audit`, `permissive`, `strict` | Whether a failed check on a payment is only noted, or rejects the payment |
| Session token | The wristband |
