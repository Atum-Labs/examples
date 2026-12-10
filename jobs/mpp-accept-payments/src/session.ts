/*
 * Copyright (c) 2026 Atum Labs, Inc.
 * SPDX-License-Identifier: MIT
 */

// Opt-in (USE_SESSION_TOKEN=true): the merchant proves who it is to Atum with a session token.
//
// The token comes from Atum's authorization service, in exchange for a presentation of the
// merchant's Known to Atum credential (role `merchant`), signed by the wallet the credential is
// issued to. Atum admits a merchant session only on a payment whose every destination is that
// wallet, and refuses any other payment that carries it with `session_destination_mismatch`. So
// the session is signed with the PAYOUT wallet's key, and the merchant refuses to start when
// MERCHANT_PRIVATE_KEY is not the key of DEST_ADDRESS.
//
// Without USE_SESSION_TOKEN nothing here runs, and the client it uses is never imported.

import { readFileSync } from "node:fs";
import type { SessionTokenSource } from "@atumlabs/payment-gateway-client/signing";
import { line } from "./display.js";

export const USE_SESSION_TOKEN = process.env.USE_SESSION_TOKEN === "true";

// The testnet authorization service. Use the same environment as the credential: a testnet
// credential is not valid on mainnet.
const DEFAULT_AUTH_URL = "https://auth.production-testnet.atum.xyz";

const PRIVATE_KEY_RE = /^0x[0-9a-fA-F]{64}$/;

// How long startup waits for the first token. The source gives a caller that holds no token only
// a couple of seconds before answering without one, which suits a request but not a startup that
// must know the credential was accepted. Its two calls to the authorization service are each
// bounded by the client's own timeout, well inside this.
const FIRST_TOKEN_TIMEOUT_MS = 30_000;

export interface MerchantSession {
  /** Hands out the headers for each call: pass it on, or call `authorize(method, url)`. */
  source: SessionTokenSource;
  /** The payout wallet the session is for. */
  address: string;
  /** Asks for the first token. Exits when none is issued; otherwise says whom it is for. */
  open(calls: string): Promise<void>;
}

function refuse(message: string): never {
  console.error(`Refusing to start: ${message}`);
  process.exit(1);
}

/**
 * Reads the session settings and builds the token source. Refuses to start on a missing or wrong
 * setting, before anything is requested.
 */
export async function prepareSession(payoutAddress: string): Promise<MerchantSession> {
  const privateKey = process.env.MERCHANT_PRIVATE_KEY ?? "";
  const credentialFile = process.env.CREDENTIAL_FILE ?? "";
  // A blank line in .env means unset.
  const authUrl = process.env.AUTH_URL || DEFAULT_AUTH_URL;

  if (!PRIVATE_KEY_RE.test(privateKey)) {
    refuse(
      "USE_SESSION_TOKEN=true needs MERCHANT_PRIVATE_KEY (0x-prefixed 32-byte hex): the private key " +
        "of the payout wallet in DEST_ADDRESS, which your merchant credential is issued to.",
    );
  }
  if (!credentialFile) {
    refuse(
      "USE_SESSION_TOKEN=true needs CREDENTIAL_FILE: the path to the Known to Atum credential " +
        "(role merchant) issued to the payout wallet.",
    );
  }
  let credential: unknown;
  try {
    credential = JSON.parse(readFileSync(credentialFile, "utf8"));
  } catch (err) {
    // Neither the file's contents nor a parser's excerpt of them is printed.
    const code = (err as NodeJS.ErrnoException).code;
    refuse(`CREDENTIAL_FILE ${credentialFile} ${code ? `could not be read (${code})` : "is not valid JSON"}.`);
  }
  let authOrigin: string;
  try {
    authOrigin = new URL(authUrl).origin;
  } catch {
    refuse("AUTH_URL is not a valid URL.");
  }

  const [{ Wallet }, { SessionTokenError, createSessionTokenSource, signerFromEthersWallet }] = await Promise.all([
    import("ethers"),
    import("@atumlabs/payment-gateway-client/signing"),
  ]);
  const wallet = new Wallet(privateKey);
  if (wallet.address.toLowerCase() !== payoutAddress.toLowerCase()) {
    refuse(
      `MERCHANT_PRIVATE_KEY is the key of ${wallet.address}, not of the payout address in DEST_ADDRESS ` +
        `(${payoutAddress}). Atum admits a merchant session only on payments that pay the session's ` +
        `own wallet, so sign it with the payout wallet's key.`,
    );
  }

  const why = (error: unknown): string => {
    if (error instanceof SessionTokenError) return `${error.status}${error.code ? ` ${error.code}` : ""}`;
    const message = (error as Error | undefined)?.message ?? String(error);
    const code = ((error as Error | undefined)?.cause as { code?: unknown } | undefined)?.code;
    return typeof code === "string" ? `${message}: ${code}` : message;
  };

  // Set once the first token is in hand; until then open() reports a failure, once.
  let calls: string | undefined;
  const source = createSessionTokenSource({
    authUrl,
    credentials: [credential],
    signer: signerFromEthersWallet(wallet),
    // A failed renewal never fails a payment: the source keeps sending the token it holds while
    // that is valid, and after that the calls go without one until a renewal succeeds.
    onError: (error) => {
      if (calls) line("⚠️", `No session token (${why(error)}): ${calls}s go without one until a renewal succeeds.`);
    },
  });

  return {
    source,
    address: wallet.address,
    async open(label) {
      const deadline = Date.now() + FIRST_TOKEN_TIMEOUT_MS;
      let token = await source.token();
      while (!token && source.lastError === undefined && Date.now() < deadline) token = await source.token();
      if (!token) {
        const reason = source.lastError === undefined ? "no answer in time" : why(source.lastError);
        console.error(
          `No session token (${reason}): the authorization service at ${authOrigin} issued none for the ` +
            `credential in CREDENTIAL_FILE. The merchant does not start without one when USE_SESSION_TOKEN=true.`,
        );
        process.exit(1);
      }
      calls = label;
      line("🎫", `Session token for ${wallet.address}, sent on every ${label}`);
    },
  };
}
