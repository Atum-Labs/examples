/*
 * Copyright (c) 2026 Atum Labs, Inc.
 * SPDX-License-Identifier: MIT
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { ethers } from "ethers";
import { Credential } from "mppx";
import { Mppx } from "mppx/server";
import {
  registerServer,
  buildChargeChallenge,
  type AtumEscrowCorridor,
  type PaymentSubmitter,
} from "@atumlabs/mppx-atum-escrow/server";

// The payer with RPC_URL set: before it presents a credential it must (a) refuse a challenge
// its trust source does not vouch for, or one priced above its spend cap, without touching the
// chain at all; (b) check that RPC_URL is the challenge's source chain; and (c) make sure the
// source token is approved to Permit2, waiting for the approval to confirm. A credential
// presented before the approval lands can be settled against an allowance that is not there,
// and no approval may ever be sent on behalf of a challenge nobody vouched for.
//
// The merchant, its trust source and a JSON-RPC node all run in this process and write to one
// event log, so "before" and "never" are read straight off the order of what each one saw.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLIENT_DIR = path.resolve(HERE, "..");
const NO_DOTENV = path.join(HERE, "no-such.env");

// Bounds every run: a payer that hangs (on a confirmation that never comes, say) fails the
// test with its output instead of stalling the suite.
const CLIENT_TIMEOUT_MS = 60_000;
const TEST_TIMEOUT_MS = 90_000;

// Base Sepolia USDC -> Tempo Moderato pathUSD, the example merchant's shipped corridor.
const SOURCE_CHAIN_ID = 84532n;
const SOURCE_NETWORK = `eip155:${SOURCE_CHAIN_ID}`;
const SOURCE_ASSET = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const DEST_NETWORK = "eip155:42431";
const DEST_ASSET = "0x20c0000000000000000000000000000000000000";
const FULFILLMENT_AMOUNT = "50000";
// Permit2's canonical deployment, at the same address on every EVM chain. The payer's
// deposit is pulled through it, so it is the spender the source token must be approved to.
const PERMIT2 = "0x000000000022D473030F116dDEE9F6B43aC78BA3";

const ERC20 = new ethers.Interface([
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
]);
const ALLOWANCE_SELECTOR = ERC20.getFunction("allowance")!.selector;
const APPROVE_SELECTOR = ERC20.getFunction("approve")!.selector;

function tsxBin(dir: string): string {
  return path.join(dir, "node_modules", ".bin", "tsx");
}

function randomPrivateKey(): string {
  return `0x${randomBytes(32).toString("hex")}`;
}

function sameAddress(a: string | undefined, b: string | undefined): boolean {
  return a !== undefined && b !== undefined && a.toLowerCase() === b.toLowerCase();
}

// --- shared event log ------------------------------------------------------

type LogEvent =
  | { seq: number; at: number; kind: "rpc"; method: string; params: unknown[] }
  | { seq: number; at: number; kind: "receipt-served"; hash: string }
  | { seq: number; at: number; kind: "merchant"; authorization?: string }
  | { seq: number; at: number; kind: "gateway"; chainId: string | null };

type NewEvent =
  | { kind: "rpc"; method: string; params: unknown[] }
  | { kind: "receipt-served"; hash: string }
  | { kind: "merchant"; authorization?: string }
  | { kind: "gateway"; chainId: string | null };

// `seq` orders events that land in the same millisecond; `at` is wall-clock time, which is
// what a credential's absolute deadlines are compared against.
class EventLog {
  readonly events: LogEvent[] = [];
  record(event: NewEvent): LogEvent {
    const entry = { ...event, seq: this.events.length, at: Date.now() } as LogEvent;
    this.events.push(entry);
    return entry;
  }
  rpc(method?: string): Extract<LogEvent, { kind: "rpc" }>[] {
    return this.events.filter(
      (e): e is Extract<LogEvent, { kind: "rpc" }> => e.kind === "rpc" && (method === undefined || e.method === method),
    );
  }
  credentialRequests(): Extract<LogEvent, { kind: "merchant" }>[] {
    return this.events.filter(
      (e): e is Extract<LogEvent, { kind: "merchant" }> => e.kind === "merchant" && Boolean(e.authorization),
    );
  }
  merchantRequests(): Extract<LogEvent, { kind: "merchant" }>[] {
    return this.events.filter((e): e is Extract<LogEvent, { kind: "merchant" }> => e.kind === "merchant");
  }
  receiptsServed(): Extract<LogEvent, { kind: "receipt-served" }>[] {
    return this.events.filter((e): e is Extract<LogEvent, { kind: "receipt-served" }> => e.kind === "receipt-served");
  }
  gatewayLookups(): number {
    return this.events.filter((e) => e.kind === "gateway").length;
  }
  describe(): string {
    return this.events
      .map((e) => {
        if (e.kind === "rpc") return `#${e.seq} rpc ${e.method}`;
        if (e.kind === "merchant") return `#${e.seq} merchant ${e.authorization ? "(credential)" : "(no credential)"}`;
        if (e.kind === "gateway") return `#${e.seq} gateway /v1/defaults ${e.chainId}`;
        return `#${e.seq} receipt served ${e.hash}`;
      })
      .join("\n");
  }
}

// --- servers ----------------------------------------------------------------

async function listen(server: http.Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return `http://127.0.0.1:${port}`;
}

async function closeServer(server: http.Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk: Buffer) => (body += chunk.toString()));
    req.once("end", () => resolve(body));
    req.once("error", reject);
  });
}

interface CorridorOptions {
  markupBps: number;
  quoteDeadlineSeconds: number;
}

// Placeholder corridor addresses, as the example merchant's stub uses: nothing settles, and
// the trust source below vouches for exactly these unless a test says otherwise.
function corridorFor(options: CorridorOptions): AtumEscrowCorridor {
  return {
    destination: {
      network: DEST_NETWORK,
      asset: DEST_ASSET,
      account: "0x000000000000000000000000000000000000dEaD",
      symbol: "pathUSD",
      decimals: 6,
    },
    fulfillmentProxy: "0x0000000000000000000000000000000000000007",
    markupBps: options.markupBps,
    quoteDeadlineSeconds: options.quoteDeadlineSeconds,
    fulfillmentDeadlineSeconds: 120,
    sources: [
      {
        network: SOURCE_NETWORK,
        assets: [{ address: SOURCE_ASSET, symbol: "USDC", decimals: 6 }],
        escrow: "0x0000000000000000000000000000000000000004",
        reserver: "0x0000000000000000000000000000000000000005",
        releaser: "0x0000000000000000000000000000000000000006",
        fulfillmentVerifierEndpoint: "https://verifier.example/verify",
      },
    ],
  };
}

// Settles every payment on its first attempt with placeholder transactions, so a credential
// the merchant accepts completes the purchase with no gateway behind it.
function completingSubmitter(): PaymentSubmitter {
  return {
    async submit(request) {
      const requestId = request.request_id ?? "req_stub";
      return {
        payment_id: `pay_stub_${createHash("sha256").update(requestId).digest("hex").slice(0, 32)}`,
        status: "completed",
        transactions: {
          deposit: { transaction_hash: `0x${"11".repeat(32)}`, chain_id: SOURCE_NETWORK },
          fulfillment: { transaction_hash: `0x${"22".repeat(32)}`, chain_id: DEST_NETWORK },
        },
      };
    },
  };
}

interface Merchant {
  server: http.Server;
  /** The source amount the merchant's challenge asks for, in the source token's smallest units. */
  challengeAmount(): string;
}

