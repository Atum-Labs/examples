/*
 * Copyright (c) 2026 Atum Labs, Inc.
 * SPDX-License-Identifier: MIT
 */

import "dotenv/config";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { ethers } from "ethers";
import {
  PaymentGatewayClient,
  assetChainId,
  createSenderSigner,
  defaultGateway,
  ensureSourceApproval,
  getErrorResponse,
  signPaymentRequest,
  type PaymentRequest,
} from "@atumlabs/payment-gateway-client";
import { KNOWN_TO_ATUM, checkCredentials, printChecks } from "./checks.js";
import { presentCredentials, type PresentedPayment } from "./presentation.js";
import { STUB_ATUM_ISSUER, STUB_UNTRUSTED_ISSUER, issueKnownToAtum } from "./stub-issuer.js";
import { ENFORCEMENT_STAGES, startStubGateway, type Enforcement, type Verification } from "./stub-gateway.js";
import { banner, corridorLabel, detail, formatAmount, line, assetName, style, successBanner } from "./display.js";

// Each one breaks one rule the gateway checks, so a run shows what that rule protects against.
// The names are the ones show-for-session uses for the same rules; other-holder and
// forged-document are a payment's own.
const TAMPERS = {
  env: "the presentation names a different environment",
  replay: "the presentation was made for a different payment",
  "wrong-wallet": "the credential is about a different wallet",
  "untrusted-issuer": "the credential comes from an issuer this environment does not trust",
  expired: "the credential has expired",
  "wrong-type": "the credential is not a Known to Atum credential",
  missing: "no presentation is attached",
  "other-holder": "a different account signed the presentation",
  "forged-document": "the payment document carries a signature made for another payment",
} as const;
type Tamper = keyof typeof TAMPERS;

const USE_STUB_GATEWAY = (process.env.USE_STUB_GATEWAY ?? "true") !== "false";
const TAMPER = (process.env.TAMPER || undefined) as Tamper | undefined;
const ENFORCEMENT = (process.env.ENFORCEMENT ?? "audit") as Enforcement;

const { PRIVATE_KEY, CREDENTIAL_FILE, PRESENTATION_DOMAIN, DEST_ADDRESS, RPC_URL, GATEWAY_URL } = process.env;

const SOURCE_NETWORK = "eip155:84532";
const SOURCE_ASSET = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const DEST_NETWORK = "eip155:42431";
const DEST_ASSET = "0x20c0000000000000000000000000000000000000";
const FULFILLMENT_AMOUNT = "50000";
const MAX_SOURCE_AMOUNT = "50010";

// A real payment needs the wallet a Known to Atum credential was issued to, that credential, and
// the environment value the gateway compares the presentation against, which is not derived from
// the gateway URL. A funded wallet, too: a real payment moves testnet funds.
if (!USE_STUB_GATEWAY && (!PRIVATE_KEY || !CREDENTIAL_FILE || !PRESENTATION_DOMAIN || !DEST_ADDRESS)) {
  console.error(
    "Error: PRIVATE_KEY, CREDENTIAL_FILE, PRESENTATION_DOMAIN and DEST_ADDRESS are required in .env when " +
      "USE_STUB_GATEWAY=false: the funded wallet your Known to Atum credential is issued to, the credential, " +
      "the environment it names, and where the payment goes.",
  );
  process.exit(1);
}
if (TAMPER !== undefined && !(TAMPER in TAMPERS)) {
  console.error(`Error: TAMPER must be one of ${Object.keys(TAMPERS).join(", ")}; got "${TAMPER}".`);
  process.exit(1);
}
if (!ENFORCEMENT_STAGES.includes(ENFORCEMENT)) {
  console.error(`Error: ENFORCEMENT must be one of ${ENFORCEMENT_STAGES.join(", ")}; got "${ENFORCEMENT}".`);
  process.exit(1);
}
if (!USE_STUB_GATEWAY && (TAMPER || process.env.ENFORCEMENT)) {
  console.error("Error: TAMPER and ENFORCEMENT run against the stub only. Unset them for a real payment.");
  process.exit(1);
}

// A stub payment is signed offline and never touches a chain, so a throwaway wallet will do.
const wallet = PRIVATE_KEY ? new ethers.Wallet(PRIVATE_KEY) : ethers.Wallet.createRandom();
const requestId = `pmt_${randomBytes(10).toString("hex")}`;
const sourceAsset = `${SOURCE_NETWORK}/erc20:${SOURCE_ASSET}`;
const holder = `did:pkh:${SOURCE_NETWORK}:${wallet.address.toLowerCase()}`;

// Comes from the published client so a host change is not a second literal here.
const realGatewayUrl = GATEWAY_URL || defaultGateway;

