# Demos

End-to-end solutions that show what you can build with Atum. A demo may have a full UI or none, and it is built from the jobs in [`jobs/`](../jobs).

A demo with a stub mode can opt in to CI: add it to `ci:all` and `test:demos` in the root `package.json`, and CI runs its stub-mode tests, which need no funds or keys, on every change. A demo that needs Node 24 goes in `ci:demos:node24` and `test:demos:node24` instead, which CI runs on its Node 24 leg only. A demo's real run never runs in CI, and may need accounts with other services or real funds. Each demo's README says what it needs.

For how a payment or a presentation works, the jobs are the source of truth. When a demo needs logic a job does not have, add it there and reuse it here. The [demo kit](kit) reuses the x402 job's offer and authorization checks, but still keeps its own copy of the submit, wait and send steps; moving those into the job is tracked in [#66](https://github.com/Atum-Labs/examples/issues/66).

| Demo | What it shows |
| --- | --- |
| [`bring-your-own-credential`](bring-your-own-credential) | An AI agent pays a merchant with a credential from a third-party issuer. The merchant checks the credential, and the agent's current key, before Atum settles the payment |
| [`x402-pay-with-standard-scheme`](x402-pay-with-standard-scheme) | An AI agent in Muse pays an x402 merchant on the standard scheme from a Privy server wallet that a policy limits, built on [`x402-make-payments-standard-scheme`](../jobs/x402-make-payments-standard-scheme). The shared parts live in [`kit`](kit) |
