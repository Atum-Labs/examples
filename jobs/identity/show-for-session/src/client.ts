/*
 * Copyright (c) 2026 Atum Labs, Inc.
 * SPDX-License-Identifier: MIT
 */

import "dotenv/config";
import { readFileSync } from "node:fs";
import { ethers } from "ethers";
import { PaymentGatewayClient, defaultGateway } from "@atumlabs/payment-gateway-client";
import {
  SessionTokenError,
  createSessionTokenSource,
  requestSessionToken,
  signerFromEthersWallet,
  type SessionFetch,
} from "@atumlabs/payment-gateway-client/signing";
import { KNOWN_TO_ATUM, checkCredentials, printChecks } from "./checks.js";
import { startStubAuth, type Verification } from "./stub-auth.js";
import { startStubGateway } from "./stub-gateway.js";
import { STUB_ATUM_ISSUER, STUB_UNTRUSTED_ISSUER, issueKnownToAtum } from "./stub-issuer.js";
import { banner, detail, line, style, successBanner } from "./display.js";

// Each one breaks one rule a session checks, so a run shows what that rule protects against.
// The names are the ones show-for-each-payment uses for the same rules; wrong-purpose is a
// session's own.
const TAMPERS = {
  env: "the presentation names a different environment",
  replay: "the presentation was made for an earlier session",
  "wrong-purpose": "the presentation was signed for something other than logging in",
  "wrong-wallet": "the credential is about a different wallet",
  "untrusted-issuer": "the credential comes from an issuer this environment does not trust",
  expired: "the credential has expired",
  "wrong-type": "the credential is not a Known to Atum credential",
  missing: "no credential is presented",
} as const;
type Tamper = keyof typeof TAMPERS;

const USE_STUB_AUTH = (process.env.USE_STUB_AUTH ?? "true") !== "false";
const TAMPER = (process.env.TAMPER || undefined) as Tamper | undefined;

const { PRIVATE_KEY, CREDENTIAL_FILE, AUTH_URL = "https://auth.production-testnet.atum.xyz", GATEWAY_URL } = process.env;

// The stub's credential names this chain. A real credential names the chain Atum issued it for.
const STUB_CHAIN = "eip155:84532";

// A real session needs the wallet a Known to Atum credential was issued to, and that credential.
// Neither can be generated here: the credential comes from Atum's onboarding, and a throwaway
// wallet is one no credential names.
if (!USE_STUB_AUTH && (!PRIVATE_KEY || !CREDENTIAL_FILE)) {
  console.error(
    "Error: PRIVATE_KEY and CREDENTIAL_FILE are required in .env when USE_STUB_AUTH=false: the wallet " +
      "your Known to Atum credential is issued to, and the credential itself.",
  );
  process.exit(1);
}
if (TAMPER !== undefined && !(TAMPER in TAMPERS)) {
  console.error(`Error: TAMPER must be one of ${Object.keys(TAMPERS).join(", ")}; got "${TAMPER}".`);
  process.exit(1);
}
if (TAMPER && !USE_STUB_AUTH) {
  console.error("Error: TAMPER runs against the stub only. Unset it for a real session.");
  process.exit(1);
}

const wallet = PRIVATE_KEY ? new ethers.Wallet(PRIVATE_KEY) : ethers.Wallet.createRandom();
const stubAuth = USE_STUB_AUTH
  ? await startStubAuth({ trustedIssuers: [STUB_ATUM_ISSUER], refuse: process.env.STUB_AUTH_REFUSE === "true" })
  : undefined;
const stubGateway = USE_STUB_AUTH ? await startStubGateway() : undefined;
const authUrl = stubAuth?.url ?? AUTH_URL;
// Comes from the published client so a host change is not a second literal here.
const gatewayUrl = stubGateway?.url ?? (GATEWAY_URL || defaultGateway);
const credentials = stubAuth ? stubCredentials() : [JSON.parse(readFileSync(CREDENTIAL_FILE as string, "utf8")) as unknown];
const signer = signerFromEthersWallet(wallet);

