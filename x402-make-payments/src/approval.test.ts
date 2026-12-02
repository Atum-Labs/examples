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
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { Interface, Transaction, Wallet, getAddress, keccak256 } from "ethers";

// Real-settlement runs (RPC_URL set) of the make-payments client, as a separate process,
// against three in-process stubs: a merchant that answers 402, a trust source that vouches
// for (or disputes) the 402's corridor, and a JSON-RPC node that records every request it
// receives. Nothing reaches a real chain.
//
// What these tests pin down is ORDER. A payer must decide whether it is willing to pay
// before it touches the chain at all: a 402 it refuses should cost it no RPC traffic and
// certainly no approval transaction. And the source-token approval it does send must have
// confirmed before it signs, so the quote window the signature commits to starts after the
// chain work, not before it.
//
// Every ordering assertion compares positions in one event log shared by the stubs, so it
// reflects the order in which this process observed the requests, not the payer's output.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLIENT_DIR = path.resolve(HERE, "..");

// The client loads a .env from its working directory; a missing path keeps a developer's
// real .env out of the run.
const NO_DOTENV = path.join(HERE, "no-such.env");

// Every spawned run is killed after this long, so a payer that hangs fails the test rather
// than the whole suite.
const RUN_TIMEOUT_MS = 45_000;
const TEST_TIMEOUT_MS = 60_000;

const PERMIT2 = "0x000000000022D473030F116dDEE9F6B43aC78BA3";

const ERC20 = new Interface([
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
  "function balanceOf(address owner) view returns (uint256)",
]);

function tsxBin(dir: string): string {
  return path.join(dir, "node_modules", ".bin", "tsx");
}

function randomPrivateKey(): string {
  return `0x${randomBytes(32).toString("hex")}`;
}

const SOURCE_NETWORK = "eip155:84532"; // Base Sepolia
const SOURCE_CHAIN_ID = 84532;
const SOURCE_ASSET = "0x036CbD53842c5426634e7929541eC2318f3dCF7e"; // Base Sepolia USDC
const ESCROW = "0x0000000000000000000000000000000000000001";

interface ChallengeOptions {
  /** The source amount the 402 asks for (the signed cap). */
  amount?: string;
  quoteDeadlineSeconds?: number;
}

// A well-formed atum-escrow 402: USDC on Base Sepolia paying pathUSD on Tempo Moderato,
// 50000 delivered for at most 51500 — inside the payer's default markup bound.
function buildChallenge(options: ChallengeOptions = {}) {
  return {
    x402Version: 2,
    resource: { url: "http://stub/paid", description: "Example premium resource" },
    extensions: { "payment-identifier": { info: { required: true } } },
    accepts: [
      {
        scheme: "atum-escrow",
        network: SOURCE_NETWORK,
        asset: SOURCE_ASSET,
        payTo: ESCROW,
        amount: options.amount ?? "51500",
        maxTimeoutSeconds: 60,
        extra: {
          atum: {
            destination: {
              network: "eip155:42431", // Tempo Moderato
              asset: "0x20c0000000000000000000000000000000000000", // Tempo pathUSD
              address: "0x000000000000000000000000000000000000dEaD",
            },
            fulfillmentAmount: "50000",
            escrow: ESCROW,
            fulfillmentProxy: "0x0000000000000000000000000000000000000003",
            reserver: "0x0000000000000000000000000000000000000004",
            releaser: "0x0000000000000000000000000000000000000005",
            fulfillmentVerifierEndpoint: "http://localhost:8080/veri-fill",
            quoteDeadlineSeconds: options.quoteDeadlineSeconds ?? 30,
            fulfillmentDeadlineSeconds: 120,
          },
          atumResource: "GET /paid",
        },
      },
    ],
  };
}

type Challenge = ReturnType<typeof buildChallenge>;

const encodeHeader = (value: unknown): string =>
  Buffer.from(JSON.stringify(value), "utf8").toString("base64");

const decodeHeader = (value: string): Record<string, unknown> =>
  JSON.parse(Buffer.from(value, "base64").toString("utf8")) as Record<string, unknown>;

