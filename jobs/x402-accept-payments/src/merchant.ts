/*
 * Copyright (c) 2026 Atum Labs, Inc.
 * SPDX-License-Identifier: MIT
 */

import "dotenv/config";
import { createHash } from "node:crypto";
import express, { Request, Response } from "express";
import { PaymentLedger } from "./payments.js";
import { assetName, banner, corridorLabel, formatAmount, logArrival } from "./display.js";

const PORT = Number(process.env.PORT ?? 4020);

// Settlement mode (mirrors mpp-accept-payments' USE_STUB_SUBMITTER).
//   true  — local stub: verify/settle are short-circuited in-process with a canned
//           success, so the full 402 → pay → 200 flow runs with no facilitator,
//           no gateway, and no funds (default).
//   false — settle through a real Atum x402 facilitator. Needs a funded payer, and
//           the corridor's contract addresses are read from the gateway (see below).
const USE_STUB_FACILITATOR = (process.env.USE_STUB_FACILITATOR ?? "true") !== "false";

// Where the merchant sends /verify and /settle in real mode — Atum's hosted x402
// facilitator, served by the payment gateway. Ignored by the stub.
//
// A BASE url: /verify and /settle are appended to it, so the /x402/v1 prefix is part
// of the value rather than something the code adds. The gateway serves the facilitator
// alongside its own REST API on one host, so the operations sit under that prefix and
// are versioned against the published facilitator contract rather than the gateway's.
const FACILITATOR_URL =
  process.env.FACILITATOR_URL ?? "https://payment-gw.production-testnet.atum.xyz/x402/v1";

// Payment Gateway base URL. In real mode the merchant READS its corridor's contract
// addresses (escrow, proxy, reserver, releaser, verifier) from GET /v1/defaults here at
// startup, rather than hardcoding them — they are Atum-network facts, not merchant
// config. The stub uses built-in placeholders and contacts no gateway.
const GATEWAY_URL = process.env.GATEWAY_URL ?? "https://payment-gw.production-testnet.atum.xyz";
const GATEWAY_BASE = GATEWAY_URL.replace(/\/+$/, "");

// Logs name the gateway and facilitator by origin only: their URLs can carry a credential.
const GATEWAY_LABEL = urlOrigin(GATEWAY_URL) ?? "(GATEWAY_URL is not a valid URL)";
const FACILITATOR_LABEL = urlOrigin(FACILITATOR_URL) ?? "(FACILITATOR_URL is not a valid URL)";

function urlOrigin(url: string): string | undefined {
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
}

// The exact amount the merchant receives on the destination chain (atomic units).
// Default 50000 = 0.05 of a 6-decimal token (e.g. Tempo pathUSD).
//
// This does NOT scale itself to the destination asset: the corridor is configurable
// below, and pointing DEST_ASSET at an 18-decimal token leaves 50000 meaning 5e-14 —
// dust, paid without complaint. Set FULFILLMENT_AMOUNT for that token's decimals.
const FULFILLMENT_AMOUNT = process.env.FULFILLMENT_AMOUNT ?? "50000";

// Markup over FULFILLMENT_AMOUNT, in basis points (100 bps = 1%). Added on top of
// the fulfillment amount to derive the source-chain spend cap, and covers settlement
// fees and cross-chain conversion.
const MARKUP_BPS = BigInt(process.env.MARKUP_BPS || "300");

// The maximum the payer authorizes on the source chain = fulfillment amount +
// markup. Atum converts this to the exact FULFILLMENT_AMOUNT on the destination
// chain; anything above the fulfillment amount covers fees.
const SOURCE_MAX_AMOUNT = (
  (BigInt(FULFILLMENT_AMOUNT) * (10000n + MARKUP_BPS)) /
  10000n
).toString();