banner("Show your credential for a session", USE_STUB_AUTH ? "stub" : new URL(authUrl).host);
line("👛", `Holder   ${wallet.address}`);
if (TAMPER) line("🧪", style.yellow(`TAMPER=${TAMPER}: ${TAMPERS[TAMPER]}`));

async function main(): Promise<void> {
  if (!stubAuth) {
    // A real refusal names a code, not the check that failed, so catch what can be caught here.
    line("🪪", "Your credential, checked here before anything is sent");
    const ok = printChecks(checkCredentials(credentials, holderFor(credentials), { requiredType: KNOWN_TO_ATUM }));
    if (!ok) {
      console.error("\nFix the credential first: the authorization service would refuse this session.");
      process.exitCode = 1;
      return;
    }
  }

  const before = stubAuth?.verifications().length ?? 0;
  // Fetches a nonce, signs a presentation of the credential that answers it, and exchanges the
  // presentation for a token bound to a key this source holds. It renews the token in the
  // background before it expires: there is no refresh, so a renewal is a new session.
  const session = createSessionTokenSource({ authUrl, credentials, signer, fetch: await tamperedFetch() });
  const established = Boolean(await session.token());
  const verification = stubAuth?.verifications().slice(before).at(-1);
  if (verification) report(verification);

  if (!established) {
    refused(session.lastError, verification);
    process.exitCode = 1;
    return;
  }

  const token = session.current!;
  const bound = token.tokenType === "DPoP";
  line(
    "🔑",
    `Session token, valid for ${Math.round(token.expiresIn / 60)} minutes (until ${token.expiresAt.toISOString()})`,
  );
  detail(
    bound
      ? "bound to a key this process holds: a copy of the token is no use without it"
      : "a bearer token: anyone holding it is treated as this wallet until it expires",
  );
  // Shortened rather than printed: treat it as a secret, and its contents as opaque.
  detail(style.dim(`${token.accessToken.slice(0, 10)}…`));

  // The client asks the session for headers on every call: the token, and for a key-bound token a
  // fresh proof naming that call's method and URL.
  const gateway = new PaymentGatewayClient({ BASE: gatewayUrl, session });
  await gateway.chainDefaults.getDefaults({ chainId: "eip155:84532" });
  await gateway.chainDefaults.getDefaults({ chainId: "eip155:42431" });
  line("📡", "Two gateway calls, each carrying the session");

  if (stubGateway) {
    const calls = stubGateway.calls();
    for (const { call, authorization, dpop } of calls) {
      const scheme = authorization?.split(" ")[0] ?? "none";
      detail(`${call}  Authorization: ${scheme}${dpop ? `, proof ${dpop.slice(-8)}` : ""}`);
    }
    const proofs = new Set(calls.map((c) => c.dpop).filter(Boolean));
    if (proofs.size === calls.length) detail(style.dim("a new proof on every call, so a captured one cannot be replayed"));
  }

  successBanner("Session established.");
}

/** The stub credential for this run: Known to Atum, about this wallet, unless TAMPER breaks it. */
function stubCredentials(): unknown[] {
  if (TAMPER === "missing") return [];
  const subject = TAMPER === "wrong-wallet" ? ethers.Wallet.createRandom().address : wallet.address;
  return [
    issueKnownToAtum(STUB_CHAIN, subject, {
      issuer: TAMPER === "untrusted-issuer" ? STUB_UNTRUSTED_ISSUER : STUB_ATUM_ISSUER,
      expiresAt: TAMPER === "expired" ? new Date(Date.now() - 60_000) : undefined,
      type: TAMPER === "wrong-type" ? "SomeOtherCredential" : undefined,
    }),
  ];
}