/** One request observed by a stub, in the order this process observed it. */
interface StubEvent {
  source: "rpc" | "merchant";
  /** JSON-RPC method, or "paid" for a merchant request carrying a payment. */
  kind: string;
  at: number;
}

/** What a gateway's /v1/defaults says for each chain of the challenge. */
function stubDefaults(challenge: Challenge, vouchedEscrow: string): Record<string, unknown> {
  const offer = challenge.accepts[0];
  const atum = offer.extra.atum;
  const verifier = { account: atum.releaser, endpoint: atum.fulfillmentVerifierEndpoint };
  return {
    [offer.network]: {
      chain_id: offer.network,
      escrow_contract: vouchedEscrow,
      quote_selector: atum.reserver,
      fulfillment_proxy: atum.fulfillmentProxy,
      fulfillment_verifier: verifier,
      tokens: [{ symbol: "USDC", address: offer.asset, decimals: 6 }],
    },
    [atum.destination.network]: {
      chain_id: atum.destination.network,
      escrow_contract: atum.escrow,
      quote_selector: atum.reserver,
      fulfillment_proxy: atum.fulfillmentProxy,
      fulfillment_verifier: verifier,
      tokens: [{ symbol: "pathUSD", address: atum.destination.asset, decimals: 6 }],
    },
  };
}

interface PaidRequest {
  at: number;
  payment: Record<string, unknown>;
}

interface StubMerchant {
  url: string;
  /** Origin of the stub, where it serves /v1/defaults as the payer's trust source. */
  baseUrl: string;
  close: () => Promise<void>;
  paid: () => PaidRequest[];
}

/**
 * Stub merchant and trust source in one server: 402 with the challenge until a payment
 * shows up, then 200. It does not verify the payment; it records it.
 */
function startStubMerchant(
  events: StubEvent[],
  challenge: Challenge,
  vouchedEscrow: string = challenge.accepts[0].extra.atum.escrow,
): Promise<StubMerchant> {
  const defaults = stubDefaults(challenge, vouchedEscrow);
  const offer = challenge.accepts[0];
  const paid: PaidRequest[] = [];
  const server = http.createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://stub");
    if (u.pathname === "/v1/defaults") {
      const answer = defaults[u.searchParams.get("chain_id") ?? ""];
      if (answer === undefined) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(answer));
      return;
    }

    const payment = (req.headers["payment-signature"] ?? req.headers["x-payment"]) as string | undefined;
    if (!payment) {
      res
        .writeHead(402, { "content-type": "application/json", "PAYMENT-REQUIRED": encodeHeader(challenge) })
        .end(JSON.stringify(challenge));
      return;
    }

    const at = Date.now();
    events.push({ source: "merchant", kind: "paid", at });
    paid.push({ at, payment: decodeHeader(payment) });

    res
      .writeHead(200, {
        "content-type": "application/json",
        "PAYMENT-RESPONSE": encodeHeader({
          success: true,
          transaction: `0x${"11".repeat(32)}`,
          extensions: { atum: { paymentId: "pay_stub_0000000000000000", state: "completed" } },
          fulfillmentConfirmation: {
            stub: true,
            destination_chain_id: offer.extra.atum.destination.network,
            destination_tx_hash: `0x${"22".repeat(32)}`,
            source_chain_id: offer.network,
            source_tx_hash: `0x${"11".repeat(32)}`,
          },
        }),
      })
      .end(JSON.stringify({ status: "fulfilled", message: "Payment received. Report delivered." }));
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${port}/paid`,
        baseUrl: `http://127.0.0.1:${port}`,
        close: () => closeServer(server),
        paid: () => paid,
      });
    });
  });
}

interface RpcOptions {
  chainId?: number;
  /** The allowance the payer's source token reports to Permit2 until an approval confirms. */
  allowance: bigint;
  /** How long after broadcast the approval's receipt is withheld. */
  receiptDelayMs?: number;
  /** Answer eth_sendRawTransaction with a JSON-RPC error instead of accepting it. */
  rejectSend?: boolean;
}

interface RecordedCall {
  method: string;
  params: unknown[];
  at: number;
}

