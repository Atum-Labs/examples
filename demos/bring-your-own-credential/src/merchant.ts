/*
 * Copyright (c) 2026 Atum Labs, Inc.
 * SPDX-License-Identifier: MIT
 */

/**
 * The merchant: an x402 server that sells a dataset. A purchase runs the credential checks before
 * it first reaches Atum; any failure answers 403 and nothing is sent to Atum. Only a payment that
 * passes every check goes on to the facilitator's /verify and /settle. A re-attempt of a purchase
 * Atum already took is checked only for `bound-to-payment`: it was paid for when every check passed.
 */

import { createHash } from "node:crypto";
import type { AddressInfo } from "node:net";
import express, { type Request, type Response } from "express";
import { rateLimit } from "express-rate-limit";
import { computeRequestHash, type DeclarationRequest } from "@atumlabs/payment-gateway-client/signing";
import { decodeAgentSignature, AGENT_SIGNATURE_HEADER } from "./agent-signature.js";
import { MAX_PROOF_AGE_MS, runChecks, type CheckName, type CheckResult, type PresentedPaymentRequest } from "./checks.js";
import type { AgentDirectory } from "./directory.js";

export const DATASET_PATH = "/dataset";

// The merchant's business config. Defaults: Tempo (Moderato) pathUSD in, Base Sepolia USDC out.
export const SOURCE_NETWORK = process.env.SOURCE_NETWORK || "eip155:42431"; // Tempo Moderato
export const SOURCE_ASSET = process.env.SOURCE_ASSET || "0x20c0000000000000000000000000000000000000"; // Tempo pathUSD
export const DEST_NETWORK = process.env.DEST_NETWORK || "eip155:84532"; // Base Sepolia
export const DEST_ASSET = process.env.DEST_ASSET || "0x036CbD53842c5426634e7929541eC2318f3dCF7e"; // Base Sepolia USDC
// What the merchant receives on the destination chain, in atomic units: 50000 = 0.05 of a
// 6-decimal token. It does not scale to DEST_ASSET's decimals; set it for that token.
export const FULFILLMENT_AMOUNT = process.env.FULFILLMENT_AMOUNT || "50000";
// The payer's spend cap on the source chain: the fulfillment amount plus a markup for fees.
const MARKUP_BPS = BigInt(process.env.MARKUP_BPS || "300");
const SOURCE_MAX_AMOUNT = ((BigInt(FULFILLMENT_AMOUNT) * (10000n + MARKUP_BPS)) / 10000n).toString();
// Bidding closes 3s after the agent builds the payment; attaching the presentation and the
// merchant's checks take milliseconds of that.
const QUOTE_DEADLINE_SECONDS = 3;
/** Requests per minute one client address may make to the paid route; a re-attempting payment makes at most 24. */
export const RATE_LIMIT_PER_MINUTE = 60;
const FULFILLMENT_DEADLINE_SECONDS = 120;
// Longer than the agent keeps re-attempting a purchase (about two minutes).
const PURCHASE_MEMORY_MS = 10 * 60_000;

const HEADER_PAYMENT_REQUIRED = "PAYMENT-REQUIRED";
const HEADER_PAYMENT_RESPONSE = "PAYMENT-RESPONSE";
const PAYMENT_IDENTIFIER = "payment-identifier";
const SETTLEMENT_PENDING = "settlement_pending";

const encodeHeader = (value: unknown): string => Buffer.from(JSON.stringify(value), "utf8").toString("base64");

/** The corridor's contract addresses: Atum-network facts, read from the gateway in a real run. */
export interface CorridorContracts {
  escrow: string;
  fulfillmentProxy: string;
  reserver: string;
  releaser: string;
  fulfillmentVerifierEndpoint: string;
}

interface ChainDefaults {
  escrow_contract: string;
  fulfillment_proxy: string;
  quote_selector: string;
  fulfillment_verifier: { account: string; endpoint: string };
}

async function fetchDefaults(gatewayUrl: string, chainId: string): Promise<ChainDefaults> {
  const res = await fetch(`${gatewayUrl}/v1/defaults?chain_id=${encodeURIComponent(chainId)}`);
  if (!res.ok) throw new Error(`GET /v1/defaults for ${chainId} failed: ${res.status} ${res.statusText}`);
  return (await res.json()) as ChainDefaults;
}

export async function corridorFromGateway(gatewayUrl: string): Promise<CorridorContracts> {
  const [source, dest] = await Promise.all([
    fetchDefaults(gatewayUrl, SOURCE_NETWORK),
    fetchDefaults(gatewayUrl, DEST_NETWORK),
  ]);
  return {
    escrow: source.escrow_contract,
    fulfillmentProxy: dest.fulfillment_proxy,
    reserver: source.quote_selector,
    releaser: source.fulfillment_verifier.account,
    fulfillmentVerifierEndpoint: source.fulfillment_verifier.endpoint,
  };
}

