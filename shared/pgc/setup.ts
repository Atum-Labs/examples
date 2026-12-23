/*
 * Copyright (c) 2026 Atum Labs, Inc.
 * SPDX-License-Identifier: MIT
 */

// Shared by pgc-make-payments and pgc-make-payments-with-quote, so both pay the same way and one
// request id is one payment whichever app made it. Each app is a standalone package and keeps its
// own copy: edit shared/pgc/setup.ts at the repo root and run `npm run sync:shared`. CI fails if a
// copy drifts.

import "dotenv/config";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { ethers } from "ethers";
import {
  PaymentGatewayClient,
  ensureSourceApproval,
  getErrorResponse,
  isApiError,
  isGatewayTimeoutError,
  isTerminalStatus,
  defaultGateway,
  type PaymentResponse,
  type PaymentTransactions,
} from "@atumlabs/payment-gateway-client";
import {
  SessionTokenError,
  createSessionTokenSource,
  signDeclaration,
  signerFromEthersWallet,
  type DeclarationRequest,
} from "@atumlabs/payment-gateway-client/signing";
import { beforeNewId, collectPayment, endedUndelivered } from "./purchase.js";
import { STUB_OUTCOMES, startStubGateway, type StubGateway } from "./stub-gateway.js";
import { startStubAuth, stubCredential, type StubAuth } from "./stub-auth.js";
import { assetName, banner, corridorLabel, detail, formatAmount, line, logArrival, settledAfter } from "./display.js";

// Everything a payment run needs before and after it asks the gateway for a payment: the
// settings and their checks, the gateway client, the source approval, the session, and the
// outcome. A flow differs only in how it creates the payment.

const USE_STUB_GATEWAY = (process.env.USE_STUB_GATEWAY ?? "true") !== "false";

// Opt-in: request a Platform Authentication session token and send it on every gateway call.
const USE_SESSION_TOKEN = process.env.USE_SESSION_TOKEN === "true";

const {
  PRIVATE_KEY,
  RPC_URL,
  REQUEST_ID,
  DEST_ADDRESS: RAW_DEST_ADDRESS = "",
  GATEWAY_URL,
  SOURCE_NETWORK = "eip155:84532",
  SOURCE_ASSET = "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
  DEST_NETWORK = "eip155:42431",
  DEST_ASSET = "0x20c0000000000000000000000000000000000000",
  FULFILLMENT_AMOUNT = "50000",
  AUTH_URL = "https://auth.production-testnet.atum.xyz",
  CREDENTIAL_FILE,
} = process.env;

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

// A stub run needs a well-formed key, not a funded one: the payment is signed offline
// and never touches a chain. So rather than stop a first run to go and produce a key,
// generate a throwaway one when none is set.
//
// RPC_URL is what separates that from a real settlement — it is only set when there
// is a chain to approve on. There a generated key would mean an unfunded address, and
// the first thing to notice would be a failed transaction rather than the missing
// config behind it, so keep refusing.
if (!PRIVATE_KEY && (RPC_URL || !USE_STUB_GATEWAY)) {
  console.error(
    "Error: PRIVATE_KEY is required in .env for real settlement (RPC_URL is set or USE_STUB_GATEWAY=false).",
  );
  process.exit(1);
}

// A real session needs the Known to Atum credential issued to the payer's wallet. It comes from
// Atum's onboarding, so unlike a stub key it cannot be generated here.
if (USE_SESSION_TOKEN && !USE_STUB_GATEWAY && !CREDENTIAL_FILE) {
  console.error(
    "Error: CREDENTIAL_FILE is required when USE_SESSION_TOKEN=true and USE_STUB_GATEWAY=false: " +
      "the Known to Atum credential issued to the wallet in PRIVATE_KEY.",
  );
  process.exit(1);
}

// A session run signs its request (the payment request, or the quote request) with the EVM wallet
// in PRIVATE_KEY, so it pays from an EVM chain. Checked here, with the other settings, before any call to the gateway or to auth.
if (USE_SESSION_TOKEN && !/^eip155:[0-9]+$/.test(SOURCE_NETWORK)) {
  console.error(
    "Error: USE_SESSION_TOKEN=true signs the request with the EVM wallet in PRIVATE_KEY, " +
      `so SOURCE_NETWORK must be an eip155 chain, got "${SOURCE_NETWORK}".`,
  );
  process.exit(1);
}

