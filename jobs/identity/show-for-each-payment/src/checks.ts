/*
 * Copyright (c) 2026 Atum Labs, Inc.
 * SPDX-License-Identifier: MIT
 */

// The checks every Atum service runs on the credentials in a presentation, whether the
// presentation opens a session or travels with a payment, and how a run prints them. Each
// example adds the checks of its own: the nonce a session answers, the payment a payment's
// presentation names.
//
// Atum judges only its own credential, Known to Atum. Any other credential in the presentation
// is passed through unchecked, for the business that receives the payment to judge.
//
// Not verified here, because the published client exposes no verifier for them: the
// presentation's own signature, and the issuer's signature on Known to Atum. The real services
// verify both.

import { detail, style } from "./display.js";

export const KNOWN_TO_ATUM = "KnownToAtumVerifiableCredential";

export interface Check<Id extends string = string> {
  id: Id;
  /** What is being checked, in plain words. */
  label: string;
  passed: boolean;
  /** Why it failed, or what it found. */
  detail?: string;
}

export type CredentialCheckId = "credential-type" | "credential-about-holder" | "issuer-trusted" | "not-expired";

export interface CredentialExpectations {
  /** The credential type the presentation must carry, and the only one these checks judge. */
  requiredType: string;
  /**
   * The issuers that type is accepted from: Atum's, for Known to Atum. Leave it out where the
   * value is not known, as before a real run: that check is then not made.
   */
  trustedIssuers?: string[];
  now?: Date;
}

interface Credential {
  type?: string[];
  issuer?: string | { id?: string };
  expirationDate?: string;
  credentialSubject?: { id?: string };
}

/** The presentation must name exactly the environment it is sent to. */
export function checkEnvironment(named: string | undefined, expected: string): Check<"this-environment"> {
  return {
    id: "this-environment",
    label: "It names this environment",
    passed: named === expected,
    detail: named === expected ? undefined : `names ${named ?? "(none)"}, this is ${expected}`,
  };
}

/** Checks the required credential a presentation carries for `holder`, the DID that signed it. */
export function checkCredentials(
  credentials: readonly unknown[],
  holder: string,
  expect: CredentialExpectations,
): Check<CredentialCheckId>[] {
  const name = credentialName(expect.requiredType);
  const judged = (credentials as Credential[]).filter((c) => c.type?.includes(expect.requiredType));
  const now = expect.now ?? new Date();

  const checks: Check<CredentialCheckId>[] = [
    { id: "credential-type", label: `It carries a ${name} credential`, passed: judged.length > 0 },
  ];
  // With none of that type there is nothing left to judge.
  if (judged.length === 0) return checks;

  if (expect.trustedIssuers) {
    const trusted = expect.trustedIssuers;
    const untrusted = judged.map(issuerOf).filter((issuer) => !trusted.includes(issuer));
    checks.push({
      id: "issuer-trusted",
      label: `${name} comes from Atum`,
      passed: untrusted.length === 0,
      detail: untrusted[0] ? `issued by ${untrusted[0]}` : undefined,
    });
  }

  const notAboutHolder = judged.filter((c) => (c.credentialSubject?.id ?? "").toLowerCase() !== holder.toLowerCase());
  checks.push({
    id: "credential-about-holder",
    label: `${name} is about the holder`,
    passed: notAboutHolder.length === 0,
    detail: notAboutHolder[0] ? `it is about ${notAboutHolder[0].credentialSubject?.id ?? "(no subject)"}` : undefined,
  });

  const expired = judged.filter((c) => c.expirationDate !== undefined && new Date(c.expirationDate) <= now);
  checks.push({
    id: "not-expired",
    label: `${name} has not expired`,
    passed: expired.length === 0,
    detail: expired[0] ? `it expired at ${expired[0].expirationDate}` : undefined,
  });

  return checks;
}

/** Prints each check with a mark, and returns whether they all passed. */
export function printChecks(checks: readonly Check[]): boolean {
  for (const check of checks) {
    const mark = check.passed ? style.green("✓") : style.yellow("✗");
    detail(`${mark} ${check.label}${check.detail ? style.dim(`  (${check.detail})`) : ""}`);
  }
  return checks.every((check) => check.passed);
}

export function credentialName(type: string): string {
  return type === KNOWN_TO_ATUM ? "Known to Atum" : type;
}

function issuerOf(credential: Credential): string {
  return typeof credential.issuer === "string" ? credential.issuer : (credential.issuer?.id ?? "(no issuer)");
}