interface StubRpc {
  url: string;
  close: () => Promise<void>;
  calls: () => RecordedCall[];
  /** Raw signed transactions the node accepted. */
  sent: () => string[];
  /** When the node first answered eth_getTransactionReceipt with a mined, successful receipt. */
  receiptServedAt: () => number | undefined;
}

interface JsonRpcRequest {
  id: unknown;
  method: string;
  params?: unknown[];
}

/**
 * A JSON-RPC node just capable enough for ethers to read a chain id and an allowance, and to
 * send, and wait one confirmation for, a single transaction. Every request is recorded,
 * including each element of a batch.
 */
function startStubRpc(events: StubEvent[], options: RpcOptions): Promise<StubRpc> {
  const chainIdHex = `0x${(options.chainId ?? SOURCE_CHAIN_ID).toString(16)}`;
  const calls: RecordedCall[] = [];
  const sent: string[] = [];
  const startedAt = Date.now();
  let broadcastAt: number | undefined;
  let txHash: string | undefined;
  let tx: Transaction | undefined;
  let minedBlock: number | undefined;
  let receiptServedAt: number | undefined;

  // The head advances once a second, so ethers' block polling sees new blocks and re-checks
  // for the receipt.
  const head = (): number => 100 + Math.floor((Date.now() - startedAt) / 1000);
  const hex = (n: number | bigint): string => `0x${n.toString(16)}`;
  const word = (n: bigint): string => `0x${n.toString(16).padStart(64, "0")}`;
  const blockHash = (n: number): string => keccak256(`0x${n.toString(16).padStart(64, "0")}`);

  // Once the approval's receipt has been served it counts as mined, and the allowance reads as
  // the amount it approved to Permit2 on the source token, as a real chain would. Answering a
  // blanket maximum instead would hide a payer that approves too little.
  const minedAllowance = (): bigint | undefined => {
    if (receiptServedAt === undefined || tx === undefined) return undefined;
    if (getAddress(String(tx.to)) !== getAddress(SOURCE_ASSET)) return undefined;
    if (!tx.data.startsWith(ERC20.getFunction("approve")!.selector)) return undefined;
    const [spender, amount] = ERC20.decodeFunctionData("approve", tx.data);
    return getAddress(String(spender)) === getAddress(PERMIT2) ? BigInt(amount) : undefined;
  };

  const receiptReady = (): boolean =>
    broadcastAt !== undefined && Date.now() - broadcastAt >= (options.receiptDelayMs ?? 0);

  const block = (n: number) => ({
    number: hex(n),
    hash: blockHash(n),
    parentHash: blockHash(n - 1),
    timestamp: hex(Math.floor(Date.now() / 1000)),
    nonce: "0x0000000000000000",
    difficulty: "0x0",
    gasLimit: hex(30_000_000),
    gasUsed: "0x0",
    miner: "0x0000000000000000000000000000000000000000",
    extraData: "0x",
    baseFeePerGas: hex(1_000_000_000),
    transactions: [],
  });

  const txJson = (t: Transaction, mined: boolean) => ({
    hash: t.hash,
    type: hex(t.type ?? 2),
    to: t.to,
    from: t.from,
    nonce: hex(t.nonce),
    gas: hex(t.gasLimit),
    gasPrice: hex(t.maxFeePerGas ?? t.gasPrice ?? 0n),
    maxFeePerGas: hex(t.maxFeePerGas ?? 0n),
    maxPriorityFeePerGas: hex(t.maxPriorityFeePerGas ?? 0n),
    input: t.data,
    value: hex(t.value),
    chainId: hex(t.chainId),
    accessList: [],
    v: hex(t.signature?.v === 28 ? 1 : 0),
    yParity: hex(t.signature?.yParity ?? 0),
    r: t.signature?.r ?? "0x0",
    s: t.signature?.s ?? "0x0",
    blockHash: mined && minedBlock !== undefined ? blockHash(minedBlock) : null,
    blockNumber: mined && minedBlock !== undefined ? hex(minedBlock) : null,
    transactionIndex: mined ? "0x0" : null,
  });

  const answer = (call: JsonRpcRequest): { result?: unknown; error?: { code: number; message: string } } => {
    const params = call.params ?? [];
    switch (call.method) {
      case "eth_chainId":
        return { result: chainIdHex };
      case "net_version":
        return { result: String(options.chainId ?? SOURCE_CHAIN_ID) };
      case "eth_blockNumber":
        return { result: hex(head()) };
      case "eth_getBlockByNumber": {
        const tag = params[0];
        const n = typeof tag === "string" && tag.startsWith("0x") ? Number(BigInt(tag)) : head();
        return { result: block(n) };
      }
      case "eth_gasPrice":
        return { result: hex(2_000_000_000) };
      case "eth_maxPriorityFeePerGas":
        return { result: hex(1_000_000_000) };
      case "eth_feeHistory":
        return {
          result: {
            oldestBlock: hex(head()),
            baseFeePerGas: [hex(1_000_000_000), hex(1_000_000_000)],
            gasUsedRatio: [0.5],
            reward: [[hex(1_000_000_000)]],
          },
        };
      case "eth_getBalance":
        return { result: hex(10n ** 18n) };
      case "eth_getCode":
        return { result: "0x6080" };
      case "eth_estimateGas":
        return { result: hex(60_000) };
      case "eth_getTransactionCount":
        return { result: receiptServedAt !== undefined ? "0x1" : "0x0" };
      case "eth_call": {
        const data = String((params[0] as { data?: string; input?: string })?.data ?? (params[0] as { input?: string })?.input ?? "");
        if (data.startsWith(ERC20.getFunction("allowance")!.selector)) {
          return { result: word(minedAllowance() ?? options.allowance) };
        }
        if (data.startsWith(ERC20.getFunction("balanceOf")!.selector)) {
          return { result: word(10n ** 12n) };
        }
        return { result: word(0n) };
      }
      case "eth_sendRawTransaction": {
        if (options.rejectSend) {
          return { error: { code: -32000, message: "insufficient funds for gas * price + value" } };
        }
        const raw = String(params[0]);
        sent.push(raw);
        tx = Transaction.from(raw);
        txHash = keccak256(raw);
        broadcastAt = Date.now();
        return { result: txHash };
      }
      case "eth_getTransactionByHash":
        if (tx === undefined || params[0] !== txHash) return { result: null };
        return { result: txJson(tx, receiptReady()) };
      case "eth_getTransactionReceipt": {
        if (tx === undefined || params[0] !== txHash || !receiptReady()) return { result: null };
        if (minedBlock === undefined) minedBlock = head();
        if (receiptServedAt === undefined) receiptServedAt = Date.now();
        events.push({ source: "rpc", kind: "receipt-served", at: receiptServedAt });
        return {
          result: {
            transactionHash: txHash,
            transactionIndex: "0x0",
            blockHash: blockHash(minedBlock),
            blockNumber: hex(minedBlock),
            from: tx.from,
            to: tx.to,
            cumulativeGasUsed: hex(50_000),
            gasUsed: hex(50_000),
            effectiveGasPrice: hex(2_000_000_000),
            contractAddress: null,
            logs: [],
            logsBloom: `0x${"00".repeat(256)}`,
            type: hex(tx.type ?? 2),
            status: "0x1",
          },
        };
      }
      default:
        return { error: { code: -32601, message: `method ${call.method} not supported by the stub` } };
    }
  };

  const handle = (call: JsonRpcRequest) => {
    const at = Date.now();
    calls.push({ method: call.method, params: call.params ?? [], at });
    events.push({ source: "rpc", kind: call.method, at });
    return { jsonrpc: "2.0", id: call.id, ...answer(call) };
  };

  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => (body += chunk.toString()));
    req.on("end", () => {
      const parsed = JSON.parse(body) as JsonRpcRequest | JsonRpcRequest[];
      const reply = Array.isArray(parsed) ? parsed.map(handle) : handle(parsed);
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(reply));
    });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () => closeServer(server),
        calls: () => calls,
        sent: () => sent,
        receiptServedAt: () => receiptServedAt,
      });
    });
  });
}