// The example merchant's route, reduced to what a payer sees: a 402 atum-escrow challenge
// naming the purchase from the URL, verified and settled through a stub submitter.
function merchantServer(corridor: AtumEscrowCorridor, log: EventLog): Merchant {
  const mppx = Mppx.create({
    realm: "mpp.example.com",
    secretKey: randomBytes(32).toString("hex"),
    methods: [registerServer({ submitter: completingSubmitter(), settleAt: "finalizing" })],
  });
  const source = corridor.sources[0];
  let amount = "";
  const server = http.createServer(async (req, res) => {
    const urlPath = (req.url ?? "").split("?")[0];
    if (!urlPath.startsWith("/paid/")) {
      res.writeHead(404).end();
      return;
    }
    log.record({ kind: "merchant", authorization: req.headers.authorization });
    try {
      const { request, meta } = buildChargeChallenge(
        corridor,
        { network: source.network, asset: source.assets[0].address },
        FULFILLMENT_AMOUNT,
        { intentId: decodeURIComponent(urlPath.slice("/paid/".length)) },
      );
      amount = request.source.amount;
      const route = Mppx.toNodeListener(async (input) =>
        mppx.compose(["atum-escrow/charge", { ...request, meta }])(input),
      );
      const result = await route(req, res);
      if (result.status === 402) return;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ status: "fulfilled" }));
    } catch (err) {
      if (!res.headersSent) res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: String((err as Error)?.message ?? err) }));
    }
  });
  return { server, challengeAmount: () => amount };
}