/** Inert placeholders for a stub run; the stub facilitator never reads them. */
export const STUB_CORRIDOR: CorridorContracts = {
  escrow: "0x0000000000000000000000000000000000000001",
  fulfillmentProxy: "0x0000000000000000000000000000000000000003",
  reserver: "0x0000000000000000000000000000000000000004",
  releaser: "0x0000000000000000000000000000000000000005",
  fulfillmentVerifierEndpoint: "http://localhost:8080/veri-fill",
};

const STUB_KNOWN_TOKENS = new Map<string, { symbol: string; decimals: number }>([
  ["0x036cbd53842c5426634e7929541ec2318f3dcf7e", { symbol: "USDC", decimals: 6 }], // Base Sepolia
  ["0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", { symbol: "USDC", decimals: 6 }], // Base
  ["0x20c0000000000000000000000000000000000000", { symbol: "pathUSD", decimals: 6 }], // Tempo
]);

/** The tokens a stub run's corridor lookup lists for `chainId`, or undefined for a chain outside the corridor. */
function stubTokens(chainId: string): { symbol: string; address: string; decimals: number }[] | undefined {
  if (chainId !== SOURCE_NETWORK && chainId !== DEST_NETWORK) return undefined;
  const assets = [...(chainId === SOURCE_NETWORK ? [SOURCE_ASSET] : []), ...(chainId === DEST_NETWORK ? [DEST_ASSET] : [])];
  return assets.flatMap((address) => {
    const known = STUB_KNOWN_TOKENS.get(address.toLowerCase());
    return known ? [{ ...known, address }] : [];
  });
}

export interface Offer {
  scheme: "atum-escrow";
  network: string;
  asset: string;
  payTo: string;
  amount: string;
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
    atumResource: string;
  };
}

interface PaymentPayload {
  x402Version: 2;
  accepted: Offer;
  payload: { paymentRequest?: unknown };
  extensions?: Record<string, unknown>;
}

export interface FacilitatorRequest {
  x402Version: 2;
  paymentPayload: PaymentPayload;
  paymentRequirements: Offer;
}

export interface VerifyResponse {
  isValid: boolean;
  invalidReason?: string;
}

export interface SettleResponse {
  success: boolean;
  transaction: string;
  network: string;
  errorReason?: string;
  errorMessage?: string;
  extensions?: { atum?: { paymentId?: string; state?: string; statusUrl?: string } };
}

/** /verify checks the payment without moving funds; /settle moves them. */
export interface Facilitator {
  verify(body: FacilitatorRequest): Promise<VerifyResponse>;
  settle(body: FacilitatorRequest): Promise<SettleResponse>;
}