function closeServer(server: http.Server): Promise<void> {
  server.closeAllConnections();
  return new Promise((resolve) => server.close(() => resolve()));
}

interface RunResult {
  exitCode: number;
  output: string;
}

function runClient(env: Record<string, string>): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const client = spawn(tsxBin(CLIENT_DIR), ["src/client.ts"], {
      cwd: CLIENT_DIR,
      env: { ...process.env, DOTENV_CONFIG_PATH: NO_DOTENV, ...env },
    });
    let output = "";
    const killer = setTimeout(() => {
      output += `\n[test] client still running after ${RUN_TIMEOUT_MS} ms; killed\n`;
      client.kill("SIGKILL");
    }, RUN_TIMEOUT_MS);
    client.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
    client.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
    client.once("error", (err) => {
      clearTimeout(killer);
      reject(err);
    });
    client.once("exit", (code) => {
      clearTimeout(killer);
      resolve({ exitCode: code ?? 1, output });
    });
  });
}

interface Harness {
  events: StubEvent[];
  merchant: StubMerchant;
  rpc: StubRpc;
  privateKey: string;
  run: () => Promise<RunResult>;
}

async function withHarness(
  setup: { challenge: Challenge; vouchedEscrow?: string; rpc: RpcOptions },
  fn: (h: Harness) => Promise<void>,
): Promise<void> {
  const events: StubEvent[] = [];
  const merchant = await startStubMerchant(events, setup.challenge, setup.vouchedEscrow);
  const rpc = await startStubRpc(events, setup.rpc);
  const privateKey = randomPrivateKey();
  try {
    await fn({
      events,
      merchant,
      rpc,
      privateKey,
      run: () =>
        runClient({
          PRIVATE_KEY: privateKey,
          MERCHANT_URL: merchant.url,
          RPC_URL: rpc.url,
          GATEWAY_URL: merchant.baseUrl,
        }),
    });
  } finally {
    await Promise.all([merchant.close(), rpc.close()]);
  }
}

