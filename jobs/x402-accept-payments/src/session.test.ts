/*
 * Copyright (c) 2026 Atum Labs, Inc.
 * SPDX-License-Identifier: MIT
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import net from "node:net";
import http from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createHash, createPublicKey, randomBytes, verify, type JsonWebKey } from "node:crypto";
import { Wallet } from "ethers";
import { startStubAuth, stubCredential, type StubAuth } from "./stub-auth.js";

// The merchant's session mode (USE_SESSION_TOKEN=true), driven against stand-ins this file owns:
// an authorization service (./stub-auth.ts) and a facilitator that records the headers of every
// call. The merchant runs in real mode (USE_STUB_FACILITATOR=false), since the in-process stub
// makes no facilitator call for a session to ride on. A payment is presented to it directly: the
// stand-in accepts any payload, and what is under test is what the merchant sends, not the payer.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MERCHANT_DIR = path.resolve(HERE, "..");
const NO_DOTENV = path.join(HERE, "no-such.env");
const BOOT_TIMEOUT_MS = Number(process.env.MERCHANT_BOOT_TIMEOUT_MS ?? 45_000);

// Settings a developer's shell may export. Each case states the ones it uses: "unset" has to
// mean absent, not inherited.
const INHERITED = {
  USE_SESSION_TOKEN: undefined,
  MERCHANT_PRIVATE_KEY: undefined,
  CREDENTIAL_FILE: undefined,
  AUTH_URL: undefined,
  SOURCE_NETWORK: undefined,
  SOURCE_ASSET: undefined,
  DEST_NETWORK: undefined,
  DEST_ASSET: undefined,
};

function tsxBin(dir: string): string {
  return path.join(dir, "node_modules", ".bin", "tsx");
}

function portAnswers(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect(port);
    const settle = (answered: boolean) => {
      socket.destroy();
      resolve(answered);
    };
    socket.setTimeout(2_000, () => settle(false));
    socket.once("connect", () => settle(true));
    socket.once("error", () => settle(false));
  });
}

interface FacilitatorCall {
  call: string;
  authorization: string | undefined;
  dpop: string | undefined;
  contentType: string | undefined;
}

interface StandIn {
  url: string;
  calls: FacilitatorCall[];
}

// GET /v1/defaults for any chain, and POST /x402/v1/verify and /settle answering a valid,
// settled payment. Every request is recorded with the headers that carry a session.
async function withStandIn(fn: (standIn: StandIn) => Promise<void>): Promise<void> {
  const calls: FacilitatorCall[] = [];
  const server = http.createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://localhost");
    req.resume();
    req.on("end", () => {
      calls.push({
        call: `${req.method} ${u.pathname}`,
        authorization: req.headers.authorization,
        dpop: req.headers.dpop as string | undefined,
        contentType: req.headers["content-type"],
      });
      const json = (body: unknown) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
      if (req.method === "GET" && u.pathname === "/v1/defaults") {
        return json({
          chain_id: u.searchParams.get("chain_id"),
          escrow_contract: "0x00000000000000000000000000000000000000e1",
          quote_selector: "0x00000000000000000000000000000000000000e2",
          fulfillment_proxy: "0x00000000000000000000000000000000000000e3",
          fulfillment_verifier: { account: "0x00000000000000000000000000000000000000e4", endpoint: "http://127.0.0.1:1/verify" },
          tokens: [],
        });
      }
      if (req.method === "POST" && u.pathname === "/x402/v1/verify") {
        return json({ isValid: true, payer: "0x00000000000000000000000000000000000000f1" });
      }
      if (req.method === "POST" && u.pathname === "/x402/v1/settle") {
        return json({
          success: true,
          transaction: `0x${"22".repeat(32)}`,
          network: "eip155:42431",
          payer: "0x00000000000000000000000000000000000000f1",
          extensions: { atum: { paymentId: `pay_${randomBytes(8).toString("hex")}`, state: "completed" } },
        });
      }
      res.writeHead(404).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;
  try {
    await fn({ url: `http://127.0.0.1:${port}`, calls });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const facilitatorCalls = (standIn: StandIn) => standIn.calls.filter((c) => c.call.startsWith("POST /x402/v1/"));

// A payout wallet, its key, and a merchant credential issued to it on disk.
function merchantWallet(): { key: string; address: string; credentialFile: string } {
  const wallet = Wallet.createRandom();
  const credentialFile = path.join(mkdtempSync(path.join(tmpdir(), "x402-merchant-session-")), "credential.json");
  writeFileSync(credentialFile, JSON.stringify(stubCredential(wallet.address)));
  return { key: wallet.privateKey, address: wallet.address, credentialFile };
}

function realEnv(standIn: StandIn, payout: string): Record<string, string | undefined> {
  return {
    ...INHERITED,
    USE_STUB_FACILITATOR: "false",
    GATEWAY_URL: standIn.url,
    FACILITATOR_URL: `${standIn.url}/x402/v1`,
    DEST_ADDRESS: payout,
  };
}

function sessionEnv(standIn: StandIn, auth: StubAuth, merchant: ReturnType<typeof merchantWallet>) {
  return {
    ...realEnv(standIn, merchant.address),
    USE_SESSION_TOKEN: "true",
    MERCHANT_PRIVATE_KEY: merchant.key,
    CREDENTIAL_FILE: merchant.credentialFile,
    AUTH_URL: auth.url,
  };
}

function spawnMerchant(port: number, env: Record<string, string | undefined>): { child: ChildProcess; output: () => string } {
  const child = spawn(tsxBin(MERCHANT_DIR), ["src/merchant.ts"], {
    cwd: MERCHANT_DIR,
    env: { ...process.env, DOTENV_CONFIG_PATH: NO_DOTENV, PORT: String(port), ...env },
  });
  let output = "";
  child.stdout?.on("data", (chunk: Buffer) => (output += chunk.toString()));
  child.stderr?.on("data", (chunk: Buffer) => (output += chunk.toString()));
  child.on("error", () => {});
  return { child, output: () => output };
}

// Boots the merchant, runs `fn` once it listens, and stops it.
async function withMerchant(
  port: number,
  env: Record<string, string | undefined>,
  fn: (url: string, output: () => string) => Promise<void>,
): Promise<void> {
  if (await portAnswers(port)) {
    throw new Error(`port ${port} is already in use — stop the process holding it (find it with lsof -ti:${port})`);
  }
  const { child, output } = spawnMerchant(port, env);
  try {
    await new Promise<void>((resolve, reject) => {
      const listening = new RegExp(`merchant listening on http://localhost:${port}\\b`, "i");
      const startedAt = Date.now();
      const onExit = (code: number | null) => reject(new Error(`merchant exited (code ${code}) without listening:\n${output()}`));
      child.once("exit", onExit);
      const poll = (): void => {
        if (listening.test(output())) {
          child.removeListener("exit", onExit);
          resolve();
        } else if (Date.now() - startedAt > BOOT_TIMEOUT_MS) {
          child.removeListener("exit", onExit);
          reject(new Error(`merchant did not listen within ${BOOT_TIMEOUT_MS}ms:\n${output()}`));
        } else {
          setTimeout(poll, 100);
        }
      };
      poll();
    });
    await fn(`http://localhost:${port}/paid`, output);
  } finally {
    child.kill();
  }
}

// Runs a merchant that is expected to refuse to start, to its exit. One that listens instead, or
// is still running at the boot timeout, is stopped and reported with exit code -1.
async function startupRefusal(port: number, env: Record<string, string | undefined>): Promise<{ exitCode: number; output: string }> {
  const { child, output } = spawnMerchant(port, env);
  const startedAt = Date.now();
  const exitCode = await new Promise<number>((resolve) => {
    const timer = setInterval(() => {
      if (/Merchant listening/.test(output()) || Date.now() - startedAt > BOOT_TIMEOUT_MS) {
        clearInterval(timer);
        child.removeAllListeners("exit");
        child.kill();
        resolve(-1);
      }
    }, 100);
    child.once("exit", (code) => {
      clearInterval(timer);
      resolve(code ?? 1);
    });
  });
  return { exitCode, output: output() };
}

// A paid request. The stand-in accepts any payload, so the header only has to be well formed.
async function pay(url: string): Promise<Response> {
  const payment = {
    x402Version: 2,
    accepted: {},
    payload: { paymentRequest: {} },
    extensions: { "payment-identifier": { info: { id: `order_${randomBytes(8).toString("hex")}` } } },
  };
  return fetch(url, { headers: { "PAYMENT-SIGNATURE": Buffer.from(JSON.stringify(payment)).toString("base64") } });
}

// A DPoP proof's claims, after checking it is signed by the key in its own header.
function verifiedProof(proof: string): { htm: string; htu: string; ath: string } {
  const [h, p, sig] = proof.split(".");
  const header = JSON.parse(Buffer.from(h, "base64url").toString("utf8")) as { jwk: JsonWebKey };
  const key = createPublicKey({ key: header.jwk, format: "jwk" });
  const ok = verify("sha256", Buffer.from(`${h}.${p}`), { key, dsaEncoding: "ieee-p1363" }, Buffer.from(sig, "base64url"));
  assert.ok(ok, "the proof does not verify under the key in its own header");
  return JSON.parse(Buffer.from(p, "base64url").toString("utf8")) as { htm: string; htu: string; ath: string };
}

test("a session merchant sends its token and a proof on verify and settle", async () => {
  await withStandIn(async (standIn) => {
    const auth = await startStubAuth();
    const merchant = merchantWallet();
    try {
      await withMerchant(4110, sessionEnv(standIn, auth, merchant), async (url, output) => {
        assert.match(
          output(),
          new RegExp(`Session token for ${merchant.address}, sent on every facilitator call`),
          `expected the session boot line:\n${output()}`,
        );
        const res = await pay(url);
        assert.equal(res.status, 200, `expected the payment to be served:\n${await res.text()}\n${output()}`);

        assert.equal(auth.tokensIssued.length, 1, "one session covers the merchant's calls");
        const token = auth.tokensIssued[0];
        const calls = facilitatorCalls(standIn);
        assert.deepEqual(calls.map((c) => c.call), ["POST /x402/v1/verify", "POST /x402/v1/settle"]);
        for (const call of calls) {
          assert.equal(call.authorization, `DPoP ${token}`, `${call.call} went without the session token`);
          assert.ok(call.dpop, `${call.call} carried no proof`);
          const claims = verifiedProof(call.dpop);
          assert.equal(claims.htm, "POST");
          assert.equal(claims.htu, `${standIn.url}${call.call.split(" ")[1]}`, "the proof must name this call's URL");
          assert.equal(claims.ath, createHash("sha256").update(token).digest("base64url"));
          assert.equal(call.contentType, "application/json");
        }
        // The corridor lookup stays anonymous: it is the gateway's public defaults.
        const lookups = standIn.calls.filter((c) => c.call === "GET /v1/defaults");
        assert.ok(lookups.length > 0, "expected the corridor lookups");
        assert.deepEqual(lookups.filter((c) => c.authorization !== undefined || c.dpop !== undefined), []);
      });
    } finally {
      await auth.close();
    }
  });
});

test("without USE_SESSION_TOKEN no facilitator call carries a token", async () => {
  await withStandIn(async (standIn) => {
    await withMerchant(4111, realEnv(standIn, merchantWallet().address), async (url, output) => {
      assert.doesNotMatch(output(), /Session token/, `no session was asked for:\n${output()}`);
      const res = await pay(url);
      assert.equal(res.status, 200, `expected the payment to be served:\n${await res.text()}\n${output()}`);
      const calls = facilitatorCalls(standIn);
      assert.deepEqual(calls.map((c) => c.call), ["POST /x402/v1/verify", "POST /x402/v1/settle"]);
      for (const call of calls) {
        assert.equal(call.authorization, undefined, `${call.call} carried an Authorization header`);
        assert.equal(call.dpop, undefined, `${call.call} carried a DPoP proof`);
        assert.equal(call.contentType, "application/json");
      }
    });
  });
});

test("a session key that does not hold the payout address refuses to start", async () => {
  await withStandIn(async (standIn) => {
    const auth = await startStubAuth();
    const merchant = merchantWallet();
    const payout = merchantWallet().address;
    try {
      const result = await startupRefusal(4112, { ...sessionEnv(standIn, auth, merchant), DEST_ADDRESS: payout });
      assert.equal(result.exitCode, 1, `expected the merchant to refuse to start:\n${result.output}`);
      assert.match(
        result.output,
        new RegExp(`Refusing to start: MERCHANT_PRIVATE_KEY is the key of ${merchant.address}, not of the payout address in DEST_ADDRESS \\(${payout}\\)`),
        `expected the payout-key guard to fire:\n${result.output}`,
      );
      assert.equal(auth.noncesIssued, 0, "no session may be asked for with the wrong key");
      assert.deepEqual(standIn.calls, [], "nothing may reach the facilitator or gateway");
    } finally {
      await auth.close();
    }
  });
});

test("an authorization service that issues no session stops the merchant with No session token", async () => {
  await withStandIn(async (standIn) => {
    const auth = await startStubAuth({ refuse: true });
    try {
      const result = await startupRefusal(4113, sessionEnv(standIn, auth, merchantWallet()));
      assert.equal(result.exitCode, 1, `expected the merchant to exit non-zero:\n${result.output}`);
      assert.match(
        result.output,
        new RegExp(`No session token \\(503 SERVICE_UNAVAILABLE\\): the authorization service at ${auth.url} issued none`),
        `expected the refusal to be named:\n${result.output}`,
      );
      assert.doesNotMatch(result.output, /Merchant listening/, `the merchant must not serve:\n${result.output}`);
      assert.deepEqual(facilitatorCalls(standIn), []);
    } finally {
      await auth.close();
    }
  });
});

test("session mode refuses the in-process stub facilitator", async () => {
  const merchant = merchantWallet();
  const result = await startupRefusal(4114, {
    ...INHERITED,
    USE_STUB_FACILITATOR: "true",
    USE_SESSION_TOKEN: "true",
    MERCHANT_PRIVATE_KEY: merchant.key,
    CREDENTIAL_FILE: merchant.credentialFile,
    DEST_ADDRESS: merchant.address,
  });
  assert.equal(result.exitCode, 1, `expected the merchant to refuse to start:\n${result.output}`);
  assert.match(result.output, /Refusing to start: USE_SESSION_TOKEN=true needs USE_STUB_FACILITATOR=false/);
});

for (const [label, change, expected] of [
  ["no MERCHANT_PRIVATE_KEY", { MERCHANT_PRIVATE_KEY: undefined }, /needs MERCHANT_PRIVATE_KEY/],
  ["no CREDENTIAL_FILE", { CREDENTIAL_FILE: undefined }, /needs CREDENTIAL_FILE/],
  ["a CREDENTIAL_FILE that does not exist", { CREDENTIAL_FILE: path.join(HERE, "no-such-credential.json") }, /could not be read \(ENOENT\)/],
] as const) {
  test(`session mode with ${label} refuses to start`, async () => {
    await withStandIn(async (standIn) => {
      const auth = await startStubAuth();
      try {
        const result = await startupRefusal(4115, { ...sessionEnv(standIn, auth, merchantWallet()), ...change });
        assert.equal(result.exitCode, 1, `expected the merchant to refuse to start:\n${result.output}`);
        assert.match(result.output, /Refusing to start: /);
        assert.match(result.output, expected);
        assert.equal(auth.noncesIssued, 0, "no session may be asked for");
      } finally {
        await auth.close();
      }
    });
  });
}