/** Atum's x402 facilitator. `baseUrl` ends in `/x402/v1`. */
export function httpFacilitator(baseUrl: string): Facilitator {
  const post = async <T>(operation: string, body: FacilitatorRequest): Promise<T> => {
    const res = await fetch(`${baseUrl}/${operation}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`/${operation} failed: ${res.status}`);
    return (await res.json()) as T;
  };
  return { verify: (body) => post("verify", body), settle: (body) => post("settle", body) };
}

function purchaseIdOf(extensions: Record<string, unknown> | undefined): string | undefined {
  const entry = extensions?.[PAYMENT_IDENTIFIER] as { info?: { id?: unknown } } | undefined;
  return typeof entry?.info?.id === "string" ? entry.info.id : undefined;
}

function purchaseOf(extensions: Record<string, unknown> | undefined): string {
  return purchaseIdOf(extensions) ?? "(unnamed)";
}

/**
 * The paying wallet, purchase identifier and `request_id`: Atum de-duplicates on `request_id`, and
 * keying on all three keeps a new identifier from passing as a known purchase on any facilitator.
 */
function purchaseKeyOf(paymentPayload: PaymentPayload, paymentRequest: PresentedPaymentRequest): string | undefined {
  const purchaseId = purchaseIdOf(paymentPayload.extensions);
  const { request_id: requestId } = paymentRequest;
  const account = paymentRequest.source?.account;
  return purchaseId !== undefined && typeof requestId === "string" && requestId !== "" && typeof account === "string"
    ? JSON.stringify([account.toLowerCase(), purchaseId, requestId])
    : undefined;
}

/** Drops the entries older than `maxAgeMs`; each map is kept in the order its entries were last set. */
function forgetOlderThan(map: Map<string, number>, maxAgeMs: number, now: number): void {
  for (const [key, seen] of map) {
    if (now - seen <= maxAgeMs) break;
    map.delete(key);
  }
}

/**
 * Settles in-process with no gateway, chain or funds. The first `pendingAttempts` attempts at a
 * purchase report it as still settling, as a slow cross-chain settlement does.
 */
export function stubFacilitator(options: { pendingAttempts?: number } = {}): Facilitator {
  const attempts = new Map<string, number>();
  return {
    // Accepts whatever reaches it: in the demo, the merchant's own checks are what refuse a payment.
    async verify(body) {
      return body.paymentRequirements.extra.atumResource ? { isValid: true } : { isValid: false, invalidReason: "missing extra.atumResource" };
    },
    async settle(body) {
      const purchase = purchaseOf(body.paymentPayload.extensions);
      const paymentId = `pay_stub_${createHash("sha256").update(purchase).digest("hex").slice(0, 32)}`;
      const attempt = (attempts.get(purchase) ?? 0) + 1;
      attempts.set(purchase, attempt);
      if (attempt <= (options.pendingAttempts ?? 0)) {
        return {
          success: false,
          transaction: "",
          network: SOURCE_NETWORK,
          errorReason: SETTLEMENT_PENDING,
          errorMessage: "the payment was accepted and is still settling",
          extensions: { atum: { paymentId, state: "pending" } },
        };
      }
      // Shaped like Atum's answer: a settled payment names its payout on the destination chain.
      return {
        success: true,
        transaction: `0x${"22".repeat(32)}`,
        network: DEST_NETWORK,
        extensions: { atum: { paymentId, state: "completed" } },
      };
    },
  };
}

const DATASET = {
  status: "fulfilled",
  dataset: { id: "ds_fx_rates_2026q4", title: "Stablecoin FX rates, Q4 2026", rows: 92_160, format: "text/csv" },
};

export interface MerchantOptions {
  contracts: CorridorContracts;
  /** Where the merchant is paid on the destination chain. */
  destAddress: string;
  facilitator: Facilitator;
  directory: AgentDirectory;
  /** The presentation domain the merchant expects, the same one Atum's environment checks. */
  domain: string;
  /** Answer the agent's corridor lookup itself. Only a stub run does: a real payer asks Atum. */
  serveStubDefaults?: boolean;
  /** Called with the checks run on each paid request. */
  onChecked?: (results: CheckResult[]) => void;
}

export interface RunningMerchant {
  url: string;
  /** How many times the merchant has called the facilitator. */
  readonly calls: { verify: number; settle: number };
  close(): Promise<void>;
}

/** The body of a refusal: the check that failed and why. */
export interface Refusal {
  check: CheckName;
  reason: string;
}

export async function startMerchant(options: MerchantOptions): Promise<RunningMerchant> {
  const { contracts, facilitator, directory, domain } = options;
  const calls = { verify: 0, settle: 0 };
  // Request hashes already sent to Atum, with when. Past MAX_PROOF_AGE_MS a replay fails bound-to-payment anyway.
  const presented = new Map<string, number>();
  // Purchases Atum answered with a payment, with Atum's first answer. Their re-attempts collect what was paid for.
  const atAtum = new Map<string, number>();
  const app = express();

  if (options.serveStubDefaults) {
    app.get("/v1/defaults", (req: Request, res: Response) => {
      const chainId = String(req.query.chain_id);
      const tokens = stubTokens(chainId);
      if (!tokens) {
        res.status(404).json({ error: "this stub serves only its own corridor's chains" });
        return;
      }
      res.json({
        chain_id: chainId,
        escrow_contract: contracts.escrow,
        quote_selector: contracts.reserver,
        fulfillment_proxy: contracts.fulfillmentProxy,
        fulfillment_verifier: { account: contracts.releaser, endpoint: contracts.fulfillmentVerifierEndpoint },
        tokens,
      });
    });
  }

  const offer: Offer = {
    scheme: "atum-escrow",
    network: SOURCE_NETWORK,
    asset: SOURCE_ASSET,
    payTo: contracts.escrow,
    amount: SOURCE_MAX_AMOUNT,
    maxTimeoutSeconds: 60,
    extra: {
      atum: {
        destination: { network: DEST_NETWORK, asset: DEST_ASSET, address: options.destAddress },
        fulfillmentAmount: FULFILLMENT_AMOUNT,
        escrow: contracts.escrow,
        fulfillmentProxy: contracts.fulfillmentProxy,
        reserver: contracts.reserver,
        releaser: contracts.releaser,
        fulfillmentVerifierEndpoint: contracts.fulfillmentVerifierEndpoint,
        quoteDeadlineSeconds: QUOTE_DEADLINE_SECONDS,
        fulfillmentDeadlineSeconds: FULFILLMENT_DEADLINE_SECONDS,
      },
      atumResource: `GET ${DATASET_PATH}`,
    },
  };

  // Every paid request runs signature checks, so one client must not be able to make the merchant do unbounded work.
  const limiter = rateLimit({
    windowMs: 60_000,
    limit: RATE_LIMIT_PER_MINUTE,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: { error: "too many requests" },
  });

  app.get(DATASET_PATH, limiter, async (req: Request, res: Response) => {
    const challenge = (error?: string) => ({
      x402Version: 2,
      resource: { url: `${req.protocol}://${req.get("host")}${req.originalUrl}`, description: "Stablecoin FX rates dataset" },
      accepts: [offer],
      extensions: { [PAYMENT_IDENTIFIER]: { info: { required: true } } },
      ...(error !== undefined ? { error } : {}),
    });
    const askToPay = (error?: string) => {
      const body = challenge(error);
      res.status(402).set(HEADER_PAYMENT_REQUIRED, encodeHeader(body)).json(body);
    };

    const header = req.get("payment-signature");
    if (!header) return askToPay();

    let paymentPayload: PaymentPayload;
    try {
      paymentPayload = JSON.parse(Buffer.from(header, "base64").toString("utf8")) as PaymentPayload;
    } catch {
      res.status(400).json({ error: "PAYMENT-SIGNATURE is not base64-encoded JSON" });
      return;
    }
    const paymentRequest = paymentPayload?.payload?.paymentRequest;
    if (typeof paymentRequest !== "object" || paymentRequest === null) {
      res.status(400).json({ error: "the payment carries no payment request" });
      return;
    }

    // Before any money moves: every check must pass, or the payment never reaches Atum. A purchase
    // Atum already took passed them then; its re-attempt only has to come from the same wallet.
    const purchaseKey = purchaseKeyOf(paymentPayload, paymentRequest as PresentedPaymentRequest);
    forgetOlderThan(atAtum, PURCHASE_MEMORY_MS, Date.now());
    const results = await runChecks({
      paymentRequest: paymentRequest as PresentedPaymentRequest,
      agentSignature: decodeAgentSignature(req.get(AGENT_SIGNATURE_HEADER)),
      now: new Date(),
      domain,
      directory,
      ...(purchaseKey !== undefined && atAtum.has(purchaseKey) ? { only: ["bound-to-payment"] as const } : {}),
    });
    options.onChecked?.(results);
    const failed = results.find((result) => !result.ok);
    if (failed) {
      const refusal: Refusal = { check: failed.check, reason: failed.reason ?? "" };
      res.status(403).json(refusal);
      return;
    }

    // A copy of a payment that already reached Atum is not served again; an honest re-attempt is a new payment request.
    const requestHash = await computeRequestHash(paymentRequest as unknown as DeclarationRequest);
    const at = Date.now();
    forgetOlderThan(presented, MAX_PROOF_AGE_MS, at);
    if (presented.has(requestHash)) {
      res.status(409).json({ error: "this payment was already presented" });
      return;
    }
    presented.set(requestHash, at);

    const body: FacilitatorRequest = { x402Version: 2, paymentPayload, paymentRequirements: offer };
    let verified: VerifyResponse;
    try {
      calls.verify++;
      verified = await facilitator.verify(body);
    } catch (err) {
      console.error(`facilitator /verify failed: ${String(err)}`);
      res.status(502).json({ error: "facilitator /verify unreachable" });
      return;
    }
    if (!verified.isValid) return askToPay(verified.invalidReason ?? "the payment is not valid");

    let settled: SettleResponse;
    try {
      calls.settle++;
      settled = await facilitator.settle(body);
    } catch (err) {
      console.error(`facilitator /settle failed: ${String(err)}`);
      res.status(502).json({ error: "facilitator /settle unreachable" });
      return;
    }
    // Counted from the first answer, never renewed, so a revoked key cannot keep collecting by re-attempting.
    if (purchaseKey !== undefined && settled.extensions?.atum?.paymentId && !atAtum.has(purchaseKey)) {
      atAtum.set(purchaseKey, Date.now());
    }
    // Set on every settle answer: the payer reads it to decide whether to re-attempt.
    res.setHeader(HEADER_PAYMENT_RESPONSE, encodeHeader(settled));
    if (!settled.success) return askToPay(settled.errorMessage ?? settled.errorReason ?? "not settled");
    res.json(DATASET);
  });

  const server = app.listen(0);
  await new Promise<void>((resolve, reject) => server.once("listening", resolve).once("error", reject));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://localhost:${port}`,
    calls,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