// The payer's trust source: GET /v1/defaults for one chain, in the gateway's shape, built
// from the same corridor the merchant charges with. `vouchedEscrow` replaces the source
// escrow it vouches for, leaving every other anchor and token identical, so the escrow is the
// only thing a payer can object to.
function gatewayServer(corridor: AtumEscrowCorridor, log: EventLog, vouchedEscrow?: string): http.Server {
  const source = corridor.sources[0];
  return http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://gateway");
    const chainId = url.searchParams.get("chain_id");
    log.record({ kind: "gateway", chainId });
    if (req.method !== "GET" || url.pathname !== "/v1/defaults" || !chainId) {
      res.writeHead(404).end();
      return;
    }
    const tokens = [
      ...(chainId === source.network
        ? source.assets.map(({ address, symbol, decimals }) => ({ address, symbol, decimals }))
        : []),
      ...(chainId === corridor.destination.network
        ? [{ address: corridor.destination.asset, symbol: corridor.destination.symbol, decimals: corridor.destination.decimals }]
        : []),
    ];
    if (tokens.length === 0) {
      res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: "unknown chain" }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({
        chain_id: chainId,
        escrow_contract: vouchedEscrow ?? source.escrow,
        quote_selector: source.reserver,
        fulfillment_proxy: corridor.fulfillmentProxy,
        fulfillment_verifier: { account: source.releaser, endpoint: source.fulfillmentVerifierEndpoint },
        tokens,
      }),
    );
  });
}

interface RpcBehaviour {
  /** What eth_chainId answers. */
  chainId: bigint;
  /**
   * What allowance(owner, Permit2) on the source token answers until an approval of it is mined;
   * from then on it answers the mined approval's amount, as a real chain would.
   */
  allowance: bigint;
  /** How long after a broadcast its receipt is withheld (eth_getTransactionReceipt answers null). */
  receiptDelayMs?: number;
  /** Refuse every eth_sendRawTransaction with a JSON-RPC error. */
  rejectSend?: boolean;
}

interface RpcCall {
  jsonrpc?: string;
  id?: unknown;
  method: string;
  params?: unknown[];
}

const hex = (n: bigint | number): string => `0x${BigInt(n).toString(16)}`;