const methods = (rpc: StubRpc): string[] => rpc.calls().map((c) => c.method);

const paidIndex = (events: StubEvent[]): number => events.findIndex((e) => e.kind === "paid");

test(
  "a 402 whose escrow the trust source does not vouch for is refused before any RPC request",
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    await withHarness(
      {
        challenge: buildChallenge(),
        vouchedEscrow: "0x0000000000000000000000000000000000000bad",
        rpc: { allowance: 0n },
      },
      async ({ merchant, rpc, run }) => {
        const result = await run();
        assert.notEqual(result.exitCode, 0, `expected the payer to refuse:\n${result.output}`);
        assert.match(result.output, /extra\.atum\.escrow/, `expected the refusal to name the field:\n${result.output}`);
        assert.match(result.output, /not trusted/, `expected an untrusted-escrow refusal:\n${result.output}`);
        assert.deepEqual(merchant.paid(), [], "a refused 402 must not be paid");
        // Refusing is a decision about the 402 alone; it needs nothing from the chain, so a
        // refused payment must not have cost a chain-id read, an allowance read or a send.
        assert.deepEqual(methods(rpc), [], "a refused 402 must not reach the RPC node");
      },
    );
  },
);

test(
  "a 402 asking for more than the markup bound allows is refused before any RPC request",
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    // fulfillmentAmount 50000 at the default 500 bps bound, 6 decimals on both sides, allows
    // at most 52500; 60000 is over it while every address is vouched for.
    await withHarness(
      { challenge: buildChallenge({ amount: "60000" }), rpc: { allowance: 0n } },
      async ({ merchant, rpc, run }) => {
        const result = await run();
        assert.notEqual(result.exitCode, 0, `expected the payer to refuse:\n${result.output}`);
        assert.match(result.output, /exceeds/, `expected a markup-bound refusal:\n${result.output}`);
        assert.deepEqual(merchant.paid(), [], "a refused 402 must not be paid");
        assert.deepEqual(methods(rpc), [], "a refused 402 must not reach the RPC node");
      },
    );
  },
);