if (!USE_STUB_GATEWAY && !ADDRESS_RE.test(RAW_DEST_ADDRESS)) {
  console.error("Error: DEST_ADDRESS is required in .env for real settlement (a 0x-prefixed 20-byte address).");
  process.exit(1);
}

// The spend cap the payer signs into the Permit2: the most the escrow may take from the source,
// in the source token's smallest units. The default pairs with the default FULFILLMENT_AMOUNT
// (50000 plus 2 bps). This example never derives a cap from another amount, because that needs
// both tokens' decimals and a price; change one and you must state the other.
const DEFAULT_MAX_SOURCE_AMOUNT = "50010";
if (process.env.FULFILLMENT_AMOUNT !== undefined && process.env.MAX_SOURCE_AMOUNT === undefined) {
  console.error(
    "Error: MAX_SOURCE_AMOUNT is required when FULFILLMENT_AMOUNT is set: the most the payer authorizes " +
      "from the source, in the source token's smallest units.",
  );
  process.exit(1);
}
const MAX_SOURCE_AMOUNT = process.env.MAX_SOURCE_AMOUNT ?? DEFAULT_MAX_SOURCE_AMOUNT;
if (!/^[1-9][0-9]*$/.test(MAX_SOURCE_AMOUNT)) {
  console.error(
    `Error: MAX_SOURCE_AMOUNT must be a positive integer in the source token's smallest units, got "${MAX_SOURCE_AMOUNT}".`,
  );
  process.exit(1);
}

const privateKey = PRIVATE_KEY || ethers.Wallet.createRandom().privateKey;

// Names the payment this run makes, through `npm run pay` (pgc-make-payments) or
// `npm run quote` (pgc-make-payments-with-quote). The SDK requires it — it seeds
// the on-chain deposit nonce and is the idempotency key the gateway dedups on —
// and will not invent one, because a generated fallback would look reusable while
// making every retry a second payment. Both scripts use it as is, so one id is one
// payment whichever script made it.
//
// This identifies ONE PAYMENT, not an order. An order can outlive several
// payments: if a payment fails terminally its identifier is spent for good, and
// charging for the same goods again means a new identifier. So a real integration
// derives this from both — e.g. `${order.id}-${order.paymentAttempts}`.
//
// A fresh id per run is the safe default. Set REQUEST_ID to resume one that was
// interrupted while it was still settling, with the script that started it:
//
//   REQUEST_ID=<the printed id> npm run pay
//
// Don't put REQUEST_ID in .env: a value left set there would make every run
// re-attempt the same payment.
const requestId = REQUEST_ID || `pmt_${randomBytes(10).toString("hex")}`;

/** The npm script a run is: `pay` submits a payment, `quote` awards a quote. */
export type Script = "pay" | "quote";
let script: Script = "pay";

/** The example app each script lives in. This file is the same in both. */
const APP_OF: Record<Script, string> = { pay: "pgc-make-payments", quote: "pgc-make-payments-with-quote" };

/**
 * The command that resumes this run's payment. The gateway counts a signed request's signer as
 * part of the payment's identity, beside its request id, so a payment started in session mode is
 * the same payment only when it is resumed in session mode: the command carries the setting, and
 * the script that started it.
 */
export function resumeCommand(): string {
  return `${USE_SESSION_TOKEN ? "USE_SESSION_TOKEN=true " : ""}REQUEST_ID=${requestId} npm run ${script}`;
}

const wallet = new ethers.Wallet(privateKey);

/** This run's settings, read from the environment and checked once, before anything is signed. */
export const settings = {
  useStubGateway: USE_STUB_GATEWAY,
  requestId,
  privateKey,
  depositor: wallet.address,
  destinationAccount: ADDRESS_RE.test(RAW_DEST_ADDRESS)
    ? RAW_DEST_ADDRESS
    : "0x000000000000000000000000000000000000dEaD",
  /** The source token's address, as SOURCE_ASSET names it. */
  sourceToken: SOURCE_ASSET,
  sourceAsset: `${SOURCE_NETWORK}/erc20:${SOURCE_ASSET}`,
  destinationAsset: `${DEST_NETWORK}/erc20:${DEST_ASSET}`,
  fulfillmentAmount: FULFILLMENT_AMOUNT,
  maxSourceAmount: MAX_SOURCE_AMOUNT,
} as const;

