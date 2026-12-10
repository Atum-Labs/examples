# Identity (Atum ID)

Runnable examples of how a payer proves who it is when it pays.

## The idea in one minute

Think of a **credential** as an ID card for a wallet.

- Atum gives you one when you onboard. It says "Atum knows this wallet." Atum calls it **Known to Atum**.
- Other organizations can give you their own, for example one that says "this business passed KYB." You can carry it next to Atum's card on a payment. Atum does not judge it: the business you pay decides whether to trust it.

The card is about the wallet itself, so it stays valid as long as you keep using that wallet.

You never hand the card over loose. You show it inside a wrapper you sign, stamped with what you are using it for. That stamp is what stops anyone from copying your card onto something else.

Showing a card is not permission to move money. Every payment still needs its own signature, and a payment with no card still goes through.

## Pick the job you need

Both jobs show the same card, Atum's Known to Atum credential. They differ in when you show it:

| Example | The job | In everyday terms | A real run |
| --- | --- | --- | --- |
| [`show-for-session`](show-for-session) | Show your card once, and be recognized on every call for a while | Show your ID at the door and get a wristband for the night | Testnet and mainnet |
| [`show-for-each-payment`](show-for-each-payment) | Show your card on a single payment | Show your ID with each check you write, stamped with that check's number | Testnet and mainnet |

A session accepts only Known to Atum, and only from Atum. On a payment, any other card rides along in the same wrapper: Atum passes it on unchecked, for the business you pay to judge. See [Bring your own credential](https://docs.atum.xyz/get-started/identity/bring-your-own-credential).

Everything runs offline by default: no gateway, no funds, no card, no key.

```bash
cd jobs/identity/show-for-session && npm install && npm run token
cd jobs/identity/show-for-each-payment && npm install && npm run pay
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
- Is Atum's card in it?
- Did Atum itself give out that card?
- Is that card about the wallet that signed the wrapper?
- Has that card expired?

Atum asks these about its own card only. Any other card in the wrapper is passed on as is.

A payment adds: is the wallet that signed the wrapper the one that signed the payment?

What happens when a check fails is where the two jobs differ:

- **A session** is always refused, and the refusal says which rule was broken.
- **A payment** depends on the environment's enforcement stage. The hosted testnet and mainnet run `audit`: a failure is only noted, and the payment goes through. It looks exactly like one that passed, so a payment going through tells you nothing about whether the card passed.

## Terms you will meet in the code

| In the code | In this README |
| --- | --- |
| Verifiable credential (VC), `KnownToAtumVerifiableCredential` | The card |
| Verifiable presentation, `PaymentRequestEnvelope`, `buildEnvelope` | The signed wrapper |
| Holder | The wallet that signs the wrapper |
| Issuer | Who gave out the card |
| Partner credential | A card from an organization other than Atum |
| `challenge` | The stamp naming the payment (or the session) |
| `domain` | The stamp naming the environment |
| Nonce | The single-use code a session's wrapper is stamped with |
| Enforcement stage: `audit`, `permissive`, `strict` | Whether a failed check on a payment is only noted, or rejects the payment |
| Session token | The wristband |