// Business config — the merchant's own decisions (not network facts). Defaults are
// the verified testnet corridor: Base Sepolia USDC → Tempo (Moderato) pathUSD.
const SOURCE_NETWORK = process.env.SOURCE_NETWORK ?? "eip155:84532"; // Base Sepolia
const SOURCE_ASSET = process.env.SOURCE_ASSET ?? "0x036CbD53842c5426634e7929541eC2318f3dCF7e"; // Base Sepolia USDC
const DEST_NETWORK = process.env.DEST_NETWORK ?? "eip155:42431"; // Tempo Moderato
const DEST_ASSET = process.env.DEST_ASSET ?? "0x20c0000000000000000000000000000000000000"; // Tempo pathUSD
// The receiving address on the destination chain. In real mode it must be a valid
// address (the guard in main() enforces it). In stub mode we fall back to a valid
// throwaway so the demo's 402 challenge passes the client SDK's address validation
// without you editing .env.
const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const RAW_DEST_ADDRESS = process.env.DEST_ADDRESS ?? "";
const DEST_ADDRESS = ADDRESS_RE.test(RAW_DEST_ADDRESS)
  ? RAW_DEST_ADDRESS
  : "0x000000000000000000000000000000000000dEaD";
// Bidding closes this many seconds after the payer builds the payment, so the window also
// covers signing, the hops to the gateway and any payer clock lag (x402: add your route
// handler's run time). Too short fails with no quote, or is refused as stale.
// Must be less than FULFILLMENT_DEADLINE_SECONDS.
const QUOTE_DEADLINE_SECONDS = Number(process.env.QUOTE_DEADLINE_SECONDS ?? 3);
const FULFILLMENT_DEADLINE_SECONDS = Number(process.env.FULFILLMENT_DEADLINE_SECONDS ?? 120);

// ---------------------------------------------------------------------------
// x402 v2 header names. Each value is base64(JSON) — standard base64, no prefix.
//   PAYMENT-REQUIRED  — response header on the 402 challenge (server → client)
//   PAYMENT-SIGNATURE — request header on the paid retry     (client → server)
//   PAYMENT-RESPONSE  — response header on the 200           (server → client)
// The deprecated x402 v1 names (X-PAYMENT / X-PAYMENT-RESPONSE) are still read
// on the request for backwards compatibility.
// ---------------------------------------------------------------------------

const HEADER_PAYMENT_REQUIRED = "PAYMENT-REQUIRED";
const HEADER_PAYMENT_SIGNATURE = "PAYMENT-SIGNATURE";
const HEADER_PAYMENT_RESPONSE = "PAYMENT-RESPONSE";

const encodeHeader = (value: unknown): string =>
  Buffer.from(JSON.stringify(value), "utf8").toString("base64");

const decodeHeader = <T>(value: string): T =>
  JSON.parse(Buffer.from(value, "base64").toString("utf8")) as T;

// ---------------------------------------------------------------------------
// Types — shapes match x402 v2 and the Facilitator API (atum-escrow scheme).
// ---------------------------------------------------------------------------

interface PaymentRequirements {
  scheme: "atum-escrow";
  network: string; // CAIP-2 source chain (e.g. "eip155:84532")
  asset: string; // Source token contract address
  payTo: string; // Source-chain escrow contract address
  amount: string; // Source spend cap in atomic units
  maxTimeoutSeconds: number;
  extra: {
    atum: {
      destination: { network: string; asset: string; address: string };
      fulfillmentAmount: string;
      escrow: string;
      fulfillmentProxy: string;
      reserver: string;
      releaser: string;
      fulfillmentVerifierEndpoint: string;
      quoteDeadlineSeconds: number;
      fulfillmentDeadlineSeconds: number;
    };
    // The page the payment is for ("GET /paid"). Each paid route publishes its own string, including any
    // query its response depends on, and sends this same offer to verify and settle.
    atumResource?: string;
  };
}

// An offer that leaves the merchant always names its page.
type Offer = PaymentRequirements & { extra: { atumResource: string } };

interface ResourceInfo {
  url: string;
  description?: string;
  mimeType?: string;
}

// Encoded into the PAYMENT-REQUIRED header on the 402.
interface PaymentRequired {
  x402Version: 2;
  resource: ResourceInfo; // required by the spec — describes the gated resource
  accepts: Offer[]; // one entry per payment option offered
  extensions?: Record<string, unknown>; // see PAYMENT_IDENTIFIER below
  error?: string;
}

// Decoded from the PAYMENT-SIGNATURE header on the retry. The signed Atum
// PaymentRequest lives at `payload.paymentRequest`; `extensions` carries the payer's
// echo of the purchase identifier, which travels to the facilitator untouched.
interface PaymentPayload {
  x402Version: 2;
  accepted: PaymentRequirements;
  payload: { paymentRequest: unknown };
  extensions?: Record<string, unknown>;
  resource?: ResourceInfo;
}

