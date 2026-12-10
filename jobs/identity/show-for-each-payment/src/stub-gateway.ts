/*
 * Copyright (c) 2026 Atum Labs, Inc.
 * SPDX-License-Identifier: MIT
 */

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { KNOWN_TO_ATUM, type Check } from "./checks.js";
import { checkPresentation, type CheckId } from "./verify.js";

// In-process Payment Gateway stand-in that checks the presentation on POST /v1/payments the way
// the real gateway does, and applies an enforcement stage to the result. Settlement itself is
// simulated: a payment it accepts completes at once. See pgc-make-payments for the settlement
// side (pending, retries, waiting for the outcome).
//
// Unlike the real gateway, it reports what it found. The real gateway records the result in
// Atum's logs; under audit or permissive enforcement the caller sees the same response whether
// the presentation passed or not.

/**
 * What a gateway does with a failed check:
 * audit records it, permissive records it as a failure, strict rejects the payment.
 */
export type Enforcement = "audit" | "permissive" | "strict";

export const ENFORCEMENT_STAGES: readonly Enforcement[] = ["audit", "permissive", "strict"];

export const STUB_PAYMENT_ID = "pay_stub_0000000000000000";

const STUB_DEFAULTS = {
  quote_selector: "0x0000000000000000000000000000000000000004",
  escrow_contract: "0x0000000000000000000000000000000000000001",
  fulfillment_proxy: "0x0000000000000000000000000000000000000003",
  fulfillment_verifier: {
    account: "0x0000000000000000000000000000000000000005",
    endpoint: "http://127.0.0.1/veri-fill",
  },
};

export interface StubGatewayOptions {
  enforcement?: Enforcement;
  /** Issuers this stub environment trusts. */
  trustedIssuers: string[];
}

export interface Verification {
  checks: Check<CheckId>[];
  passed: boolean;
  /** Whether the payment went ahead. */
  accepted: boolean;
}

export interface StubGateway {
  url: string;
  /** The environment this gateway serves, which a presentation must name. */
  domain: string;
  enforcement: Enforcement;
  /** What the gateway found on each POST /v1/payments, in order. */
  verifications: () => Verification[];
  close: () => Promise<void>;
}

export async function startStubGateway(options: StubGatewayOptions): Promise<StubGateway> {
  const enforcement = options.enforcement ?? "audit";
  const verifications: Verification[] = [];
  let domain = "";
  let accepted = false;

  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const method = req.method ?? "GET";

      if (method === "GET" && url.pathname === "/v1/defaults") {
        send(res, 200, { chain_id: url.searchParams.get("chain_id") ?? "eip155:84532", ...STUB_DEFAULTS });
        return;
      }

      if (method === "POST" && url.pathname === "/v1/payments") {
        const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
        const checks = await checkPresentation(body, {
          domain,
          trustedIssuers: options.trustedIssuers,
          requiredType: KNOWN_TO_ATUM,
        });
        const passed = checks.every((check) => check.passed);
        const goesAhead = passed || enforcement !== "strict";
        verifications.push({ checks, passed, accepted: goesAhead });

        if (!goesAhead) {
          const failed = checks.find((check) => !check.passed);
          send(res, 401, {
            code: "UNAUTHENTICATED",
            message: `payment request VP envelope verification failed: ${failed?.label ?? "presentation"}`,
          });
          return;
        }
        accepted = true;
        send(res, 200, {
          payment_id: STUB_PAYMENT_ID,
          status: "completed",
          idempotent_replay: false,
          quote_id: "quote_stub",
        });
        return;
      }

      const statusMatch = url.pathname.match(/^\/v1\/payments\/([^/]+)\/status$/);
      if (method === "GET" && statusMatch && accepted) {
        send(res, 200, { payment_id: decodeURIComponent(statusMatch[1]), status: "completed" });
        return;
      }

      send(res, 404, { code: "NOT_FOUND", message: `stub gateway serves no ${method} ${url.pathname}` });
    })().catch((err: unknown) => {
      send(res, 500, { code: "INTERNAL_ERROR", message: (err as Error).message });
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  // A did:web names the environment, with the port percent-encoded.
  domain = `did:web:127.0.0.1%3A${port}`;

  return {
    url: `http://127.0.0.1:${port}`,
    domain,
    enforcement,
    verifications: () => verifications.slice(),
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}
