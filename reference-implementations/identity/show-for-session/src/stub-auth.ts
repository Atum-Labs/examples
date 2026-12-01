/*
 * Copyright (c) 2026 Atum Labs, Inc.
 * SPDX-License-Identifier: MIT
 */

// An in-process stand-in for the Atum authorization service, for a stub run with
// npm run token: it needs no credential, no network and no keys.
//
// It checks a presentation the way the real service does: it must answer a nonce this service
// issued, unused, for this environment, and carry an unexpired Known to Atum credential about the
// holder from an issuer on the trust list. It refuses with the code the real service uses for the
// first rule broken. Unlike the real service it does not verify signatures (see checks.ts), and it
// reports every check it made, which the real service keeps to its logs.

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { KNOWN_TO_ATUM, checkCredentials, checkEnvironment, type Check, type CredentialCheckId } from "./checks.js";

const TOKEN_EXCHANGE_GRANT = "urn:ietf:params:oauth:grant-type:token-exchange";
const PRESENTATION_TOKEN_TYPE = "urn:atum:params:oauth:token-type:ldp_vp";
const ACCESS_TOKEN_TYPE = "urn:ietf:params:oauth:token-type:access_token";
export const STUB_TOKEN_LIFETIME_SECONDS = 3600;

export type CheckId = "this-session" | "signed-to-log-in" | "this-environment" | CredentialCheckId;

// The refusal for each broken rule, in the order the real service checks them.
const REFUSALS: Array<[CheckId, number, string]> = [
  ["this-session", 401, "CHALLENGE_EXPIRED"],
  ["this-environment", 401, "INVALID_PRESENTATION"],
  ["signed-to-log-in", 401, "INVALID_PRESENTATION"],
  ["issuer-trusted", 403, "CREDENTIAL_UNTRUSTED"],
  ["credential-type", 403, "CREDENTIAL_MISSING"],
  ["credential-about-holder", 403, "CREDENTIAL_MISSING"],
  ["not-expired", 403, "CREDENTIAL_MISSING"],
];

export interface StubAuthOptions {
  /** Issuers this stub environment trusts. */
  trustedIssuers: string[];
  /** Refuse every token exchange as unavailable, to show a payment going ahead without a session. */
  refuse?: boolean;
}

export interface Verification {
  checks: Check<CheckId>[];
  passed: boolean;
  /** The refusal code sent, when the session was refused. */
  refusal?: string;
}

export interface StubAuth {
  /** Base URL of the authorization service. */
  url: string;
  /** The environment this service serves, which a presentation must name. */
  domain: string;
  /** Nonces issued so far, one per session requested. */
  noncesIssued: number;
  /** Tokens issued so far. */
  tokensIssued: string[];
  /** What the service found on each token exchange, in order. */
  verifications: () => Verification[];
  close(): Promise<void>;
}

interface Presentation {
  holder?: string;
  verifiableCredential?: unknown[];
  proof?: { challenge?: string; domain?: string; proofPurpose?: string };
}