interface FacilitatorRequest {
  x402Version: 2;
  paymentPayload: PaymentPayload;
  paymentRequirements: Offer;
}

interface VerifyResponse {
  isValid: boolean;
  payer?: string;
  invalidReason?: string;
}

interface SettleResponse {
  success: boolean;
  transaction: string;
  network: string;
  payer?: string;
  /** Machine-readable outcome when `success` is false — see SETTLEMENT_* below. */
  errorReason?: string;
  errorMessage?: string;
  /** The Atum payment this outcome belongs to. Absent only when nothing was accepted. */
  extensions?: { atum?: { paymentId?: string; state?: string; statusUrl?: string } };
  fulfillmentConfirmation?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Naming the purchase — the x402 `payment-identifier` extension.
//
// Every retry re-fetches the resource and gets a fresh 402, so nothing about the rebuilt
// payment is byte-identical to the last attempt. The identifier the payer gives the
// purchase is what stays fixed: the payer's client derives the payment's `request_id`
// from it and Atum de-duplicates on that, so a re-attempt resolves to the ORIGINAL
// payment instead of taking a second one.
//
// This merchant declares that an identifier is required and never sees the value — the
// payer names the purchase inside the payment. Accepting x402 therefore costs your API
// nothing: no new endpoint, parameter, or header. To name the purchase yourself instead
// (you already have an order id), add `id: <your order id>` to `info` below; it must be
// 16-128 chars of letters, digits, hyphen or underscore, and a payer may add to your
// declaration but never overwrite it.
//
// The extension is part of the x402 specification, not an Atum addition:
// https://github.com/coinbase/x402/blob/main/specs/extensions/payment_identifier.md
// ---------------------------------------------------------------------------

const PAYMENT_IDENTIFIER = "payment-identifier";

// The schema travels with the declaration so a payer can validate what it is being asked
// for without knowing this scheme.
const PAYMENT_IDENTIFIER_DECLARATION = {
  info: { required: true },
  schema: {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    properties: {
      required: { type: "boolean" },
      id: { type: "string", minLength: 16, maxLength: 128, pattern: "^[a-zA-Z0-9_-]+$" },
    },
    required: ["required"],
  },
} as const;

/** The purchase a payment names, read from either side's `extensions` map. */
function paymentIdentifierOf(extensions: Record<string, unknown> | undefined): string | undefined {
  const entry = extensions?.[PAYMENT_IDENTIFIER] as { info?: { id?: unknown } } | undefined;
  return typeof entry?.info?.id === "string" ? entry.info.id : undefined;
}

// ---------------------------------------------------------------------------
// Settlement outcomes.
//
// x402 models settlement as a boolean, so everything short of settled arrives as
// `success: false`. Three situations hide behind that flag, and `errorReason` separates
// them — pending and failed call for OPPOSITE actions, so never collapse them into one
// "payment failed":
//
//   settlement_pending  accepted, still settling  -> re-attempt the SAME purchase
//   settlement_failed   terminal                  -> a fresh attempt needs a NEW identifier
//   a gateway code      refused, nothing charged  -> fix the request, pay the same purchase
// ---------------------------------------------------------------------------

const SETTLEMENT_PENDING = "settlement_pending";
const SETTLEMENT_FAILED = "settlement_failed";

// ---------------------------------------------------------------------------
// Corridor contract addresses.
//
// These are Atum-network facts, not merchant business config — so in real mode the
// merchant READS them from the payment gateway's GET /v1/defaults?chain_id=... at
// startup (mirroring the reference merchant in atum-core), rather than making you
// paste five addresses into .env by hand. The source chain supplies the escrow, the
// reserver (quote_selector), and the releaser + verifier endpoint (fulfillment_verifier);
// the destination chain supplies the fulfillment proxy.
//
// The stub never checks these, so stub mode uses inert placeholders and contacts no gateway.
// ---------------------------------------------------------------------------

interface CorridorContracts {
  escrow: string;
  fulfillmentProxy: string;
  reserver: string;
  releaser: string;
  fulfillmentVerifierEndpoint: string;
}

// The subset of GET /v1/defaults this example reads.
interface ChainDefaults {
  escrow_contract: string;
  fulfillment_proxy: string;
  quote_selector: string;
  fulfillment_verifier: { account: string; endpoint: string };
}

async function fetchDefaults(chainId: string): Promise<ChainDefaults> {
  const res = await fetch(`${GATEWAY_BASE}/v1/defaults?chain_id=${encodeURIComponent(chainId)}`);
  if (!res.ok) {
    throw new Error(`GET /v1/defaults for ${chainId} failed: ${res.status} ${res.statusText}`);
  }
  return (await res.json()) as ChainDefaults;
}

// Inert placeholders for the stub flow — the stub facilitator ignores them.
const STUB_CORRIDOR: CorridorContracts = {
  escrow: "0x0000000000000000000000000000000000000001",
  fulfillmentProxy: "0x0000000000000000000000000000000000000003",
  reserver: "0x0000000000000000000000000000000000000004",
  releaser: "0x0000000000000000000000000000000000000005",
  fulfillmentVerifierEndpoint: "http://localhost:8080/veri-fill",
};

// A payer checks the escrow and roles in a 402 against an Atum gateway it trusts before it
// signs. Offline there is no gateway, so in stub mode this merchant answers that question
// for its placeholder corridor itself, in the gateway's GET /v1/defaults shape. A real
// merchant never does: the payer's trust source must not be the party being paid.
//
// Token metadata is looked up by address, so a token keeps its own symbol and decimals in
// whichever direction the corridor runs. The stub vouches only for tokens it knows: an
// asset missing here is left out of its answer, and a payer then refuses the payment
// rather than computing its spend cap on guessed decimals. Add a token here to run the
// stub against it.
interface StubChainDefaults {
  chain_id: string;
  escrow_contract: string;
  quote_selector: string;
  fulfillment_proxy: string;
  fulfillment_verifier: { account: string; endpoint: string };
  tokens: { symbol: string; address: string; decimals: number }[];
}

const STUB_KNOWN_TOKENS = new Map<string, { symbol: string; decimals: number }>([
  ["0x036cbd53842c5426634e7929541ec2318f3dcf7e", { symbol: "USDC", decimals: 6 }], // Base Sepolia
  ["0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", { symbol: "USDC", decimals: 6 }], // Base
  ["0x20c0000000000000000000000000000000000000", { symbol: "pathUSD", decimals: 6 }], // Tempo
]);

function stubToken(address: string): StubChainDefaults["tokens"][number] | undefined {
  const known = STUB_KNOWN_TOKENS.get(address.toLowerCase());
  return known && { ...known, address };
}

function stubChainDefaults(chainId: string): StubChainDefaults | undefined {
  if (chainId !== SOURCE_NETWORK && chainId !== DEST_NETWORK) return undefined;
  const assets = [
    ...(chainId === SOURCE_NETWORK ? [SOURCE_ASSET] : []),
    ...(chainId === DEST_NETWORK ? [DEST_ASSET] : []),
  ];
  const tokens = assets.flatMap((asset) => stubToken(asset) ?? []);
  return {
    chain_id: chainId,
    escrow_contract: STUB_CORRIDOR.escrow,
    quote_selector: STUB_CORRIDOR.reserver,
    fulfillment_proxy: STUB_CORRIDOR.fulfillmentProxy,
    fulfillment_verifier: {
      account: STUB_CORRIDOR.releaser,
      endpoint: STUB_CORRIDOR.fulfillmentVerifierEndpoint,
    },
    tokens,
  };
}

async function resolveCorridor(): Promise<CorridorContracts> {
  if (USE_STUB_FACILITATOR) return STUB_CORRIDOR;

  // Real settlement: the source chain supplies escrow + roles + verifier; the
  // destination chain supplies the fulfillment proxy.
  const [source, dest] = await Promise.all([
    fetchDefaults(SOURCE_NETWORK),
    fetchDefaults(DEST_NETWORK),
  ]);
  return {
    escrow: source.escrow_contract,
    fulfillmentProxy: dest.fulfillment_proxy,
    reserver: source.quote_selector,
    releaser: source.fulfillment_verifier.account,
    fulfillmentVerifierEndpoint: source.fulfillment_verifier.endpoint,
  };
}

// The 402's accepted payment option, built from business config + the resolved corridor.
function buildRequirements(corridor: CorridorContracts): PaymentRequirements {
  return {
    scheme: "atum-escrow",
    network: SOURCE_NETWORK,
    asset: SOURCE_ASSET,
    payTo: corridor.escrow,
    amount: SOURCE_MAX_AMOUNT,
    maxTimeoutSeconds: 60,
    extra: {
      atum: {
        destination: { network: DEST_NETWORK, asset: DEST_ASSET, address: DEST_ADDRESS },
        fulfillmentAmount: FULFILLMENT_AMOUNT,
        escrow: corridor.escrow,
        fulfillmentProxy: corridor.fulfillmentProxy,
        reserver: corridor.reserver,
        releaser: corridor.releaser,
        fulfillmentVerifierEndpoint: corridor.fulfillmentVerifierEndpoint,
        quoteDeadlineSeconds: QUOTE_DEADLINE_SECONDS,
        fulfillmentDeadlineSeconds: FULFILLMENT_DEADLINE_SECONDS,
      },
    },
  };
}

// ---------------------------------------------------------------------------
// Facilitator — verify (no funds move) then settle (funds move). x402 delegates
// both to a facilitator service; MPP does the equivalent in-process. The stub below
// is the x402 counterpart of mpp-accept-payments' stubSubmitter: it runs the full
// flow locally, settling nothing.
// ---------------------------------------------------------------------------

interface Facilitator {
  verify(body: FacilitatorRequest): Promise<VerifyResponse>;
  settle(body: FacilitatorRequest): Promise<SettleResponse>;
}

// How many attempts at a purchase the stub reports as still settling before it settles.
// The default of 0 settles on the first attempt. Set it to 2 or 3 to watch the retry that
// resolves a slow cross-chain settlement, with no facilitator, no gateway, and no funds:
//
//   STUB_PENDING_ATTEMPTS=2 npm run dev
//
// This is a demo knob for the stub only. Nothing on the real path reads it.
const STUB_PENDING_ATTEMPTS = Number(process.env.STUB_PENDING_ATTEMPTS ?? "0");

// A stable fake payment id per purchase, so a retried purchase reports the SAME payment
// across attempts — exactly as the gateway does when it resolves a retry onto the
// original payment.
function stubPaymentId(purchase: string): string {
  return `pay_stub_${createHash("sha256").update(purchase).digest("hex").slice(0, 32)}`;
}

// Local stub: approves and "settles" without a facilitator, gateway, or chain.
function stubFacilitator(): Facilitator {
  const attemptsByPurchase = new Map<string, number>();
  return {
    async verify(body) {
      if (!body.paymentRequirements.extra.atumResource) {
        return { isValid: false, invalidReason: "missing extra.atumResource" };
      }
      return { isValid: true, payer: "0x0000000000000000000000000000000000000000" };
    },
    async settle(body) {
      const purchase = paymentIdentifierOf(body.paymentPayload.extensions) ?? "(unnamed)";
      const paymentId = stubPaymentId(purchase);
      const attempt = (attemptsByPurchase.get(purchase) ?? 0) + 1;
      attemptsByPurchase.set(purchase, attempt);

      if (attempt <= STUB_PENDING_ATTEMPTS) {
        return {
          success: false,
          transaction: "",
          network: SOURCE_NETWORK,
          payer: "0x0000000000000000000000000000000000000000",
          errorReason: SETTLEMENT_PENDING,
          errorMessage:
            "the payment was accepted and is still settling; re-attempt the purchase under " +
            "the SAME identifier to collect the result",
          extensions: { atum: { paymentId, state: "pending" } },
        };
      }

      return {
        success: true,
        transaction: `0x${"22".repeat(32)}`,
        network: DEST_NETWORK,
        payer: "0x0000000000000000000000000000000000000000",
        extensions: { atum: { paymentId, state: "completed" } },
        fulfillmentConfirmation: {
          stub: true,
          note: "stub settlement — no funds were moved",
          source_chain_id: SOURCE_NETWORK,
          destination_chain_id: DEST_NETWORK,
          source_tx_hash: `0x${"11".repeat(32)}`,
          destination_tx_hash: `0x${"22".repeat(32)}`,
        },
      };
    },
  };
}

// Real facilitator: JSON over HTTP (unaffected by the x402 wire headers).
const httpFacilitator: Facilitator = {
  async verify(body) {
    const res = await fetch(`${FACILITATOR_URL}/verify`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`/verify failed: ${res.status}`);
    return res.json() as Promise<VerifyResponse>;
  },
  async settle(body) {
    const res = await fetch(`${FACILITATOR_URL}/settle`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`/settle failed: ${res.status}`);
    return res.json() as Promise<SettleResponse>;
  },
};

const facilitator: Facilitator = USE_STUB_FACILITATOR ? stubFacilitator() : httpFacilitator;

// ---------------------------------------------------------------------------
// Settlement logging — the payment id and both legs as explorer links, the one-glance
// "did the funds move?" check (mirrors mpp-accept-payments).
// ---------------------------------------------------------------------------

// A settled /settle names the destination payout: `transaction` is its hash and `network`
// its chain. The source deposit is not on it, so the merchant reads it from the payment's
// status on the gateway, keyed by the payment id.
const STATUS_LOOKUP_TIMEOUT_MS = 5000;
// The deposit's hash and chain id come from the gateway's status answer: logged only as a hash and
// a CAIP-2 chain id, never as text that forges log lines.
const TX_HASH = /^(0x)?[0-9A-Za-z]{16,128}$/;
const CHAIN_ID = /^[-a-z0-9]{3,8}:[-_a-zA-Z0-9]{1,32}$/;

async function sourceDepositOf(
  paymentId: string,
): Promise<{ network?: string; hash: string } | { unavailable: string }> {
  const lookup = `GET /v1/payments/{id}/status at ${GATEWAY_LABEL}`;
  let body: unknown;
  try {
    const res = await fetch(`${GATEWAY_BASE}/v1/payments/${encodeURIComponent(paymentId)}/status`, {
      signal: AbortSignal.timeout(STATUS_LOOKUP_TIMEOUT_MS),
    });
    if (!res.ok) return { unavailable: `${lookup} answered HTTP ${res.status}` };
    body = await res.json();
  } catch (err) {
    // Not the error's message: fetch quotes the full URL in some of them.
    const { name, cause } = (err ?? {}) as { name?: unknown; cause?: { code?: unknown } };
    const why = name === "TimeoutError" ? "timed out" : typeof cause?.code === "string" ? cause.code : "failed";
    return { unavailable: `${lookup} ${why}` };
  }
  const deposit = (body as { transactions?: { deposit?: { transaction_hash?: unknown; chain_id?: unknown } } })
    ?.transactions?.deposit;
  if (typeof deposit?.transaction_hash !== "string") return { unavailable: `${lookup} lists no deposit` };
  if (!TX_HASH.test(deposit.transaction_hash)) return { unavailable: `${lookup} lists no readable deposit hash` };
  return {
    network: typeof deposit.chain_id === "string" && CHAIN_ID.test(deposit.chain_id) ? deposit.chain_id : undefined,
    hash: deposit.transaction_hash,
  };
}

// The sale and where the money moved, as the MPP merchant logs it. Runs after the resource is
// served, so the status lookup never holds up delivery, and prints one payment's lines together.
async function logSale(settled: SettleResponse, paymentId: string | undefined): Promise<void> {
  const c = settled.fulfillmentConfirmation ?? {};
  const stub = Boolean(c.stub) || USE_STUB_FACILITATOR;
  let sourceNetwork = (c.source_chain_id as string | undefined) ?? SOURCE_NETWORK;
  let sourceHash = c.source_tx_hash as string | undefined;
  let depositMissing: string | undefined;
  if (!stub && !sourceHash && paymentId) {
    const deposit = await sourceDepositOf(paymentId);
    if ("hash" in deposit) {
      sourceNetwork = deposit.network ?? sourceNetwork;
      sourceHash = deposit.hash;
    } else {
      depositMissing = deposit.unavailable;
    }
  }

  // A finalizing payout is on chain but can still be dropped; say so where it is served.
  const notFinal =
    settled.extensions?.atum?.state === "finalizing" ? " (finalizing: payout on chain, not yet final)" : "";
  console.log(
    stub
      ? `✅  → 200: settled (stub — no funds moved)${paymentId ? ` — payment ${paymentId}` : ""}${notFinal}`
      : `✅  → 200: settled${paymentId ? ` — payment ${paymentId}` : ""}${notFinal}`,
  );
  logArrival({
    destNetwork: (c.destination_chain_id as string | undefined) ?? (settled.network || DEST_NETWORK),
    destAsset: DEST_ASSET,
    destHash: (c.destination_tx_hash as string | undefined) ?? (settled.transaction || undefined),
    sourceNetwork,
    sourceHash,
    stub,
  });
  if (depositMissing) console.log(`   (source deposit not shown: ${depositMissing})`);
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

// What this merchant sells. Recorded against the payment that funded it, so the same
// payment is never delivered against twice.
const RESOURCE_BODY = {
  status: "fulfilled",
  message: "Payment received. Report delivered.",
  report: {
    id: "rpt_acme_q3_2026",
    title: "ACME Q3 treasury operations brief",
    format: "application/pdf",
    pages: 14,
    url: "/reports/rpt_acme_q3_2026",
  },
};

function buildApp(requirements: PaymentRequirements): express.Express {
  const app = express();
  app.use(express.json());

  const ledger = new PaymentLedger<typeof RESOURCE_BODY>();

  if (USE_STUB_FACILITATOR) {
    app.get("/v1/defaults", (req: Request, res: Response) => {
      const chainId = req.query.chain_id;
      const defaults = typeof chainId === "string" ? stubChainDefaults(chainId) : undefined;
      if (!defaults) {
        res.status(404).json({ error: "this stub serves only its own corridor's chains" });
        return;
      }
      res.json(defaults);
    });
  }

  app.get("/paid", async (req: Request, res: Response) => {
    // Express lower-cases header names. Read the v2 header, then fall back to v1.
    const paymentHeader = (req.headers["payment-signature"] ??
      req.headers["x-payment"]) as string | undefined;

    const resource: ResourceInfo = {
      url: `${req.protocol}://${req.get("host") ?? `localhost:${PORT}`}${req.originalUrl}`,
      description: "Example premium resource",
    };

    // Name this page in the offer, and send the same offer to verify and settle. /paid ignores its query.
    const offer: Offer = {
      ...requirements,
      extra: { ...requirements.extra, atumResource: `${req.method} ${req.path}` },
    };

    // Every 402 this merchant issues asks the payer to name the purchase, so a payer that
    // knows nothing else about this scheme still learns an identifier is mandatory.
    const challengeOf = (error?: string): PaymentRequired => ({
      x402Version: 2,
      resource,
      accepts: [offer],
      extensions: { [PAYMENT_IDENTIFIER]: PAYMENT_IDENTIFIER_DECLARATION },
      ...(error !== undefined ? { error } : {}),
    });

    // No payment credential — issue the 402 challenge with what we accept.
    if (!paymentHeader) {
      const challenge = challengeOf();
      console.log("🎫  → 402: requesting payment");
      res
        .status(402)
        .set(HEADER_PAYMENT_REQUIRED, encodeHeader(challenge))
        .json(challenge); // body mirrors the header so `curl` shows the options
      return;
    }

    // Decode the signed payment payload from the header.
    let paymentPayload: PaymentPayload;
    try {
      paymentPayload = decodeHeader<PaymentPayload>(paymentHeader);
    } catch {
      res.status(400).json({
        error: `Invalid ${HEADER_PAYMENT_SIGNATURE} header — expected base64-encoded JSON.`,
      });
      return;
    }

    const facilitatorRequest: FacilitatorRequest = {
      x402Version: 2,
      paymentPayload,
      paymentRequirements: offer,
    };

    // Verify the credential — does not move funds.
    let verified: VerifyResponse;
    try {
      verified = await facilitator.verify(facilitatorRequest);
    } catch (err) {
      res
        .status(502)
        .json({ error: "Facilitator /verify unreachable.", detail: String(err) });
      return;
    }

    if (!verified.isValid) {
      const challenge = challengeOf(verified.invalidReason ?? "Payment credential is not valid.");
      console.log(`⚠️  → 402: verify rejected (${challenge.error})`);
      res
        .status(402)
        .set(HEADER_PAYMENT_REQUIRED, encodeHeader(challenge))
        .json(challenge);
      return;
    }

    // Settle — moves funds (unless stubbed).
    let settled: SettleResponse;
    try {
      settled = await facilitator.settle(facilitatorRequest);
    } catch (err) {
      res
        .status(502)
        .json({ error: "Facilitator /settle unreachable.", detail: String(err) });
      return;
    }

    // The payer reads `errorReason` and the payment id off PAYMENT-RESPONSE to decide
    // whether to re-attempt, so it is set on unsettled outcomes too — not only on the 200.
    res.setHeader(HEADER_PAYMENT_RESPONSE, encodeHeader(settled));
    const paymentId = settled.extensions?.atum?.paymentId;

    if (!settled.success) {
      const reason = settled.errorReason ?? "Settlement failed.";
      const pending = reason === SETTLEMENT_PENDING;

      // Pending is not a failure — funds may already be moving — but the resource is
      // still withheld: goods must not be released against an unfinished payment.
      const error = pending
        ? `Settlement is still in progress (payment ${paymentId}). Re-attempt this purchase ` +
          `under the same identifier to collect the result; it resolves onto this payment ` +
          `and costs nothing. Do not pay again under a new identifier.`
        : reason === SETTLEMENT_FAILED
          ? `Settlement failed terminally (payment ${paymentId}). This purchase's identifier ` +
            `now resolves to a dead payment, so a fresh attempt needs a NEW identifier.` +
            (settled.extensions?.atum?.state === "refunded"
              ? ` Before you pay again under a new identifier, confirm the recipient was not paid: a late delivery may have reached them.`
              : "")
          : `The payment was refused and nothing was charged: ${settled.errorMessage ?? reason}`;

      const challenge = challengeOf(error);
      console.log(
        pending
          ? `⏳  → 402: still settling (payment ${paymentId})`
          : `⚠️  → 402: not settled (${reason})`,
      );
      res
        .status(402)
        .set(HEADER_PAYMENT_REQUIRED, encodeHeader(challenge))
        .json(challenge);
      return;
    }

    // Settled. Deliver against the PAYMENT, not against the request: a payer that reused
    // one identifier for two purchases arrives here twice with the same payment id, and
    // must be served the first delivery rather than a second one. See ./payments.ts.
    if (paymentId) {
      const already = ledger.served(paymentId);
      if (already) {
        console.log(`♻️  → 200: payment ${paymentId} was already fulfilled — re-serving, not a new sale`);
        res.json(already.result);
        return;
      }
      ledger.record(paymentId, RESOURCE_BODY);
    }

    res.json(RESOURCE_BODY);
    // logSale handles its own failures; the catch keeps a later slip from stopping the merchant.
    logSale(settled, paymentId).catch(() => console.log("   (sale log failed)"));
  });

  return app;
}

async function main(): Promise<void> {
  // In real mode the placeholder DEST_ADDRESS from .env.example would pay settlement
  // out to an address nobody controls. Refuse to start until it is a real address.
  if (!USE_STUB_FACILITATOR && !ADDRESS_RE.test(RAW_DEST_ADDRESS)) {
    console.error(
      "Refusing to start: USE_STUB_FACILITATOR=false enables real settlement, but " +
        "DEST_ADDRESS is not a valid address. Set DEST_ADDRESS in .env to your receiving " +
        "address on the destination chain before accepting real payments.",
    );
    process.exit(1);
  }

  // See mpp-accept-payments: printed before the slow part of boot so the smoke
  // tests can tell "still starting" from "died silently".
  banner("x402 merchant", USE_STUB_FACILITATOR ? "stub  ·  no funds" : "real settlement");
  console.log(
    `x402 merchant starting (${
      USE_STUB_FACILITATOR
        ? "stub (local, no funds)"
        : `real facilitator ${FACILITATOR_LABEL} · corridor from ${GATEWAY_LABEL}/v1/defaults`
    })`,
  );
  const corridor = await resolveCorridor();
  const requirements = buildRequirements(corridor);
  const app = buildApp(requirements);

  app.listen(PORT, () => {
    console.log(`📡  Merchant listening on http://localhost:${PORT}`);
    console.log(
      `🛣️  ${formatAmount(FULFILLMENT_AMOUNT)} ${assetName(DEST_ASSET)}  ·  ${corridorLabel(SOURCE_NETWORK, SOURCE_ASSET, DEST_NETWORK, DEST_ASSET)}`,
    );
  });
}

main().catch((err: unknown) => {
  console.error("failed to start merchant:", (err as Error).message);
  process.exit(1);
});
