/*
 * Copyright (c) 2026 Atum Labs, Inc.
 * SPDX-License-Identifier: MIT
 */

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Wallet, TypedDataEncoder, getAddress, hexlify, randomBytes, verifyTypedData } from "ethers";
import { verifyPaymentRequestJSON } from "@atumlabs/payment-gateway-client/signing";
import type { AcceptEntry } from "./entry.js";
import type { MerchantChain } from "./chain.js";

// A stub run's whole world on one loopback server, so `npm run pay` shows the full flow
// with no gateway, merchant, chain, funds or keys:
//
//   /paid         a standard x402 merchant: answers 402 with one `exact` offer, and serves
//                 the resource once a payment's transfer checks out. It knows nothing of Atum.
//   /v1/...       the Atum gateway: chain defaults, payment submit, and payment status. The
//                 status carries a transfer authorization signed by a throwaway settlement operator key.
//
// It checks what can be checked offline (the payer's signed request, the transfer's
// signature, recipient and amount) and nothing that needs a chain. Contract addresses are
// placeholders.

export const STUB_NETWORK = "eip155:84532";
export const STUB_ASSET = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const STUB_TOKEN = { name: "USDC", version: "2" };
const STUB_MERCHANT = "0x000000000000000000000000000000000000bEEF";
const STUB_PAYMENT_ID = `0x${"5a".repeat(32)}`;

const STUB_DEFAULTS = {
  escrow_contract: "0x0000000000000000000000000000000000000001",
  quote_selector: "0x0000000000000000000000000000000000000004",
  fulfillment_proxy: "0x0000000000000000000000000000000000000003",
  fulfillment_verifier: { account: "0x0000000000000000000000000000000000000005", endpoint: "http://127.0.0.1/veri-fill" },
  deposit_request_hash_versions: [1],
};

const TRANSFER_TYPES = {
  TransferWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
};

/** The merchant's one offer, as a stock x402 merchant on Base Sepolia writes it. */
export const STUB_OFFER: AcceptEntry = {
  scheme: "exact",
  network: STUB_NETWORK,
  asset: STUB_ASSET,
  amount: "10000",
  payTo: STUB_MERCHANT,
  maxTimeoutSeconds: 600,
  extra: { ...STUB_TOKEN },
};

/**
 * A failure the stub can play, to reach the client's paths for an answer that isn't clean:
 *
 *   status-503-once        the first status check answers 503
 *   verify-refuses         the merchant facilitator's verify refuses the transfer
 *   merchant-refuses       the merchant answers 402 to a valid payment, leaving the transfer unused
 *   merchant-fails         the merchant uses the transfer, then answers 500
 *   garbled-settle-header  the merchant uses the transfer, but its PAYMENT-RESPONSE doesn't decode
 *   text-resource          the merchant serves its resource as text/plain
 *   body-cut               the merchant uses the transfer and answers 200, then drops the connection mid-body
 *   already-paid           a resumed run: the payment exists, and the merchant already used its transfer
 *   clock-fails            reading the merchant chain's clock fails
 *   used-read-fails        reading whether the transfer was used fails, once it was sent to the merchant
 *   submit-refuses         the submit answers 400 and says the request id is unused
 *   submit-refuses-bare    the submit answers 400 without saying whether the request id is unused
 *   submit-refuses-payment the submit answers 400 naming a payment it created
 *   submit-fails           the submit answers 500, as after recording the payment
 *   submit-hangs           the submit never answers, so the client's submit timeout ends it
 *   submit-drops           the submit's connection closes without an answer
 *   failed-authorized      the payment ends failed, yet its status carries a transfer authorization
 */
export type StubFault =
  | "status-503-once"
  | "verify-refuses"
  | "merchant-refuses"
  | "merchant-fails"
  | "garbled-settle-header"
  | "text-resource"
  | "body-cut"
  | "already-paid"
  | "clock-fails"
  | "used-read-fails"
  | "submit-refuses"
  | "submit-refuses-bare"
  | "submit-refuses-payment"
  | "submit-fails"
  | "submit-hangs"
  | "submit-drops"
  | "failed-authorized";