// A JSON-RPC node with just enough of Ethereum to read an allowance and send, mine and
// confirm signed transactions. The head advances with time so a confirmation can be
// counted. A transaction counts as mined once its receipt has been served: from then on its
// nonce is used and, if it approved Permit2 on the source token, the allowance reads as that
// approval. Without this, a payer that legitimately re-reads chain state after its approval
// confirmed (re-attempting a purchase whose quote window lapsed, say) would see allowance 0
// again and be pushed into a second approval no real chain would ask for. ethers batches
// calls into JSON arrays, so every element is recorded and an array is answered with an array.
function rpcServer(behaviour: RpcBehaviour, log: EventLog): http.Server {
  const startedAt = Date.now();
  const head = () => 100n + BigInt(Math.floor((Date.now() - startedAt) / 250));
  const blockHash = (n: bigint) => ethers.keccak256(ethers.toBeHex(n, 32));
  const sent = new Map<string, { raw: string; sentAt: number; minedAt?: bigint }>();
  let approvedAllowance: bigint | undefined;

  const minedFrom = (account: string): ethers.Transaction[] =>
    [...sent.values()]
      .filter((entry) => entry.minedAt !== undefined)
      .map((entry) => ethers.Transaction.from(entry.raw))
      .filter((tx) => sameAddress(tx.from ?? undefined, account));

  const recordMined = (tx: ethers.Transaction): void => {
    if (!sameAddress(tx.to ?? undefined, SOURCE_ASSET) || !tx.data.startsWith(APPROVE_SELECTOR)) return;
    const [spender, amount] = ERC20.decodeFunctionData("approve", tx.data);
    if (sameAddress(spender as string, PERMIT2)) approvedAllowance = amount as bigint;
  };

  const block = (n: bigint) => ({
    number: hex(n),
    hash: blockHash(n),
    parentHash: blockHash(n - 1n),
    timestamp: hex(1_700_000_000n + n * 2n),
    nonce: "0x0000000000000000",
    difficulty: "0x0",
    gasLimit: hex(30_000_000),
    gasUsed: "0x0",
    miner: ethers.ZeroAddress,
    extraData: "0x",
    baseFeePerGas: hex(1_000_000_000),
    sha3Uncles: ethers.ZeroHash,
    stateRoot: ethers.ZeroHash,
    receiptsRoot: ethers.ZeroHash,
    transactionsRoot: ethers.ZeroHash,
    mixHash: ethers.ZeroHash,
    logsBloom: `0x${"00".repeat(256)}`,
    size: "0x200",
    uncles: [],
    transactions: [],
  });

  function answer(call: RpcCall): { result: unknown } | { error: { code: number; message: string } } {
    const params = call.params ?? [];
    switch (call.method) {
      case "eth_chainId":
        return { result: hex(behaviour.chainId) };
      case "net_version":
        return { result: behaviour.chainId.toString() };
      case "eth_blockNumber":
        return { result: hex(head()) };
      case "eth_getBlockByNumber": {
        const tag = params[0];
        const n = typeof tag === "string" && tag.startsWith("0x") ? BigInt(tag) : head();
        return { result: block(n) };
      }
      case "eth_getTransactionCount": {
        const mined = minedFrom(String(params[0]));
        return { result: hex(mined.reduce((next, tx) => (tx.nonce >= next ? tx.nonce + 1 : next), 0)) };
      }
      case "eth_estimateGas":
        return { result: hex(60_000) };
      case "eth_maxPriorityFeePerGas":
        return { result: hex(1_000_000_000) };
      case "eth_gasPrice":
        return { result: hex(2_000_000_000) };
      case "eth_feeHistory":
        return {
          result: {
            oldestBlock: hex(head() - 1n),
            baseFeePerGas: [hex(1_000_000_000), hex(1_000_000_000)],
            gasUsedRatio: [0.5],
            reward: [[hex(1_000_000_000)]],
          },
        };
      case "eth_call": {
        const call = params[0] as { to?: string; data?: string; input?: string } | undefined;
        const data = call?.data ?? call?.input ?? "";
        if (data.startsWith(ALLOWANCE_SELECTOR)) {
          return {
            result: ethers.AbiCoder.defaultAbiCoder().encode(["uint256"], [approvedAllowance ?? behaviour.allowance]),
          };
        }
        // The corridor token is USDC, which lets a nonzero allowance be overwritten in one
        // approve. Answering the simulated approve with success models that token; a revert
        // here would model one that requires a reset to zero first, and add a second send.
        if (sameAddress(call?.to, SOURCE_ASSET) && data.startsWith(APPROVE_SELECTOR)) {
          return { result: ethers.AbiCoder.defaultAbiCoder().encode(["bool"], [true]) };
        }
        return { error: { code: -32000, message: "execution reverted" } };
      }
      case "eth_sendRawTransaction": {
        if (behaviour.rejectSend) {
          return { error: { code: -32000, message: "insufficient funds for gas * price + value" } };
        }
        const raw = String(params[0]);
        const hash = ethers.keccak256(raw);
        sent.set(hash, { raw, sentAt: Date.now() });
        return { result: hash };
      }
      case "eth_getTransactionByHash": {
        const entry = sent.get(String(params[0]));
        if (!entry) return { result: null };
        const tx = ethers.Transaction.from(entry.raw);
        return {
          result: {
            hash: tx.hash,
            from: tx.from,
            to: tx.to,
            nonce: hex(tx.nonce),
            gas: hex(tx.gasLimit),
            maxFeePerGas: tx.maxFeePerGas === null ? null : hex(tx.maxFeePerGas),
            maxPriorityFeePerGas: tx.maxPriorityFeePerGas === null ? null : hex(tx.maxPriorityFeePerGas),
            gasPrice: hex(tx.gasPrice ?? tx.maxFeePerGas ?? 0n),
            value: hex(tx.value),
            input: tx.data,
            chainId: hex(tx.chainId),
            type: hex(tx.type ?? 2),
            v: hex(tx.signature?.v ?? 27),
            r: tx.signature?.r ?? ethers.ZeroHash,
            s: tx.signature?.s ?? ethers.ZeroHash,
            blockHash: entry.minedAt === undefined ? null : blockHash(entry.minedAt),
            blockNumber: entry.minedAt === undefined ? null : hex(entry.minedAt),
            transactionIndex: entry.minedAt === undefined ? null : "0x0",
            accessList: [],
          },
        };
      }
      case "eth_getTransactionReceipt": {
        const hash = String(params[0]);
        const entry = sent.get(hash);
        if (!entry || Date.now() - entry.sentAt < (behaviour.receiptDelayMs ?? 0)) return { result: null };
        const tx = ethers.Transaction.from(entry.raw);
        if (entry.minedAt === undefined) {
          entry.minedAt = head();
          recordMined(tx);
        }
        log.record({ kind: "receipt-served", hash });
        return {
          result: {
            transactionHash: hash,
            transactionIndex: "0x0",
            blockHash: blockHash(entry.minedAt),
            blockNumber: hex(entry.minedAt),
            from: tx.from,
            to: tx.to,
            cumulativeGasUsed: hex(46_000),
            gasUsed: hex(46_000),
            effectiveGasPrice: hex(2_000_000_000),
            contractAddress: null,
            logs: [],
            logsBloom: `0x${"00".repeat(256)}`,
            status: "0x1",
            type: hex(tx.type ?? 2),
          },
        };
      }
      default:
        return { error: { code: -32601, message: `method ${call.method} is not served by this test node` } };
    }
  }

  return http.createServer(async (req, res) => {
    const body = await readBody(req);
    let parsed: RpcCall | RpcCall[];
    try {
      parsed = JSON.parse(body) as RpcCall | RpcCall[];
    } catch {
      res.writeHead(400).end();
      return;
    }
    const reply = (call: RpcCall) => {
      log.record({ kind: "rpc", method: call.method, params: call.params ?? [] });
      return { jsonrpc: "2.0", id: call.id ?? null, ...answer(call) };
    };
    const out = Array.isArray(parsed) ? parsed.map(reply) : reply(parsed);
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(out));
  });
}