test(
  "an allowance exactly equal to the signed cap is enough: the payer pays without sending an approval",
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    // Equal is enough. An unlimited allowance would also pass a payer whose threshold is
    // overstated by a single base unit, or that compares strictly where it should not; an
    // allowance sitting exactly on the cap is the only fixture that tells them apart.
    const signedCap = 51_500n;
    await withHarness(
      { challenge: buildChallenge({ amount: signedCap.toString() }), rpc: { allowance: signedCap } },
      async ({ events, merchant, rpc, privateKey, run }) => {
        const result = await run();
        assert.equal(result.exitCode, 0, `client exited non-zero:\n${result.output}`);
        assert.equal(merchant.paid().length, 1, `expected exactly one paid request:\n${result.output}`);
        assert.ok(!methods(rpc).includes("eth_sendRawTransaction"), "a sufficient allowance needs no approval");

        // The allowance the payer read is its own source token's allowance to Permit2.
        const owner = new Wallet(privateKey).address;
        const allowanceReads = rpc.calls().filter((c) => {
          if (c.method !== "eth_call") return false;
          const callTx = c.params[0] as { to?: string; data?: string; input?: string };
          const data = callTx.data ?? callTx.input ?? "";
          if (!data.startsWith(ERC20.getFunction("allowance")!.selector)) return false;
          const [o, spender] = ERC20.decodeFunctionData("allowance", data);
          return (
            getAddress(String(callTx.to)) === getAddress(SOURCE_ASSET) &&
            getAddress(String(o)) === owner &&
            getAddress(String(spender)) === getAddress(PERMIT2)
          );
        });
        assert.ok(allowanceReads.length >= 1, `expected an allowance(owner, Permit2) read; saw ${methods(rpc).join(", ")}`);

        // All chain work finishes before the payment is presented.
        const paidAt = paidIndex(events);
        const lastRpc = events.map((e) => e.source).lastIndexOf("rpc");
        assert.ok(paidAt >= 0, "the merchant must have received the paid request");
        assert.ok(lastRpc < paidAt, `an RPC request was observed after the paid request: ${JSON.stringify(events)}`);
      },
    );
  },
);

test(
  "with no allowance the payer approves Permit2 and waits for it before signing the payment it sends",
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    // The receipt is held back for longer than the quote window. A payer that signs first
    // and approves afterwards presents a quote_deadline that has already passed by the time
    // the approval confirms; one that signs after the approval does not.
    await withHarness(
      { challenge: buildChallenge({ quoteDeadlineSeconds: 1 }), rpc: { allowance: 0n, receiptDelayMs: 1_800 } },
      async ({ events, merchant, rpc, privateKey, run }) => {
        const result = await run();
        assert.equal(result.exitCode, 0, `client exited non-zero:\n${result.output}`);

        assert.equal(rpc.sent().length, 1, `expected exactly one transaction; saw ${methods(rpc).join(", ")}`);
        const approval = Transaction.from(rpc.sent()[0]);
        assert.equal(approval.from, new Wallet(privateKey).address, "the approval must be signed by PRIVATE_KEY");
        assert.equal(approval.chainId, BigInt(SOURCE_CHAIN_ID), "the approval must target the 402's chain");
        assert.equal(getAddress(String(approval.to)), getAddress(SOURCE_ASSET), "the approval must go to the source token");
        const [spender, amount] = ERC20.decodeFunctionData("approve", approval.data);
        assert.equal(getAddress(String(spender)), getAddress(PERMIT2), "the approval must name Permit2 as spender");
        assert.ok(BigInt(amount) >= 51_500n, `the approval must cover the signed cap, got ${amount}`);

        const receiptServedAt = rpc.receiptServedAt();
        assert.ok(receiptServedAt !== undefined, "the payer must have waited for the approval's receipt");

        assert.equal(merchant.paid().length, 1, `expected exactly one paid request:\n${result.output}`);
        const receiptIndex = events.findIndex((e) => e.kind === "receipt-served");
        assert.ok(receiptIndex >= 0 && receiptIndex < paidIndex(events), "the approval must confirm before the payment is presented");

        const presented = merchant.paid()[0].payment as {
          payload?: { paymentRequest?: { quote_deadline?: string } };
        };
        const quoteDeadline = presented.payload?.paymentRequest?.quote_deadline;
        assert.ok(typeof quoteDeadline === "string", `expected a quote_deadline in the payment: ${JSON.stringify(presented)}`);
        assert.ok(
          Date.parse(quoteDeadline) > receiptServedAt,
          `quote_deadline ${quoteDeadline} must be later than the approval's confirmation at ${new Date(receiptServedAt).toISOString()}`,
        );
      },
    );
  },
);

