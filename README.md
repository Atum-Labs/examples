# Atum Examples

Code for making and accepting payments with Atum, and for showing who is paying. Licensed under MIT — see [License](#license).

During early access this repo is the **source of truth**: where anything else (the docs, an SDK default, an older guide) disagrees with these examples, follow the examples. They're pinned to the environment and corridor we actively test.

## Two folders

| Folder | What's in it | Run in CI |
| --- | --- | --- |
| [`reference-implementations/`](reference-implementations) | One job per app: pay or accept a payment over x402 or MPP, pay through the Payment Gateway client, or show your credential. Each starts in stub mode with no funds. Copy the parts you need | Yes, on every change |
| [`demos/`](demos) | End-to-end flows, with or without a UI, built from the reference implementations. They show what you can build, and may need outside accounts or real funds | No |

Start with a reference implementation. Its [README](reference-implementations/README.md) covers the first run, the tests, and funded settlement.

```bash
npm run install:all
npm test   # every reference implementation, stub mode, no funds
```

## Environments

| Environment | Use it to | Settlement | Funds | Opt in with |
| --- | --- | --- | --- | --- |
| **Local (stub)** | Wire up and debug your integration | Simulated in-process | None | Default |
| **Hosted testnet** (`production-testnet`) | Validate a real end-to-end payment | Real, on testnet rails | Testnet funds | `USE_STUB_FACILITATOR=false` (x402) / `USE_STUB_SUBMITTER=false` (MPP) / `USE_STUB_GATEWAY=false` (PGC, identity) / `USE_STUB_AUTH=false` (sessions) |
| **Mainnet** | Go live (where authorized by Atum) | Real, on mainnet rails | Real funds | Stub flag `false` + Atum-provided production URLs |

Every app defaults to the local stub, so real settlement is always opt-in. Today's testnet hosts:

| Service | URL |
| --- | --- |
| Payment Gateway (MPP + PGC settlement, x402 corridor defaults) | `https://payment-gw.production-testnet.atum.xyz` |
| x402 facilitator | `https://payment-gw.production-testnet.atum.xyz/x402/v1` |
| Authorization service (session tokens) | `https://auth.production-testnet.atum.xyz` |

The corridor the examples are wired to, and hardened against, is **Base Sepolia USDC → Tempo (Moderato) pathUSD**. Atum supports [many others](https://docs.atum.xyz/get-started/reference/supported-assets).

> **`production-testnet` is real but not yet hardened.** Expect occasional slow corridors. A settlement that outruns the gateway's ~30s synchronous window is not a failure: the payer re-attempts the same purchase and collects the outcome, and cannot be charged twice for it.

For mainnet, contact Atum for production access and URLs.

**Hit a bump?** Email [support@atumlabs.xyz](mailto:support@atumlabs.xyz) and tell us the specific friction you ran into.

## License

This repository is licensed under the [MIT License](./LICENSE). You may copy, modify, and ship these examples in your own applications.

The `@atumlabs/*` packages they depend on are licensed separately. Access to any Atum API, gateway, network, or other service remains subject to that service's own terms.