// --- the payer ----------------------------------------------------------------

interface RunResult {
  exitCode: number;
  output: string;
  timedOut: boolean;
}

function runClient(env: Record<string, string>): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const client = spawn(tsxBin(CLIENT_DIR), ["src/client.ts"], {
      cwd: CLIENT_DIR,
      env: { ...process.env, DOTENV_CONFIG_PATH: NO_DOTENV, PURCHASE_ID: "", ...env },
    });
    let output = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      client.kill("SIGKILL");
    }, CLIENT_TIMEOUT_MS);
    client.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
    client.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
    client.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    client.once("exit", (code) => {
      clearTimeout(timer);
      resolve({ exitCode: code ?? 1, output, timedOut });
    });
  });
}

interface World {
  run: RunResult;
  log: EventLog;
  account: string;
  challengeAmount: string;
  /** The run's output and the event log, for failure messages. */
  context: string;
}

interface WorldOptions {
  rpc: RpcBehaviour;
  markupBps?: number;
  quoteDeadlineSeconds?: number;
  vouchedEscrow?: string;
}

async function payWithRpc(options: WorldOptions): Promise<World> {
  const log = new EventLog();
  const corridor = corridorFor({
    markupBps: options.markupBps ?? 300,
    quoteDeadlineSeconds: options.quoteDeadlineSeconds ?? 3,
  });
  const merchant = merchantServer(corridor, log);
  const gateway = gatewayServer(corridor, log, options.vouchedEscrow);
  const rpc = rpcServer(options.rpc, log);
  try {
    const [merchantUrl, gatewayUrl, rpcUrl] = await Promise.all([
      listen(merchant.server),
      listen(gateway),
      listen(rpc),
    ]);
    const privateKey = randomPrivateKey();
    const run = await runClient({
      PRIVATE_KEY: privateKey,
      MERCHANT_URL: `${merchantUrl}/paid`,
      RPC_URL: rpcUrl,
      GATEWAY_URL: gatewayUrl,
    });
    assert.equal(run.timedOut, false, `the payer did not finish within ${CLIENT_TIMEOUT_MS}ms:\n${run.output}`);
    return {
      run,
      log,
      account: new ethers.Wallet(privateKey).address,
      challengeAmount: merchant.challengeAmount(),
      context: `--- payer output ---\n${run.output}\n--- event log ---\n${log.describe()}`,
    };
  } finally {
    await Promise.all([closeServer(merchant.server), closeServer(gateway), closeServer(rpc)]);
  }
}