/** A gateway client ready to pay: the source approved and the session, if any, started. */
export interface Gateway {
  client: PaymentGatewayClient;
  /** Where the calls go; for a real run, the gateway's URL. */
  url: string;
  stub?: StubGateway;
  session?: ReturnType<typeof sessionTokens>;
  close: () => Promise<void>;
}

/**
 * Refuse to approve on a different chain than the one the payment names.
 *
 * The corridor is configurable (SOURCE_NETWORK vs RPC_URL) independently — so
 * "I repointed the corridor but not the RPC" is the natural mistake, and an
 * on-chain revert is otherwise the first thing that notices.
 */
async function assertSignerOnNetwork(provider: ethers.Provider, caip2: string): Promise<void> {
  const [namespace, reference] = caip2.split(":");
  if (namespace !== "eip155" || !reference) return;
  const expected = BigInt(reference);
  const actual = (await provider.getNetwork()).chainId;
  if (actual !== expected) {
    throw new Error(
      `RPC_URL is chain ${actual}, but this payment settles on ${caip2} (chain ${expected}). ` +
        `Point RPC_URL at that chain: approving on the wrong one lets the escrow deposit ` +
        `revert at settlement, which is a terminal failure that spends this request id.`,
    );
  }
}

async function maybeApproveSource(): Promise<void> {
  if (!RPC_URL) return;
  const provider = new ethers.JsonRpcProvider(RPC_URL);
  const signer = new ethers.Wallet(privateKey, provider);
  await assertSignerOnNetwork(provider, SOURCE_NETWORK);
  const result = await ensureSourceApproval({
    network: SOURCE_NETWORK,
    token: SOURCE_ASSET,
    owner: settings.depositor,
    signer,
    // The escrow can pull up to the cap, not just the fulfillment amount.
    requiredAllowance: BigInt(MAX_SOURCE_AMOUNT),
  });
  console.log(
    result.alreadySufficient
      ? "✅  Source token already approved."
      : `✍️  Approved source token (tx ${result.txHash}).`,
  );
}

/**
 * Keeps a session token current for the gateway client. The presentation that earns it is signed
 * by the wallet the credential is issued to: here, the payer.
 *
 * A failed renewal never fails a payment. The source keeps sending the token it holds while it
 * is valid, and once none is valid the calls go without one, as an anonymous caller.
 */
function sessionTokens(stubAuth: StubAuth | undefined) {
  const credentials = stubAuth
    ? [stubCredential(settings.depositor)]
    : [JSON.parse(readFileSync(CREDENTIAL_FILE as string, "utf8")) as unknown];
  return createSessionTokenSource({
    authUrl: stubAuth?.url ?? AUTH_URL,
    credentials,
    signer: signerFromEthersWallet(wallet),
    onError: (error) => {
      const why =
        error instanceof SessionTokenError
          ? `${error.status}${error.code ? ` ${error.code}` : ""}`
          : (error as Error).message;
      line("⚠️", `No session token (${why}): gateway calls go without one until a renewal succeeds.`);
    },
  });
}

/**
 * Signs a payment or quote request as a document, by the wallet the session is for: a Data
 * Integrity proof whose verificationMethod is the wallet's did:pkh on the source chain.
 *
 * A session names a wallet, not a payment. The gateway ties the two together through the
 * request's signer, the wallet its proof recovers to, which must be the session's. An unsigned
 * request has no signer, so nothing ties it to the session.
 *
 * The proof covers the request as it is sent, so it is made last: on a payment request, after
 * sender_auth's signatures. A member changed afterwards would no longer verify.
 */
export async function signedByWallet<R extends DeclarationRequest>(request: R): Promise<R> {
  // SOURCE_NETWORK is an eip155 chain here: a session run checks it at startup.
  const chainId = Number(SOURCE_NETWORK.split(":")[1]);
  return signDeclaration(request, signerFromEthersWallet(wallet), { chainId });
}

/**
 * Print the run's banner, start the stub gateway on a stub run, approve the source token when
 * RPC_URL is set, and start the session when USE_SESSION_TOKEN is on.
 *
 * @param run - the npm script this run is, named in its banner and its resume command
 */