test(
  "an allowance below the signed cap is approved to Permit2 before the payment is presented",
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    // A nonzero allowance is not the same as enough: even one base unit short of the cap
    // leaves the deposit short, so the payer must treat it exactly like no allowance at all.
    // Sitting at the boundary is what catches a payer comparing against any understated
    // threshold.
    const signedCap = 51_500n;
    const shortAllowance = signedCap - 1n;
    assert.ok(shortAllowance > 0n && shortAllowance < signedCap, "the premise needs a nonzero allowance below the cap");
    await withHarness(
      { challenge: buildChallenge({ amount: signedCap.toString() }), rpc: { allowance: shortAllowance } },
      async ({ events, merchant, rpc, privateKey, run }) => {
        const result = await run();
        assert.equal(result.exitCode, 0, `client exited non-zero:\n${result.output}`);

        assert.equal(rpc.sent().length, 1, `expected exactly one transaction; saw ${methods(rpc).join(", ")}`);
        const approval = Transaction.from(rpc.sent()[0]);
        assert.equal(approval.from, new Wallet(privateKey).address, "the approval must be signed by PRIVATE_KEY");
        assert.equal(approval.chainId, BigInt(SOURCE_CHAIN_ID), "the approval must target the 402's chain");
        assert.equal(getAddress(String(approval.to)), getAddress(SOURCE_ASSET), "the approval must go to the source token");
        const [spender, amount] = ERC20.decodeFunctionData("approve", approval.data);
        assert.equal(getAddress(String(spender)), getAddress(PERMIT2), "the approval must name Permit2 as spender");
        assert.ok(BigInt(amount) >= signedCap, `the approval must cover the signed cap, got ${amount}`);

        assert.ok(rpc.receiptServedAt() !== undefined, "the payer must have waited for the approval's receipt");
        assert.equal(merchant.paid().length, 1, `expected exactly one paid request:\n${result.output}`);
        const receiptIndex = events.findIndex((e) => e.kind === "receipt-served");
        assert.ok(receiptIndex >= 0 && receiptIndex < paidIndex(events), "the approval must confirm before the payment is presented");
      },
    );
  },
);

test(
  "an RPC node on a different chain than the 402's is refused",
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    await withHarness(
      { challenge: buildChallenge(), rpc: { chainId: 1, allowance: 0n } },
      async ({ merchant, rpc, run }) => {
        const result = await run();
        assert.notEqual(result.exitCode, 0, `expected the payer to refuse:\n${result.output}`);
        assert.match(result.output, /chain/i, `expected the refusal to name the chain mismatch:\n${result.output}`);
        assert.match(result.output, /84532/, `expected the refusal to name the 402's chain:\n${result.output}`);
        assert.deepEqual(merchant.paid(), [], "a payer on the wrong chain must not pay");
        assert.ok(!methods(rpc).includes("eth_sendRawTransaction"), "a payer on the wrong chain must not send a transaction");
      },
    );
  },
);

test(
  "an approval the RPC node rejects stops the payment",
  { timeout: TEST_TIMEOUT_MS },
  async () => {
    await withHarness(
      { challenge: buildChallenge(), rpc: { allowance: 0n, rejectSend: true } },
      async ({ merchant, rpc, run }) => {
        const result = await run();
        assert.notEqual(result.exitCode, 0, `expected the payer to stop:\n${result.output}`);
        assert.ok(methods(rpc).includes("eth_sendRawTransaction"), "the payer must have attempted the approval");
        assert.deepEqual(merchant.paid(), [], "a payment without its approval must not be presented");
      },
    );
  },
);