function assertPaid(world: World): void {
  assert.equal(world.run.exitCode, 0, `the payer exited non-zero:\n${world.context}`);
  assert.match(world.run.output, /Status: 200/, `expected a 200 response:\n${world.context}`);
  assert.match(world.run.output, /Payment-Receipt header: present/, `expected a Payment-Receipt header:\n${world.context}`);
}

function assertNoCredentialPresented(world: World): void {
  assert.ok(
    world.log.merchantRequests().length >= 1,
    `the payer must have asked the merchant for the resource:\n${world.context}`,
  );
  assert.equal(
    world.log.credentialRequests().length,
    0,
    `the merchant must receive no request carrying a credential:\n${world.context}`,
  );
}

// --- refusals that must not touch the chain ------------------------------------

test(
  "an escrow the trust source does not vouch for is refused before any RPC request",
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    const untrustedEscrow = "0x00000000000000000000000000000000000000bA";
    // Guard the premise: the trust source must disagree with the challenge's escrow.
    assert.ok(!sameAddress(untrustedEscrow, corridorFor({ markupBps: 300, quoteDeadlineSeconds: 3 }).sources[0].escrow));

    // A sufficient allowance means a correct payer has no reason to send anything; any RPC
    // request at all shows it read the chain on behalf of a challenge it then refused.
    const world = await payWithRpc({
      rpc: { chainId: SOURCE_CHAIN_ID, allowance: ethers.MaxUint256 },
      vouchedEscrow: untrustedEscrow,
    });

    assert.notEqual(world.run.exitCode, 0, `expected the payer to refuse:\n${world.context}`);
    assert.match(world.run.output, /extra\.escrow/, `expected the refusal to name the field:\n${world.context}`);
    assert.match(world.run.output, /not trusted/, `expected an untrusted-escrow refusal:\n${world.context}`);
    assert.ok(world.log.gatewayLookups() >= 1, `the payer must have consulted its trust source:\n${world.context}`);
    assertNoCredentialPresented(world);
    assert.equal(world.log.rpc().length, 0, `a refused challenge must cause no RPC request:\n${world.context}`);
  },
);

test(
  "a source amount above the payer's spend cap is refused before any RPC request",
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    // 10% over fulfillmentAmount, against the payer's default 5% bound; the trust source
    // vouches for everything else in the challenge.
    const world = await payWithRpc({
      rpc: { chainId: SOURCE_CHAIN_ID, allowance: ethers.MaxUint256 },
      markupBps: 1000,
    });

    assert.notEqual(world.run.exitCode, 0, `expected the payer to refuse:\n${world.context}`);
    assert.match(world.run.output, /exceeds/, `expected a spend-cap refusal:\n${world.context}`);
    assertNoCredentialPresented(world);
    assert.equal(world.log.rpc().length, 0, `a refused challenge must cause no RPC request:\n${world.context}`);
  },
);

// --- approval ordering ------------------------------------------------------------

test(
  "an allowance exactly equal to the challenge's source amount sends nothing and is read before the credential is presented",
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    // Equal is enough. An unlimited allowance would also pass a payer whose threshold is
    // overstated by a single base unit, or that compares strictly where it should not; an
    // allowance sitting exactly on the source amount is the only fixture that tells them
    // apart. The source amount is derived from the same corridor the merchant charges with,
    // before the payer runs.
    const corridor = corridorFor({ markupBps: 300, quoteDeadlineSeconds: 3 });
    const sourceAmount = BigInt(
      buildChargeChallenge(
        corridor,
        { network: corridor.sources[0].network, asset: corridor.sources[0].assets[0].address },
        FULFILLMENT_AMOUNT,
        { intentId: "boundary" },
      ).request.source.amount,
    );
    const world = await payWithRpc({ rpc: { chainId: SOURCE_CHAIN_ID, allowance: sourceAmount } });

    assert.ok(world.challengeAmount !== "", `the merchant must have issued a challenge:\n${world.context}`);
    assert.equal(
      BigInt(world.challengeAmount),
      sourceAmount,
      `the allowance must equal the source amount the challenge named:\n${world.context}`,
    );

    assertPaid(world);
    assert.equal(world.log.rpc("eth_sendRawTransaction").length, 0, `nothing needed sending:\n${world.context}`);

    const allowanceReads = world.log.rpc("eth_call").filter((e) => {
      const call = e.params[0] as { to?: string; data?: string; input?: string } | undefined;
      const data = call?.data ?? call?.input ?? "";
      if (!sameAddress(call?.to, SOURCE_ASSET) || !data.startsWith(ALLOWANCE_SELECTOR)) return false;
      const [owner, spender] = ERC20.decodeFunctionData("allowance", data);
      return sameAddress(owner as string, world.account) && sameAddress(spender as string, PERMIT2);
    });
    assert.ok(
      allowanceReads.length >= 1,
      `the payer must read its source-token allowance to Permit2:\n${world.context}`,
    );

    const [firstCredential] = world.log.credentialRequests();
    assert.ok(firstCredential, `the merchant must receive a credential:\n${world.context}`);
    const late = world.log.rpc().filter((e) => e.seq > firstCredential.seq);
    assert.deepEqual(
      late.map((e) => e.method),
      [],
      `every RPC request must come before the credential is presented:\n${world.context}`,
    );
  },
);