/** The holder a presentation of these credentials claims: this wallet, on the chain they name. */
function holderFor(creds: readonly unknown[]): string {
  const subject = (creds[0] as { credentialSubject?: { id?: string } } | undefined)?.credentialSubject?.id ?? "";
  const chain = subject.split(":").slice(2, 4).join(":") || STUB_CHAIN;
  return `did:pkh:${chain}:${wallet.address.toLowerCase()}`;
}

/**
 * For TAMPER=env, replay and wrong-purpose, the exchange is altered on the wire; every other case
 * is a credential the client presents as is.
 */
async function tamperedFetch(): Promise<SessionFetch | undefined> {
  if (TAMPER === "wrong-purpose") {
    // The real service would also find the signature no longer matches; the stub does not verify it.
    return async (url, init) => {
      if (!url.endsWith("/v1/auth/token")) return fetch(url, init);
      const form = new URLSearchParams(init.body);
      const presentation = JSON.parse(form.get("subject_token") ?? "{}") as { proof?: Record<string, unknown> };
      presentation.proof = { ...presentation.proof, proofPurpose: "assertionMethod" };
      form.set("subject_token", JSON.stringify(presentation));
      return fetch(url, { ...init, body: form.toString() });
    };
  }
  if (TAMPER === "env") {
    // The client signs for whatever environment the nonce names, so name another one.
    return async (url, init) => {
      const response = await fetch(url, init);
      if (!url.endsWith("/v1/auth/nonce")) return response;
      const body = JSON.parse(await response.text()) as Record<string, unknown>;
      return answer(response, { ...body, expected_domain: "did:web:another-environment.stub.invalid" });
    };
  }
  if (TAMPER === "replay") {
    // A valid presentation, captured from an earlier session by the same holder, sent again.
    let captured: string | undefined;
    await requestSessionToken({
      authUrl,
      credentials,
      signer,
      fetch: async (url, init) => {
        if (url.endsWith("/v1/auth/token")) captured = new URLSearchParams(init.body).get("subject_token") ?? undefined;
        return fetch(url, init);
      },
    });
    return async (url, init) => {
      if (!url.endsWith("/v1/auth/token") || !captured) return fetch(url, init);
      const form = new URLSearchParams(init.body);
      form.set("subject_token", captured);
      return fetch(url, { ...init, body: form.toString() });
    };
  }
  return undefined;
}

function answer(response: Response, body: unknown): Awaited<ReturnType<SessionFetch>> {
  const text = JSON.stringify(body);
  return { ok: response.ok, status: response.status, headers: response.headers, text: async () => text };
}

function report(verification: Verification): void {
  line("🔍", "What the authorization service checked");
  printChecks(verification.checks);
  line(
    "⚖️",
    verification.passed
      ? "Every check passed, so the service issues a token."
      : `A check failed, so the service refuses with ${verification.refusal}. A session is always enforced: there is no audit stage.`,
  );
  detail(
    style.dim("Not checked by the stub: the presentation's own signature, and the issuer's signature on Known to Atum."),
  );
}

function refused(error: unknown, verification: Verification | undefined): void {
  if (error instanceof SessionTokenError) {
    console.error(`\nThe session was refused: ${error.status} ${error.code ?? ""}`.trimEnd());
    console.error(`  ${error.message}`);
    if (error.retryAfterSeconds !== undefined) {
      console.error(`  Try again in ${error.retryAfterSeconds}s. A retry starts a new session with a fresh nonce.`);
    }
    if (!stubAuth) console.error("  The service names the code only; the checks above are the ones that can be made here.");
  } else if (stubAuth && !verification) {
    console.error(`\nThe client refused before anything was sent: ${(error as Error | undefined)?.message}`);
  } else {
    console.error(`\nNo session: ${(error as Error | undefined)?.message ?? "the authorization service did not answer"}`);
  }
  console.error("  Gateway calls would go without a token, as an anonymous caller. A payment still works.");
}

try {
  await main();
} finally {
  await stubAuth?.close();
  await stubGateway?.close();
}
