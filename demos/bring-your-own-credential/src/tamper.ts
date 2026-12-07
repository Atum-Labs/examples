/*
 * Copyright (c) 2026 Atum Labs, Inc.
 * SPDX-License-Identifier: MIT
 */

/**
 * `npm run tamper [-- <mode>]`: pays the merchant with a tampered payment, once per mode (or just
 * the one named), and shows where the merchant refused it. No mode moves funds: the merchant
 * refuses before calling Atum, and the agent skips the token approval.
 */

import "dotenv/config";
import { AgentDirectory } from "./directory.js";
import { banner, style } from "./display.js";
import { describeError } from "./purchase.js";
import { enrolAgent, settingsFromEnv, startMerchantFor, trustedGateway } from "./setup.js";
import { TAMPERS, TAMPER_MODES, runTamper, type TamperMode } from "./tampers.js";

const requested = process.argv[2];
if (requested !== undefined && !(TAMPER_MODES as readonly string[]).includes(requested)) {
  console.error(`Unknown mode ${requested}. Modes: ${TAMPER_MODES.join(", ")}`);
  process.exit(2);
}
const modes: readonly TamperMode[] = requested ? [requested as TamperMode] : TAMPER_MODES;

let failures = 0;
try {
  const settings = settingsFromEnv();
  banner("bring your own credential · tamper", settings.real ? "real merchant" : "stub  ·  no funds");
  const directory = new AgentDirectory();
  const merchant = await startMerchantFor(settings, directory);
  const key = await enrolAgent(directory, settings.wallet, "K1");
  const ctx = {
    wallet: settings.wallet,
    directory,
    key,
    merchant,
    domain: settings.domain,
    gatewayUrl: trustedGateway(settings, merchant),
  };

  for (const mode of modes) {
    const outcome = await runTamper(mode, ctx);
    const { refusedAt, what } = TAMPERS[mode];
    console.log(`\n  ${mode}: ${what}`);
    if (outcome.asExpected) {
      console.log(`     ✘ refused at ${outcome.refusal.check} (${outcome.refusal.reason}), nothing sent to Atum ${style.green("✔")}`);
    } else {
      failures++;
      console.log(
        `     UNEXPECTED: wanted 403 at ${refusedAt} with no call to Atum; got HTTP ${outcome.status} ` +
          `${JSON.stringify(outcome.refusal)}, ${outcome.facilitatorCalls} facilitator call(s)`,
      );
    }
  }
  await merchant.close();
} catch (err) {
  console.error(`\n✘ ${describeError(err)}`);
  process.exit(1);
}

console.log(failures === 0 ? "\nEvery tampered payment was refused at its check." : `\n${failures} mode(s) not refused as expected.`);
process.exit(failures === 0 ? 0 : 1);