export async function startStubAuth(options: StubAuthOptions): Promise<StubAuth> {
  const outstanding = new Set<string>();
  const spent = new Set<string>();
  const verifications: Verification[] = [];
  let domain = "";

  const stub: StubAuth = {
    url: "",
    domain: "",
    noncesIssued: 0,
    tokensIssued: [],
    verifications: () => verifications.slice(),
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://stub");

      if (req.method === "POST" && url.pathname === "/v1/auth/nonce") {
        const nonce = randomBytes(32).toString("base64url");
        outstanding.add(nonce);
        stub.noncesIssued += 1;
        send(res, 200, { nonce, expected_domain: domain, expires_in: 300 }, { "Cache-Control": "no-store" });
        return;
      }

      if (req.method === "POST" && url.pathname === "/v1/auth/token") {
        const form = new URLSearchParams(await readBody(req));
        if (
          form.get("grant_type") !== TOKEN_EXCHANGE_GRANT ||
          form.get("subject_token_type") !== PRESENTATION_TOKEN_TYPE
        ) {
          return refuse(res, 400, "INVALID_REQUEST", "Not a token exchange of a presentation.");
        }
        const presentation = (JSON.parse(form.get("subject_token") ?? "null") ?? {}) as Presentation;
        const challenge = presentation.proof?.challenge ?? "";
        // Taken whether or not the rest holds, as the real service does: a refused presentation
        // spends its nonce, so a retry needs a new one.
        const unused = outstanding.delete(challenge);
        const replayed = !unused && spent.has(challenge);
        spent.add(challenge);

        const checks = checkSession(presentation, { unused, replayed, domain, trustedIssuers: options.trustedIssuers });
        const failed = REFUSALS.find(([id]) => checks.some((c) => c.id === id && !c.passed));
        if (failed) {
          const [id, status, code] = failed;
          const refusal = id === "this-session" && replayed ? "CHALLENGE_REPLAYED" : code;
          verifications.push({ checks, passed: false, refusal });
          const check = checks.find((c) => c.id === id);
          return refuse(res, status, refusal, `Failed check: ${check?.label}.`);
        }
        verifications.push({ checks, passed: true });

        if (options.refuse) {
          return refuse(res, 503, "SERVICE_UNAVAILABLE", "The stub was started to refuse every session.");
        }
        const accessToken = `stub.${randomBytes(24).toString("base64url")}`;
        stub.tokensIssued.push(accessToken);
        // A proof binds the token to the client's key, as the real service does where it binds
        // tokens. The stub checks that one was sent for this exchange's nonce, not its signature.
        const proof = req.headers.dpop;
        const bound = typeof proof === "string" && proofNonce(proof) === challenge;
        send(
          res,
          200,
          {
            access_token: accessToken,
            issued_token_type: ACCESS_TOKEN_TYPE,
            token_type: bound ? "DPoP" : "Bearer",
            expires_in: STUB_TOKEN_LIFETIME_SECONDS,
          },
          { "Cache-Control": "no-store", Pragma: "no-cache" },
        );
        return;
      }

      refuse(res, 404, "NOT_FOUND", "The requested resource was not found.");
    } catch {
      refuse(res, 400, "INVALID_REQUEST", "The stub could not read the request.");
    }
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  stub.url = `http://127.0.0.1:${port}`;
  // A did:web names the environment, with the port percent-encoded, as the real service's does.
  domain = `did:web:127.0.0.1%3A${port}`;
  stub.domain = domain;
  return stub;
}

function checkSession(
  presentation: Presentation,
  context: { unused: boolean; replayed: boolean; domain: string; trustedIssuers: string[] },
): Check<CheckId>[] {
  return [
    {
      id: "this-session",
      label: "It answers a nonce this service issued, unused",
      passed: context.unused,
      detail: context.unused ? undefined : context.replayed ? "an earlier session already used it" : "this service never issued it",
    },
    checkEnvironment(presentation.proof?.domain, context.domain),
    {
      id: "signed-to-log-in",
      label: "It was signed to log in",
      passed: presentation.proof?.proofPurpose === "authentication",
      detail: presentation.proof?.proofPurpose === "authentication" ? undefined : `signed for ${presentation.proof?.proofPurpose ?? "(nothing)"}`,
    },
    ...checkCredentials(presentation.verifiableCredential ?? [], presentation.holder ?? "", {
      requiredType: KNOWN_TO_ATUM,
      trustedIssuers: context.trustedIssuers,
    }),
  ];
}

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "Content-Type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

function refuse(res: ServerResponse, status: number, code: string, message: string): void {
  send(res, status, { code, message, domain: "AUTHORIZATION_SERVICE" }, { "Cache-Control": "no-store" });
}

// The nonce claim of a DPoP proof, read without verifying it: the stub only shows the shape.
function proofNonce(proof: string): string | undefined {
  try {
    const claims = JSON.parse(Buffer.from(proof.split(".")[1] ?? "", "base64url").toString("utf8")) as {
      nonce?: unknown;
    };
    return typeof claims.nonce === "string" ? claims.nonce : undefined;
  } catch {
    return undefined;
  }
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => (data += chunk));
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}