export interface StubOptions {
  /** The merchant's offer. Default: STUB_OFFER. */
  offer?: AcceptEntry;
  /** Status checks that report `pending` before the authorization appears. Default: 1. */
  pendingChecks?: number;
  /** Never authorize: the payment ends with this status. `refund_available` is when no settlement operator can deliver. */
  endStatus?: "refund_available" | "refunding" | "refunded" | "failed";
  faults?: StubFault[];
}

/** The stub's options from a stub run's environment. */
export function stubOptionsFromEnv(env: NodeJS.ProcessEnv): StubOptions {
  const endStatus = env.STUB_END_STATUS || (env.STUB_NEVER_AUTHORIZE === "true" ? "refund_available" : undefined);
  return {
    pendingChecks: Number(env.STUB_PENDING_ATTEMPTS ?? 1),
    endStatus: endStatus as StubOptions["endStatus"],
    faults: (env.STUB_FAULTS ?? "").split(",").map((f) => f.trim()).filter(Boolean) as StubFault[],
  };
}

export interface Stub {
  url: string;
  merchantUrl: string;
  chain: MerchantChain;
  /** The request_id of each submitted payment, in order. */
  submitted: () => string[];
  /** How many payments the merchant accepted. */
  merchantPaid: () => number;
  close: () => Promise<void>;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

const encode = (value: unknown) => Buffer.from(JSON.stringify(value), "utf8").toString("base64");
const decode = (value: string) => JSON.parse(Buffer.from(value, "base64").toString("utf8"));

export async function startStub(options: StubOptions = {}): Promise<Stub> {
  const offer = options.offer ?? STUB_OFFER;
  const pendingChecks = options.pendingChecks ?? 1;
  const faults = new Set(options.faults ?? []);
  const operator = Wallet.createRandom();
  const usedNonces = new Set<string>();
  const submitted: string[] = [];
  type StubPayment = { requestId: string; checks: number; deadline: number; to: string; value: string; paid: boolean; fa?: Awaited<ReturnType<typeof transferAuthorization>> };
  const payments = new Map<string, StubPayment>();
  let merchantPaid = 0;
  let paymentSent = false;
  let statusFailures = faults.has("status-503-once") ? 1 : 0;
  let baseUrl = "";

  /** The payment's one transfer authorization: the gateway hands back the same one on every status. */
  async function authorizationOf(payment: StubPayment) {
    payment.fa ??= await transferAuthorization(payment);
    return payment.fa;
  }

  async function transferAuthorization(payment: { deadline: number; to: string; value: string }) {
    const domain = { ...STUB_TOKEN, chainId: Number(STUB_NETWORK.split(":")[1]), verifyingContract: getAddress(STUB_ASSET) };
    const message = {
      from: operator.address,
      to: getAddress(payment.to),
      value: payment.value,
      validAfter: "0",
      validBefore: String(payment.deadline),
      nonce: hexlify(randomBytes(32)),
    };
    return {
      version: "1.0",
      scheme: "EIP-3009",
      authorization: {
        message: TypedDataEncoder.hash(domain, TRANSFER_TYPES, message),
        message_prehash: JSON.stringify({ domain, types: TRANSFER_TYPES, primaryType: "TransferWithAuthorization", message }),
        signature: await operator.signTypedData(domain, TRANSFER_TYPES, message),
      },
      fulfillment_quote_json: "{}",
      evidence: { transaction_id: `0x${"ab".repeat(32)}`, log_index: 0 },
    };
  }

  async function merchant(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const paymentRequired = {
      x402Version: 2,
      resource: { url: `${baseUrl}/paid`, description: "Example premium resource", mimeType: "application/json" },
      accepts: [offer],
    };
    const header = req.headers["payment-signature"];
    if (typeof header !== "string") {
      res.writeHead(402, { "content-type": "application/json", "PAYMENT-REQUIRED": encode(paymentRequired) });
      res.end(JSON.stringify({}));
      return;
    }
    const refuse = (reason: string) => {
      res.writeHead(402, { "content-type": "application/json", "PAYMENT-REQUIRED": encode({ ...paymentRequired, error: reason }) });
      res.end(JSON.stringify({ error: reason }));
    };
    paymentSent = true;
    const payment = decode(header) as { accepted: AcceptEntry; payload: { signature: string; authorization: Record<string, string> } };
    if (JSON.stringify(payment.accepted) !== JSON.stringify(offer)) return refuse("accepted does not match the offer");
    const { authorization, signature } = payment.payload;
    const domain = { name: String(offer.extra?.name), version: String(offer.extra?.version), chainId: Number(offer.network.split(":")[1]), verifyingContract: offer.asset };
    if (getAddress(verifyTypedData(domain, TRANSFER_TYPES, authorization, signature)) !== getAddress(authorization.from)) {
      return refuse("invalid_exact_evm_payload_signature");
    }
    if (getAddress(authorization.to) !== getAddress(offer.payTo)) return refuse("invalid_exact_evm_payload_recipient_mismatch");
    if (authorization.value !== offer.amount) return refuse("invalid_exact_evm_payload_authorization_value");
    if (usedNonces.has(authorization.nonce)) return refuse("invalid_exact_evm_payload_authorization_nonce_used");
    if (faults.has("merchant-refuses")) return refuse("the merchant's handler declined");
    usedNonces.add(authorization.nonce);
    merchantPaid += 1;
    for (const p of payments.values()) if (getAddress(p.to) === getAddress(authorization.to)) p.paid = true;
    if (faults.has("merchant-fails")) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "the merchant's handler failed" }));
      return;
    }
    const settle = faults.has("garbled-settle-header")
      ? "not-a-settle-response"
      : encode({ success: true, transaction: `0x${"22".repeat(32)}`, network: offer.network, payer: authorization.from });
    if (faults.has("body-cut")) {
      res.writeHead(200, { "content-type": "application/json", "content-length": "1000", "PAYMENT-RESPONSE": settle });
      res.write('{"status":"fulfi');
      setTimeout(() => res.socket?.destroy(), 50);
      return;
    }
    if (faults.has("text-resource")) {
      res.writeHead(200, { "content-type": "text/plain", "PAYMENT-RESPONSE": settle });
      res.end("Payment received. Report delivered as text.");
      return;
    }
    res.writeHead(200, { "content-type": "application/json", "PAYMENT-RESPONSE": settle });
    res.end(JSON.stringify({ status: "fulfilled", message: "Payment received. Report delivered.", report: { id: "rpt_acme_q3_2026", pages: 14 } }));
  }

  async function gateway(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.method === "GET" && url.pathname === "/v1/defaults") {
      return send(200, { chain_id: url.searchParams.get("chain_id"), ...STUB_DEFAULTS });
    }
    if (req.method === "POST" && url.pathname === "/v1/payments") {
      const raw = await readBody(req);
      try {
        verifyPaymentRequestJSON(raw);
      } catch (err) {
        return send(400, { code: "INVALID_SIGNATURE", message: (err as Error).message });
      }
      const body = JSON.parse(raw) as { request_id: string; fulfillment_deadline: string; fulfillment_amount: string; destination: { account: string }[] };
      submitted.push(body.request_id);
      const refusal = { code: "INVALID_REQUEST", message: "the stub refuses this payment" };
      if (faults.has("submit-refuses")) return send(400, { ...refusal, request_id_reusable: true });
      if (faults.has("submit-refuses-bare")) return send(400, refusal);
      if (faults.has("submit-refuses-payment")) return send(400, { ...refusal, payment_id: STUB_PAYMENT_ID, request_id_reusable: false });
      if (faults.has("submit-fails")) return send(500, { code: "INTERNAL_ERROR", message: "the stub failed after recording the payment" });
      if (faults.has("submit-hangs")) return;
      if (faults.has("submit-drops")) return void req.socket.destroy();
      const existing = [...payments.entries()].find(([, p]) => p.requestId === body.request_id);
      if (existing) return send(200, { payment_id: existing[0], status: "pending", idempotent_replay: true });
      const payment: StubPayment = {
        requestId: body.request_id,
        checks: 0,
        deadline: Math.floor(Date.parse(body.fulfillment_deadline) / 1000),
        to: body.destination[0].account,
        value: body.fulfillment_amount,
        paid: false,
      };
      payments.set(STUB_PAYMENT_ID, payment);
      if (faults.has("already-paid")) {
        // As if an earlier run under this request id was cut off after the merchant used the transfer.
        usedNonces.add(JSON.parse((await authorizationOf(payment)).authorization.message_prehash).message.nonce);
        payment.paid = true;
        return send(200, { payment_id: STUB_PAYMENT_ID, status: "completed", idempotent_replay: true });
      }
      return send(200, { payment_id: STUB_PAYMENT_ID, status: "pending", idempotent_replay: false });
    }
    const status = url.pathname.match(/^\/v1\/payments\/([^/]+)\/status$/);
    if (req.method === "GET" && status) {
      if (statusFailures > 0) {
        statusFailures -= 1;
        return send(503, { code: "SERVICE_UNAVAILABLE", message: "Service Unavailable" });
      }
      const id = decodeURIComponent(status[1]);
      const payment = payments.get(id);
      if (!payment) return send(404, { code: "NOT_FOUND", message: `no payment ${id}` });
      payment.checks += 1;
      const deposit = { transaction_hash: `0x${"11".repeat(32)}`, chain_id: "eip155:421614" };
      if (payment.checks <= pendingChecks && !payment.paid) return send(200, { payment_id: id, status: "pending", transactions: { deposit } });
      if (options.endStatus) return send(200, { payment_id: id, status: options.endStatus, transactions: { deposit } });
      return send(200, {
        payment_id: id,
        status: faults.has("failed-authorized") ? "failed" : payment.paid ? "completed" : "pending",
        transactions: { deposit },
        fulfillment_authorization: await authorizationOf(payment),
      });
    }
    send(404, { code: "NOT_FOUND", message: `stub serves no ${req.method} ${url.pathname}` });
  }

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    (url.pathname === "/paid" ? merchant(req, res) : gateway(req, res, url)).catch((err: unknown) => {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ code: "INTERNAL_ERROR", message: (err as Error).message }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  // No chain in a stub run: the merchant above does the offline part of the verify itself, and
  // this verify answers only what needs the chain, a used nonce.
  const chain: MerchantChain = {
    tokenDomain: async () => ({ ...STUB_TOKEN }),
    now: async () => {
      if (faults.has("clock-fails")) throw new Error("the RPC could not read the latest block");
      return Math.floor(Date.now() / 1000);
    },
    verify: async (payload) => {
      if (faults.has("verify-refuses")) return { isValid: false, invalidReason: "invalid_exact_evm_insufficient_balance" };
      const { nonce } = (payload as { payload: { authorization: { nonce: string } } }).payload.authorization;
      return usedNonces.has(nonce) ? { isValid: false, invalidReason: "invalid_exact_evm_nonce_already_used" } : { isValid: true };
    },
    authorizationUsed: async (_asset, _from, nonce) => {
      if (faults.has("used-read-fails") && paymentSent) throw new Error("the RPC could not read authorizationState");
      return usedNonces.has(nonce);
    },
  };

  return {
    url: baseUrl,
    merchantUrl: `${baseUrl}/paid`,
    chain,
    submitted: () => submitted.slice(),
    merchantPaid: () => merchantPaid,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