test(
  "a zero allowance is approved to Permit2 and confirmed before a fresh credential is presented",
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    // A 1s quote window and a receipt held back for longer: a credential signed before the
    // approval confirmed would carry a quote deadline that is already past by then.
    const world = await payWithRpc({
      rpc: { chainId: SOURCE_CHAIN_ID, allowance: 0n, receiptDelayMs: 1_800 },
      quoteDeadlineSeconds: 1,
    });

    assertPaid(world);

    const sends = world.log.rpc("eth_sendRawTransaction");
    assert.equal(sends.length, 1, `expected exactly one transaction:\n${world.context}`);
    const tx = ethers.Transaction.from(String(sends[0].params[0]));
    assert.ok(sameAddress(tx.from ?? undefined, world.account), `the approval must come from PRIVATE_KEY's account:\n${world.context}`);
    assert.ok(sameAddress(tx.to ?? undefined, SOURCE_ASSET), `the approval must be sent to the source token:\n${world.context}`);
    assert.equal(tx.chainId, SOURCE_CHAIN_ID, `the approval must be signed for the source chain:\n${world.context}`);
    const [spender, amount] = ERC20.decodeFunctionData("approve", tx.data);
    assert.ok(sameAddress(spender as string, PERMIT2), `the approval must name Permit2 as spender:\n${world.context}`);
    assert.ok(world.challengeAmount !== "", `the merchant must have issued a challenge:\n${world.context}`);
    assert.ok(
      (amount as bigint) >= BigInt(world.challengeAmount),
      `the approval (${amount}) must cover the challenge's source amount (${world.challengeAmount}):\n${world.context}`,
    );

    const [receipt] = world.log.receiptsServed();
    assert.ok(receipt, `the approval's receipt must have been served:\n${world.context}`);
    assert.equal(receipt.hash, ethers.keccak256(String(sends[0].params[0])), `the receipt must be the approval's:\n${world.context}`);

    // A payer that signs before its approval confirms gets refused, signs again and still
    // completes; checking only the accepted credential would let that wasted, already-expired
    // attempt through. So the purchase must complete on the first credential presented, and
    // every credential the merchant sees is held to the freshness rule.
    const credentials = world.log.credentialRequests();
    assert.equal(
      credentials.length,
      1,
      `the purchase must complete on the first credential presented, with no re-attempt:\n${world.context}`,
    );
    for (const [index, presented] of credentials.entries()) {
      assert.ok(
        presented.seq > receipt.seq,
        `credential #${index} must be presented after the approval is confirmed:\n${world.context}`,
      );
      const credential = Credential.deserialize<{ paymentRequest: { quote_deadline?: unknown } }>(presented.authorization!);
      const quoteDeadline = credential.payload.paymentRequest.quote_deadline;
      assert.equal(typeof quoteDeadline, "string", `credential #${index} must carry a quote_deadline:\n${world.context}`);
      const deadlineMs = Date.parse(quoteDeadline as string);
      assert.ok(!Number.isNaN(deadlineMs), `credential #${index} quote_deadline must be a date-time, got ${String(quoteDeadline)}`);
      assert.ok(
        deadlineMs > receipt.at,
        `credential #${index} quote_deadline ${quoteDeadline} must be later than the confirmation at ${new Date(receipt.at).toISOString()}:\n${world.context}`,
      );
    }
  },
);