banner("Show your credential on a payment", USE_STUB_GATEWAY ? "stub  ·  no funds" : new URL(realGatewayUrl).host);
line("👛", `Payer    ${wallet.address}`);
if (TAMPER) line("🧪", style.yellow(`TAMPER=${TAMPER}: ${TAMPERS[TAMPER]}`));

async function main(): Promise<void> {
  const stub = USE_STUB_GATEWAY
    ? await startStubGateway({ enforcement: ENFORCEMENT, trustedIssuers: [STUB_ATUM_ISSUER] })
    : undefined;
  try {
    const gatewayUrl = stub?.url ?? realGatewayUrl;
    const client = new PaymentGatewayClient({ BASE: gatewayUrl });
    const domain = stub?.domain ?? (PRESENTATION_DOMAIN as string);

    // 1. The credential. Atum issues it during onboarding; the stub issuer stands in.
    const credentials = stub ? stubCredentials() : [JSON.parse(readFileSync(CREDENTIAL_FILE as string, "utf8")) as unknown];
    if (!stub) {
      // The gateway's answer does not say whether the presentation passed, so catch what can be
      // caught here.
      line("🪪", "Your credential, checked here before anything is sent");
      if (!printChecks(checkCredentials(credentials, holder, { requiredType: KNOWN_TO_ATUM }))) {
        console.error(`\nFix the credential first: it must be about ${holder}, the wallet that pays.`);
        process.exitCode = 1;
        return;
      }
      await approveSource();
    }

    // 2. The payment, exactly as in pgc-make-payments: prepare it, then authorize the transfer.
    line("🎯", `Request ${requestId}`);
    line("🛣️", `${formatAmount(FULFILLMENT_AMOUNT)} ${assetName(DEST_ASSET)}  ·  ${corridorLabel(SOURCE_NETWORK, SOURCE_ASSET, DEST_NETWORK, DEST_ASSET)}`);
    const request = await prepare(client, requestId);

    // 3. The presentation: the credential, wrapped and signed by the payer for this payment and
    //    this environment.
    const body = await present(client, request, credentials, domain);
    describe(body);

    // 4. Submit. The presentation rides on the same POST /v1/payments as the payment itself.
    line("📡", stub ? `Submitting to the stub gateway  ·  enforcement: ${ENFORCEMENT}` : `Submitting to ${new URL(gatewayUrl).host}`);
    let submitted: { payment_id?: string; status?: string } | undefined;
    let refusal: string | undefined;
    try {
      // The published client's PaymentRequest type does not model `presentation`, so the
      // body is passed as a PaymentRequest; the field is sent as is.
      submitted = await client.payments.submitPayment({ requestBody: body as PaymentRequest });
    } catch (error) {
      const gwError = getErrorResponse(error);
      if (!gwError) throw error;
      refusal = `${gwError.code}: ${gwError.message}`;
    }

    const verification = stub?.verifications().at(-1);
    if (stub && !verification) throw new Error("the stub gateway recorded no verification");
    if (verification) report(verification);

    if (refusal) {
      console.log(`Rejected  ${refusal}`);
      detail(
        `That request id is still unused: fix the presentation and submit the same request_id (${requestId}).`,
      );
      process.exitCode = 1;
      return;
    }
    console.log(`Status: ${submitted?.status}`);
    if (!stub) {
      detail(`Payment ${submitted?.payment_id}. Follow it with \`npx payment-status ${submitted?.payment_id}\`.`);
      detail("The gateway's answer does not say whether the presentation passed; Atum's logs do.");
      return;
    }
    if (verification?.passed) successBanner("Payment carried a verified credential.");
  } finally {
    await stub?.close();
  }
}

/** The stub credential for this run: Known to Atum, about the payer, unless TAMPER breaks it. */
function stubCredentials(): unknown[] {
  const subject = TAMPER === "wrong-wallet" ? ethers.Wallet.createRandom().address : wallet.address;
  return [
    issueKnownToAtum(SOURCE_NETWORK, subject, {
      issuer: TAMPER === "untrusted-issuer" ? STUB_UNTRUSTED_ISSUER : STUB_ATUM_ISSUER,
      expiresAt: TAMPER === "expired" ? new Date(Date.now() - 60_000) : undefined,
      type: TAMPER === "wrong-type" ? "SomeOtherCredential" : undefined,
    }),
  ];
}

/** A real payment's escrow takes the funds by Permit2, which needs the source token approved once. */
async function approveSource(): Promise<void> {
  if (!RPC_URL) {
    detail(style.dim("RPC_URL is not set, so the source token's approval is not checked."));
    return;
  }
  const provider = new ethers.JsonRpcProvider(RPC_URL);
  const result = await ensureSourceApproval({
    network: SOURCE_NETWORK,
    token: SOURCE_ASSET,
    owner: wallet.address,
    signer: wallet.connect(provider),
    requiredAllowance: BigInt(MAX_SOURCE_AMOUNT),
  });
  line("✍️", result.alreadySufficient ? "Source token already approved." : `Approved source token (tx ${result.txHash}).`);
}

