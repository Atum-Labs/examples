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

// The merchant's session mode (USE_SESSION_TOKEN=true), driven end to end against stand-ins this
// file owns: an authorization service (./stub-auth.ts) and a gateway that records the headers of
// every call. The merchant runs in real mode (USE_STUB_SUBMITTER=false), since the in-process stub
// makes no gateway call for a session to ride on, and the mpp-make-payments payer pays it.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MERCHANT_DIR = path.resolve(HERE, "..");
const CLIENT_DIR = path.resolve(HERE, "../../mpp-make-payments");
const NO_DOTENV = path.join(HERE, "no-such.env");
const BOOT_TIMEOUT_MS = Number(process.env.MERCHANT_BOOT_TIMEOUT_MS ?? 45_000);

const SOURCE = { network: "eip155:84532", asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", symbol: "USDC" };
const DEST = { network: "eip155:42431", asset: "0x20c0000000000000000000000000000000000000", symbol: "pathUSD" };

// Settings a developer's shell may export. Each case states the ones it uses: "unset" has to
// mean absent, not inherited.
const INHERITED = {
  USE_SESSION_TOKEN: undefined,
  MERCHANT_PRIVATE_KEY: undefined,
  CREDENTIAL_FILE: undefined,
  AUTH_URL: undefined,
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

interface GatewayCall {
  call: string;
  authorization: string | undefined;
  dpop: string | undefined;
}

interface StandIn {
  url: string;
  calls: GatewayCall[];
}

// GET /v1/defaults for both corridor chains, and POST /v1/payments answering a completed payout.
// Every request is recorded with the headers that carry a session.
async function withGateway(fn: (gateway: StandIn) => Promise<void>): Promise<void> {
  const calls: GatewayCall[] = [];
  const server = http.createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://localhost");
    req.resume();
    req.on("end", () => {
      calls.push({
        call: `${req.method} ${u.pathname}`,
        authorization: req.headers.authorization,
        dpop: req.headers.dpop as string | undefined,
      });
      const json = (body: unknown) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
      if (req.method === "GET" && u.pathname === "/v1/defaults") {
        const chainId = u.searchParams.get("chain_id");
        const token = chainId === SOURCE.network ? SOURCE : chainId === DEST.network ? DEST : undefined;
        if (!token) return res.writeHead(404).end();
        return json({
          chain_id: chainId,
          escrow_contract: "0x00000000000000000000000000000000000000e1",
          quote_selector: "0x00000000000000000000000000000000000000e2",
          fulfillment_proxy: "0x00000000000000000000000000000000000000e3",
          fulfillment_verifier: {
            account: "0x00000000000000000000000000000000000000e4",
            endpoint: "https://verifier.example.com/verify",
          },
          tokens: [{ symbol: token.symbol, address: token.asset, decimals: 6 }],
        });
      }
      if (req.method === "POST" && u.pathname === "/v1/payments") {
        return json({
          payment_id: `0x${randomBytes(32).toString("hex")}`,
          status: "completed",
          transactions: {
            deposit: { transaction_hash: `0x${"aa".repeat(32)}`, chain_id: SOURCE.network },
            fulfillment: { transaction_hash: `0x${"bb".repeat(32)}`, chain_id: DEST.network },
          },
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

const submissions = (gateway: StandIn) => gateway.calls.filter((c) => c.call === "POST /v1/payments");

// A payout wallet, its key, and a merchant credential issued to it on disk.
function merchantWallet(): { key: string; address: string; credentialFile: string } {
  const wallet = Wallet.createRandom();
  const credentialFile = path.join(mkdtempSync(path.join(tmpdir(), "mpp-merchant-session-")), "credential.json");
  writeFileSync(credentialFile, JSON.stringify(stubCredential(wallet.address)));
  return { key: wallet.privateKey, address: wallet.address, credentialFile };
}

function realEnv(gateway: StandIn, payout: string): Record<string, string | undefined> {
  return {
    ...INHERITED,
    USE_STUB_SUBMITTER: "false",
    GATEWAY_URL: gateway.url,
    MPP_SECRET_KEY: randomBytes(32).toString("hex"),
    DEST_ADDRESS: payout,
    SOURCE_NETWORK: SOURCE.network,
    SOURCE_ASSET: SOURCE.asset,
    DEST_NETWORK: DEST.network,
    DEST_ASSET: DEST.asset,
  };
}

function sessionEnv(gateway: StandIn, auth: StubAuth, merchant: ReturnType<typeof merchantWallet>) {
  return {
    ...realEnv(gateway, merchant.address),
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

interface Run {
  merchant: string;
  payer: string;
  payerExitCode: number;
}

// Boots the real-mode merchant, pays it once with the sibling payer, and returns both logs.
async function payMerchant(port: number, gateway: StandIn, env: Record<string, string | undefined>): Promise<Run> {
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
    const payer = await new Promise<{ exitCode: number; output: string }>((resolve, reject) => {
      const client = spawn(tsxBin(CLIENT_DIR), ["src/client.ts"], {
        cwd: CLIENT_DIR,
        env: {
          ...process.env,
          DOTENV_CONFIG_PATH: NO_DOTENV,
          MERCHANT_URL: `http://localhost:${port}/paid`,
          GATEWAY_URL: gateway.url,
          PRIVATE_KEY: `0x${randomBytes(32).toString("hex")}`,
          RPC_URL: "",
          PURCHASE_ID: "",
        },
      });
      let log = "";
      client.stdout.on("data", (chunk: Buffer) => (log += chunk.toString()));
      client.stderr.on("data", (chunk: Buffer) => (log += chunk.toString()));
      client.once("error", reject);
      client.once("exit", (code) => resolve({ exitCode: code ?? 1, output: log }));
    });
    return { merchant: output(), payer: payer.output, payerExitCode: payer.exitCode };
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

// A DPoP proof's claims, after checking it is signed by the key in its own header.
function verifiedProof(proof: string): { htm: string; htu: string; ath: string } {
  const [h, p, sig] = proof.split(".");
  const header = JSON.parse(Buffer.from(h, "base64url").toString("utf8")) as { jwk: JsonWebKey };
  const key = createPublicKey({ key: header.jwk, format: "jwk" });
  const ok = verify("sha256", Buffer.from(`${h}.${p}`), { key, dsaEncoding: "ieee-p1363" }, Buffer.from(sig, "base64url"));
  assert.ok(ok, "the proof does not verify under the key in its own header");
  return JSON.parse(Buffer.from(p, "base64url").toString("utf8")) as { htm: string; htu: string; ath: string };
}

test("a session merchant sends its token and a proof on every submission", async () => {
  await withGateway(async (gateway) => {
    const auth = await startStubAuth();
    const merchant = merchantWallet();
    try {
      const run = await payMerchant(4170, gateway, sessionEnv(gateway, auth, merchant));
      assert.equal(run.payerExitCode, 0, `payer exited non-zero:\n${run.payer}\n--- merchant ---\n${run.merchant}`);
      assert.match(
        run.merchant,
        new RegExp(`Session token for ${merchant.address}, sent on every gateway call`),
        `expected the session boot line:\n${run.merchant}`,
      );

      assert.equal(auth.tokensIssued.length, 1, "one session covers the merchant's calls");
      const token = auth.tokensIssued[0];
      const submitted = submissions(gateway);
      assert.equal(submitted.length, 1, `expected one submission:\n${run.merchant}`);
      for (const call of submitted) {
        assert.equal(call.authorization, `DPoP ${token}`, `${call.call} went without the session token`);
        assert.ok(call.dpop, `${call.call} carried no proof`);
        const claims = verifiedProof(call.dpop);
        assert.equal(claims.htm, "POST");
        assert.equal(claims.htu, `${gateway.url}/v1/payments`, "the proof must name this call's URL");
        assert.equal(claims.ath, createHash("sha256").update(token).digest("base64url"));
      }
    } finally {
      await auth.close();
    }
  });
});

test("without USE_SESSION_TOKEN no submission carries a token", async () => {
  await withGateway(async (gateway) => {
    const run = await payMerchant(4171, gateway, realEnv(gateway, merchantWallet().address));
    assert.equal(run.payerExitCode, 0, `payer exited non-zero:\n${run.payer}\n--- merchant ---\n${run.merchant}`);
    assert.doesNotMatch(run.merchant, /Session token/, `no session was asked for:\n${run.merchant}`);
    const submitted = submissions(gateway);
    assert.equal(submitted.length, 1, `expected one submission:\n${run.merchant}`);
    // The payer's Authorization: Payment credential goes to the merchant, never on to the gateway.
    assert.deepEqual(gateway.calls.filter((c) => c.authorization !== undefined || c.dpop !== undefined), []);
  });
});

test("a session key that does not hold the payout address refuses to start", async () => {
  await withGateway(async (gateway) => {
    const auth = await startStubAuth();
    const merchant = merchantWallet();
    const payout = merchantWallet().address;
    try {
      const result = await startupRefusal(4172, { ...sessionEnv(gateway, auth, merchant), DEST_ADDRESS: payout });
      assert.equal(result.exitCode, 1, `expected the merchant to refuse to start:\n${result.output}`);
      assert.match(
        result.output,
        new RegExp(`Refusing to start: MERCHANT_PRIVATE_KEY is the key of ${merchant.address}, not of the payout address in DEST_ADDRESS \\(${payout}\\)`),
        `expected the payout-key guard to fire:\n${result.output}`,
      );
      assert.equal(auth.noncesIssued, 0, "no session may be asked for with the wrong key");
      assert.deepEqual(gateway.calls, [], "nothing may reach the gateway");
    } finally {
      await auth.close();
    }
  });
});

test("an authorization service that issues no session stops the merchant with No session token", async () => {
  await withGateway(async (gateway) => {
    const auth = await startStubAuth({ refuse: true });
    try {
      const result = await startupRefusal(4173, sessionEnv(gateway, auth, merchantWallet()));
      assert.equal(result.exitCode, 1, `expected the merchant to exit non-zero:\n${result.output}`);
      assert.match(
        result.output,
        new RegExp(`No session token \\(503 SERVICE_UNAVAILABLE\\): the authorization service at ${auth.url} issued none`),
        `expected the refusal to be named:\n${result.output}`,
      );
      assert.doesNotMatch(result.output, /Merchant listening/, `the merchant must not serve:\n${result.output}`);
      assert.deepEqual(gateway.calls, [], "nothing may reach the gateway");
    } finally {
      await auth.close();
    }
  });
});

test("session mode refuses the in-process stub submitter", async () => {
  const merchant = merchantWallet();
  const result = await startupRefusal(4174, {
    ...INHERITED,
    USE_STUB_SUBMITTER: "true",
    USE_SESSION_TOKEN: "true",
    MERCHANT_PRIVATE_KEY: merchant.key,
    CREDENTIAL_FILE: merchant.credentialFile,
    DEST_ADDRESS: merchant.address,
  });
  assert.equal(result.exitCode, 1, `expected the merchant to refuse to start:\n${result.output}`);
  assert.match(result.output, /Refusing to start: USE_SESSION_TOKEN=true needs USE_STUB_SUBMITTER=false/);
});

for (const [label, change, expected] of [
  ["no MERCHANT_PRIVATE_KEY", { MERCHANT_PRIVATE_KEY: undefined }, /needs MERCHANT_PRIVATE_KEY/],
  ["no CREDENTIAL_FILE", { CREDENTIAL_FILE: undefined }, /needs CREDENTIAL_FILE/],
  ["a CREDENTIAL_FILE that does not exist", { CREDENTIAL_FILE: path.join(HERE, "no-such-credential.json") }, /could not be read \(ENOENT\)/],
] as const) {
  test(`session mode with ${label} refuses to start`, async () => {
    await withGateway(async (gateway) => {
      const auth = await startStubAuth();
      try {
        const result = await startupRefusal(4175, { ...sessionEnv(gateway, auth, merchantWallet()), ...change });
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