test(
  "an allowance below the challenge's source amount is approved to Permit2 and confirmed before the credential is presented",
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    // A nonzero allowance is not the same as enough: even one base unit short of the
    // challenge's source amount leaves the deposit short, so the payer must treat it like no
    // allowance at all. Sitting at the boundary is what catches a payer comparing against any
    // understated threshold, such as the fulfillment amount. The source amount is derived from
    // the same corridor the merchant charges with, before the payer runs.
    const corridor = corridorFor({ markupBps: 300, quoteDeadlineSeconds: 3 });
    const sourceAmount = BigInt(
      buildChargeChallenge(
        corridor,
        { network: corridor.sources[0].network, asset: corridor.sources[0].assets[0].address },
        FULFILLMENT_AMOUNT,
        { intentId: "boundary" },
      ).request.source.amount,
    );
    const shortAllowance = sourceAmount - 1n;
    const world = await payWithRpc({ rpc: { chainId: SOURCE_CHAIN_ID, allowance: shortAllowance } });

    assert.ok(world.challengeAmount !== "", `the merchant must have issued a challenge:\n${world.context}`);
    assert.equal(
      BigInt(world.challengeAmount),
      sourceAmount,
      `the allowance must sit one base unit below the source amount the challenge named:\n${world.context}`,
    );
    assert.ok(
      shortAllowance > 0n && shortAllowance < BigInt(world.challengeAmount),
      `the premise needs a nonzero allowance below the source amount (${world.challengeAmount})`,
    );

    assertPaid(world);

    const sends = world.log.rpc("eth_sendRawTransaction");
    assert.equal(sends.length, 1, `expected exactly one transaction:\n${world.context}`);
    const tx = ethers.Transaction.from(String(sends[0].params[0]));
    assert.ok(sameAddress(tx.from ?? undefined, world.account), `the approval must come from PRIVATE_KEY's account:\n${world.context}`);
    assert.ok(sameAddress(tx.to ?? undefined, SOURCE_ASSET), `the approval must be sent to the source token:\n${world.context}`);
    assert.equal(tx.chainId, SOURCE_CHAIN_ID, `the approval must be signed for the source chain:\n${world.context}`);
    const [spender, amount] = ERC20.decodeFunctionData("approve", tx.data);
    assert.ok(sameAddress(spender as string, PERMIT2), `the approval must name Permit2 as spender:\n${world.context}`);
    assert.ok(
      (amount as bigint) >= BigInt(world.challengeAmount),
      `the approval (${amount}) must cover the challenge's source amount (${world.challengeAmount}):\n${world.context}`,
    );

    const [receipt] = world.log.receiptsServed();
    assert.ok(receipt, `the approval's receipt must have been served:\n${world.context}`);
    assert.equal(receipt.hash, ethers.keccak256(String(sends[0].params[0])), `the receipt must be the approval's:\n${world.context}`);

    const [firstCredential] = world.log.credentialRequests();
    assert.ok(firstCredential, `the merchant must receive a credential:\n${world.context}`);
    assert.ok(
      firstCredential.seq > receipt.seq,
      `the credential must be presented after the approval is confirmed:\n${world.context}`,
    );
  },
);

// --- failures that must stop the purchase -------------------------------------------

test(
  "an RPC on a different chain than the challenge stops the purchase before a credential is presented",
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    const otherChainId = 31337n;
    const world = await payWithRpc({ rpc: { chainId: otherChainId, allowance: 0n } });

    assert.notEqual(world.run.exitCode, 0, `expected the payer to stop:\n${world.context}`);
    assert.match(world.run.output, new RegExp(`\\b${otherChainId}\\b`), `expected the RPC's chain to be named:\n${world.context}`);
    assert.match(world.run.output, new RegExp(`\\b${SOURCE_CHAIN_ID}\\b`), `expected the challenge's chain to be named:\n${world.context}`);
    assertNoCredentialPresented(world);
    assert.equal(world.log.rpc("eth_sendRawTransaction").length, 0, `nothing may be sent on the wrong chain:\n${world.context}`);
  },
);

test(
  "an approval the RPC refuses to send stops the purchase before a credential is presented",
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    const world = await payWithRpc({ rpc: { chainId: SOURCE_CHAIN_ID, allowance: 0n, rejectSend: true } });

    assert.notEqual(world.run.exitCode, 0, `expected the payer to stop:\n${world.context}`);
    assert.ok(world.log.rpc("eth_sendRawTransaction").length >= 1, `the approval must have been attempted:\n${world.context}`);
    assertNoCredentialPresented(world);
  },
);