async function prepare(client: PaymentGatewayClient, id: string): Promise<PaymentRequest> {
  const request = await client.preparePaymentRequest({
    depositor: wallet.address,
    fulfillmentAmount: FULFILLMENT_AMOUNT,
    maxSourceAmount: MAX_SOURCE_AMOUNT,
    sourceAsset,
    destinationAccount: DEST_ADDRESS || "0x000000000000000000000000000000000000dEaD",
    destinationAsset: `${DEST_NETWORK}/erc20:${DEST_ASSET}`,
    requestId: id,
  });
  const signer = createSenderSigner(assetChainId(sourceAsset), {
    provider: "raw",
    privateKey: wallet.privateKey,
    pinnedAddress: wallet.address,
  });
  await signPaymentRequest(request, signer);
  return request;
}

async function present(
  client: PaymentGatewayClient,
  request: PaymentRequest,
  credentials: unknown[],
  domain: string,
): Promise<PresentedPayment> {
  const options = { request, wallet, chainId: SOURCE_NETWORK, credentials, domain };

  if (TAMPER === "env") {
    return presentCredentials({ ...options, domain: "did:web:another-environment.stub.invalid" });
  }
  if (TAMPER === "missing") {
    const { presentation: _omitted, ...document } = await presentCredentials(options);
    return document;
  }
  if (TAMPER === "replay") {
    // A valid presentation, lifted from another payment by the same payer.
    const other = await presentCredentials({ ...options, request: await prepare(client, `${requestId}-other`) });
    const { presentation: _own, ...document } = await presentCredentials(options);
    return { ...document, presentation: other.presentation };
  }
  if (TAMPER === "other-holder") {
    // A valid presentation for this payment, signed by someone holding their own credential.
    const someoneElse = ethers.Wallet.createRandom();
    const theirs = await presentCredentials({
      ...options,
      wallet: someoneElse,
      credentials: [issueKnownToAtum(SOURCE_NETWORK, someoneElse.address)],
    });
    const { presentation: _own, ...document } = await presentCredentials(options);
    return { ...document, presentation: theirs.presentation };
  }
  if (TAMPER === "forged-document") {
    // The payer's own signature, lifted from another payment's document.
    const other = await presentCredentials({ ...options, request: await prepare(client, `${requestId}-other`) });
    const own = await presentCredentials(options);
    return { ...own, proof: other.proof };
  }
  return presentCredentials(options);
}

function describe(body: PresentedPayment): void {
  const presentation = body.presentation;
  if (!presentation) {
    line("🪪", "No presentation attached");
    return;
  }
  const [credential] = presentation.verifiableCredential as Array<{
    type: string[];
    issuer: string;
    expirationDate: string;
    credentialSubject: { id: string; role: string };
  }>;
  line("🪪", "Presentation");
  detail(`holder        ${presentation.holder}`);
  detail(`names payment ${presentation.proof.challenge}`);
  detail(`names env     ${presentation.proof.domain}`);
  detail(`credential    ${credential.type.at(-1)}  (role: ${credential.credentialSubject.role})`);
  detail(`  issuer      ${credential.issuer}`);
  detail(`  about       ${credential.credentialSubject.id}`);
  detail(`  expires     ${credential.expirationDate}`);
}

const STAGE_OUTCOME: Record<Enforcement, { pass: string; fail: string }> = {
  audit: { pass: "recorded as verified", fail: "recorded; the payment goes ahead" },
  permissive: { pass: "recorded as verified", fail: "recorded as a failure; the payment goes ahead" },
  strict: { pass: "the payment goes ahead", fail: "the payment is rejected" },
};

function report(verification: Verification): void {
  line("🔍", "What the gateway checked");
  printChecks(verification.checks);
  line("⚖️", verification.passed ? "Every check passed. Under each enforcement stage:" : "A check failed. Under each enforcement stage:");
  for (const stage of ENFORCEMENT_STAGES) {
    const outcome = verification.passed ? STAGE_OUTCOME[stage].pass : STAGE_OUTCOME[stage].fail;
    const text = `${stage.padEnd(10)} ${outcome}`;
    detail(stage === ENFORCEMENT ? style.bold(`${text}  ← this run`) : style.dim(text));
  }
  if (!verification.passed && verification.accepted) {
    detail("A real gateway answers this payment exactly as it answers a verified one; the failure is only in Atum's logs.");
  }
  detail(
    style.dim("Not checked by the stub: the presentation's own signature, and the issuer's signature on Known to Atum."),
  );
}

main().catch((err: unknown) => {
  console.error(`Request ${requestId} did not complete: ${(err as Error).message}`);
  process.exit(1);
});