export async function openGateway(run: Script): Promise<Gateway> {
  script = run;
  banner(
    run === "pay" ? "Payment Gateway client" : "Payment Gateway client · quote",
    USE_STUB_GATEWAY ? "stub  ·  no funds" : "real settlement",
  );

  if (!PRIVATE_KEY) {
    line("🔑", `No PRIVATE_KEY set — signing this stub run with a throwaway key (${settings.depositor}).`);
  }

  const stub = USE_STUB_GATEWAY
    ? await startStubGateway({
        pendingAttempts: Number(process.env.STUB_PENDING_ATTEMPTS ?? 0),
        finalizingChecks: Number(process.env.STUB_FINALIZING_CHECKS ?? 0),
        settleAs: STUB_OUTCOMES.find((o) => o === process.env.STUB_SETTLE_AS) ?? "completed",
      })
    : undefined;
  // Comes from the published client so a host change is not a second literal here.
  const url = stub?.url ?? (GATEWAY_URL || defaultGateway);
  // A stub run pairs the stub gateway with a stub authorization service and credential.
  const stubAuth =
    USE_SESSION_TOKEN && USE_STUB_GATEWAY
      ? await startStubAuth({ refuse: process.env.STUB_AUTH_REFUSE === "true" })
      : undefined;
  const session = USE_SESSION_TOKEN ? sessionTokens(stubAuth) : undefined;
  // The session is asked for on every call, so every gateway call sends the current token: as `Authorization: DPoP` with a fresh proof when it is bound to the session's
  // key, as `Bearer` when it is not, and not at all when none can be had.
  const client = new PaymentGatewayClient({
    BASE: url,
    ...(session ? { session } : {}),
  });
  const close = async (): Promise<void> => {
    await stubAuth?.close();
    try {
      await stub?.close();
    } catch (closeErr) {
      console.warn(`(stub gateway close failed: ${(closeErr as Error).message})`);
    }
  };

  try {
    await maybeApproveSource();

    if (session) {
      // Requested up front so the first gateway call already carries it.
      const token = await session.token();
      if (token) line("🎫", `Session token for ${settings.depositor}, sent on every gateway call`);
    }
  } catch (error) {
    await close();
    throw error;
  }

  return { client, url, stub, session, close };
}

/**
 * Print the payment this run names: its request id, amount and corridor, and where it is sent.
 *
 * @param what - what is asked of the gateway, e.g. `payment`
 */
export function announceRequest(gateway: Gateway, what: string): void {
  line("🎯", `Request ${requestId}`);
  line(
    "🛣️",
    `${formatAmount(FULFILLMENT_AMOUNT)} ${assetName(DEST_ASSET)}  ·  ` +
      corridorLabel(SOURCE_NETWORK, SOURCE_ASSET, DEST_NETWORK, DEST_ASSET),
  );
  line("📡", `Requesting ${what} via ${USE_STUB_GATEWAY ? "stub gateway" : originOf(gateway.url)}`);
}

// A gateway URL can carry a credential, so output names its origin only.
function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return "(GATEWAY_URL is not a valid URL)";
  }
}

/**
 * Explain a call that creates a payment or a quote request and threw.
 *
 * A thrown error does not mean nothing was created — a request that timed out may still have
 * been accepted. The request id is the handle that survives that gap; never recover by starting
 * a new one.
 *
 * @param action - the call that threw: `submit`, `quote request` or `award`
 */
export function paymentCallError(error: unknown, action: string): Error {
  // A quote request creates no payment; a submit or an award does.
  const what = action === "quote request" ? "quote request" : "payment";
  if (isGatewayTimeoutError(error)) {
    return new Error(
      `${action} timed out; the ${what} may still have been ${what === "payment" ? "accepted" : "opened"}. ` +
        `Re-run under ${resumeCommand()} to ${what === "payment" ? "collect it" : "read its quotes"}.`,
      { cause: error },
    );
  }
  const gwError = getErrorResponse(error);
  if (gwError?.code === "IDEMPOTENCY_TERMS_MISMATCH") {
    // Both scripts pay under the bare request id, so the other one may have made that payment.
    const otherScript = script === "pay" ? "quote" : "pay";
    const other =
      what === "payment"
        ? ` If \`npm run ${otherScript}\` in ${APP_OF[otherScript]} started it, resume it there.`
        : "";
    return new Error(
      `request id ${requestId} already identifies a ${what} with different economics.${other} ` +
        `Re-submitting cannot amend that ${what}; a genuinely different one needs a new id.`,
      { cause: error },
    );
  }
  // An error that names a payment says that payment exists, settling or already failed: a re-run
  // reads its outcome.
  if (gwError?.payment_id && what === "payment") {
    return new Error(
      `${action} answered ${gwError.code} (${gwError.message}), but payment ${gwError.payment_id} exists. ` +
        `Re-run under ${resumeCommand()} to read its outcome.`,
      { cause: error },
    );
  }
  if (gwError) {
    return new Error(`${gwError.code}: ${gwError.message}`, { cause: error });
  }
  if (isApiError(error)) {
    return new Error(`HTTP ${error.status} ${error.statusText}`, { cause: error });
  }
  return error as Error;
}

/**
 * Follow a created payment to its outcome and print it: the payout as soon as it is on chain,
 * then `Status: <status>`. Exits 5 when the payout is on chain but not yet final.
 *
 * @param submitted - the gateway's answer to the call that created the payment
 * @throws if the payment did not complete
 */
export async function reportOutcome(gateway: Gateway, submitted: PaymentResponse): Promise<void> {
  const { client, stub, session } = gateway;

  if (submitted.idempotent_replay) {
    console.log(`  ♻️  handed back existing payment ${submitted.payment_id} — nothing additional was charged`);
  }

  // The deposit and payout are shown as soon as the payout is on chain (`finalizing`), not
  // only once it is final: the payout hash is known then, and on a chain slow to finalize
  // `completed` comes minutes later. Shown once, from whichever answer names it first.
  let payoutShown = false;
  const showPayout = (snapshot: { status?: string; transactions?: PaymentTransactions }): void => {
    if (payoutShown) return;
    payoutShown = true;
    const { deposit, fulfillment } = snapshot.transactions ?? {};
    console.log(settledAfter(1, `— payment ${submitted.payment_id}`));
    logArrival({
      destNetwork: fulfillment?.chain_id ?? DEST_NETWORK,
      destAsset: DEST_ASSET,
      destHash: fulfillment?.transaction_hash,
      sourceNetwork: deposit?.chain_id,
      sourceHash: deposit?.transaction_hash,
      stub: USE_STUB_GATEWAY,
    });
    if (snapshot.status === "finalizing") detail("payout on chain, not yet final (finalizing)");
  };

  if (submitted.status === "finalizing") showPayout(submitted);
  const outcome = isTerminalStatus(submitted.status)
    ? { status: submitted.status, snapshot: submitted }
    : await collectPayment(() => client.payments.getPaymentStatus({ paymentId: submitted.payment_id }), {
        onPayout: showPayout,
        // A stub run can end the wait early, to show how a run ends when the payout is on chain
        // but not yet final.
        ...(stub && process.env.STUB_WAIT_BUDGET_MS ? { budgetMs: Number(process.env.STUB_WAIT_BUDGET_MS) } : {}),
      });

  if (outcome.status !== "completed" && outcome.status !== "finalizing") {
    throw new Error(
      `${endedUndelivered(submitted.payment_id, outcome.status)}. ` +
        `That request id now resolves to this payment for good — start another under a NEW id.` +
        beforeNewId(outcome.status),
    );
  }

  showPayout(outcome.snapshot);
  console.log(`Status: ${outcome.status}`);
  if (stub && session) {
    const calls = stub.calls();
    const carried = calls.filter((c) => c.authorization?.startsWith("DPoP ") && c.dpop).length;
    detail(`${carried} of ${calls.length} gateway calls carried the key-bound session token and a proof`);
  }
  if (outcome.status === "finalizing") {
    // Paid on chain, but the wait ended before its chain made the payout final. It normally
    // becomes completed; exit 5 says so, as send-payment does, without reporting a failure.
    console.log(
      `Payment ${submitted.payment_id} is paid on chain but not yet final. Check it with ` +
        `\`npx payment-status ${submitted.payment_id}\`, or re-run with ${resumeCommand()} to wait again.`,
    );
    process.exitCode = 5;
  }
}

/** Run a flow and exit 1 with its request id when it does not complete. */
export function run(main: () => Promise<void>): void {
  main().catch((err: unknown) => {
    console.error(`Request ${requestId} did not complete: ${(err as Error).message}`);
    process.exit(1);
  });
}
