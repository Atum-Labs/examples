// refund-admin: submit the refund of a refund_available payment of a demo wallet to the smart contract holding
// its deposit on its source chain, from a laptop. Never part of an agent's bundle: it reads a raw private key. A stack runs
// main from a shell script of its own, naming its source chain in `deps.source`.
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { PaymentGatewayClient } from '@atumlabs/payment-gateway-client';
import { Interface, Wallet, formatEther, keccak256, toQuantity } from 'ethers';
import { httpsOrLoopback, txLink, eventsLink } from '../text.mjs';
import { RpcError, RpcUnavailable, jsonRpc } from '../json-rpc.mjs';
import { parsePayerKey } from '../wallets/raw-key/raw-key-wallet.mjs';
import { UsageError, readRuns } from '../runs/run-record.mjs';
import { refundFile, runDirs } from '../runs/refunds-waiting.mjs';

/** The RefundWitness members, in the order Escrow.refund takes them. */
const WITNESS_MEMBERS = [
  ['depositId', 'bytes32'],
  ['quoteHash', 'bytes32'],
  ['depositRequestHash', 'bytes32'],
  ['destinationHash', 'bytes32'],
  ['depositor', 'address'],
  ['token', 'address'],
  ['amount', 'uint256'],
  ['feeAmount', 'uint256'],
  ['reserver', 'address'],
  ['releaser', 'address'],
  ['settler', 'address'],
];

const WITNESS_TUPLE = `(${WITNESS_MEMBERS.map(([name, type]) => `${type} ${name}`).join(', ')})`;

/** Escrow.refund, the errors its simulation can decode to, and Refunded (protocol IEscrow.sol at the pin). */
export const ESCROW_ABI = new Interface([
  `function refund((${WITNESS_TUPLE} refundWitness, bytes refundSignature) refundInput)`,
  'event Refunded(bytes32 indexed depositId, address indexed depositor, address token, uint256 amount)',
  // A batch refund (refundMany) emits this instead of one Refunded per deposit.
  `event RefundedMany(${WITNESS_TUPLE}[] refundWitnesses)`,
  'error DepositNotFound(bytes32 depositId)',
  'error InvalidWitnessValues(bytes32 depositId, bytes32 expectedHash, bytes32 passedHash)',
  'error InvalidSignature()',
  'error QuoteHashCannotBeEmpty()',
  'error EnforcedPause()',
  'error Error(string reason)',
]);

/** A revert's data as the escrow's error, or as much of it as can be said. */
export function decodeRevert(data) {
  if (typeof data !== 'string' || data === '0x') return { name: null, text: 'a revert without data' };
  let error = null;
  try {
    error = ESCROW_ABI.parseError(data);
  } catch {
    // not decodable: shown below as unknown
  }
  if (!error) return { name: null, text: `unknown error ${shown(data).replaceAll('"', '')}` };
  const args = error.args.map((a) => (typeof a === 'string' && !a.startsWith('0x') ? JSON.stringify(a) : String(a)));
  return { name: error.name, text: `${error.name}(${args.join(', ')})` };
}

/** The calldata of Escrow.refund for a witness and its signature. */
export function refundCalldata(witness, signature) {
  return ESCROW_ABI.encodeFunctionData('refund', [{ refundWitness: witness, refundSignature: signature }]);
}

/** A value the gateway sent, quoted and cut short enough to print. */
function shown(value) {
  const text = JSON.stringify(value) ?? String(value);
  return text.length > 200 ? `${text.slice(0, 200)}...` : text;
}

/** The witness of a refund signature's message_prehash (go-ethereum TypedData JSON, as Atum's fulfillment verifier writes it). */
export function parseRefundPrehash(prehash) {
  const typed = JSON.parse(prehash);
  if (typed.primaryType !== 'RefundWitness') {
    throw new Error(`the signed message has primary type ${shown(typed.primaryType)}, not RefundWitness`);
  }
  const members = JSON.stringify(typed.types?.RefundWitness?.map((m) => [m.name, m.type]));
  if (members !== JSON.stringify(WITNESS_MEMBERS)) {
    throw new Error(`the signed message is not the 11-member RefundWitness the smart contract verifies: members ${shown(members)}`);
  }
  const witness = {};
  for (const [name, type] of WITNESS_MEMBERS) {
    const value = typed.message[name];
    witness[name] = type === 'uint256' ? BigInt(value) : value;
  }
  // Only the four fields the escrow's domain has: go-ethereum writes "salt": "" and lists EIP712Domain in types,
  // and ethers refuses both.
  const domain = {
    name: typed.domain.name,
    version: typed.domain.version,
    chainId: BigInt(typed.domain.chainId),
    verifyingContract: typed.domain.verifyingContract,
  };
  return { domain, witness };
}

/**
 * The source chain a stack's refunds are on, from `source` ({ network, chainName, rpcSetting, defaultRpc,
 * defaultRunsDir, depositPins }): its chain id, and the smart contract the wallet deposits into (the
 * stack's pinned escrow), the one its refunds are signed for.
 */
export function refundChain(source) {
  const escrow = source.depositPins?.escrow;
  if (!escrow) throw new Error(`the stack pins no escrow contract for ${source.network}`);
  return { ...source, chainId: BigInt(source.network.split(':')[1]), escrow };
}

/** Two hex strings (addresses, ids) equal ignoring case; a gateway value that is not a string never is. */
const sameHex = (a, b) => typeof a === 'string' && a.toLowerCase() === b.toLowerCase();

/**
 * What in a parsed refund disagrees with the payment the wallet admin named and the demo wallet, each as
 * { text, setting }: `setting` when a setting of this run may be what's wrong (another stack's chain, another
 * PAYER_ADDRESS), otherwise only the gateway can have sent it. Empty when nothing.
 */
export function witnessProblems({ domain, witness }, { paymentId, payer, chainId, chainName, escrow }) {
  const problems = [];
  if (domain.chainId !== chainId) {
    problems.push({ setting: true, text: `chainId: the refund is for chain ${domain.chainId}, expected ${chainId} (${chainName})` });
  }
  if (!sameHex(domain.verifyingContract, escrow)) {
    problems.push({ setting: false, text: `verifyingContract: the refund is for the smart contract ${shown(domain.verifyingContract)}, expected ${escrow}` });
  }
  if (!sameHex(witness.depositId, paymentId)) {
    problems.push({ setting: false, text: `depositId: the refund is for deposit ${shown(witness.depositId)}, expected the payment ${paymentId}` });
  }
  if (!sameHex(witness.depositor, payer)) {
    problems.push({ setting: true, text: `depositor: the refund pays ${shown(witness.depositor)}, expected the demo wallet ${payer}` });
  }
  return problems;
}

/**
 * Why a refund signature can't go into the refund calldata, or null. Whether the releaser signed it is the
 * smart contract's check (isValidSignatureNow, which also takes a contract's signature): the simulation
 * reverts InvalidSignature() when it didn't.
 */
export function signatureProblem(signature) {
  if (typeof signature !== 'string' || !/^0x[0-9a-fA-F]{130}$/.test(signature)) {
    return `the refund signature is not 65 bytes of 0x hex: ${shown(signature)}`;
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// The shell.

const USAGE = 'usage: node refund-admin.mjs --payment <0x+64 hex payment id> [--send]';

/** A setting or an argument the wallet admin has to fix: exit 2. */
class SetupError extends Error {}

/**
 * The wallet of REFUND_SUBMITTER_KEY. The format is checked by the raw-key wallet's parsePayerKey before ethers
 * sees the key, since ethers puts a malformed key in its error message; no message here carries the value.
 */
function submitterWallet(env) {
  const raw = env.REFUND_SUBMITTER_KEY?.trim();
  if (!raw) throw new SetupError('REFUND_SUBMITTER_KEY is not set: --send needs the key that pays the gas');
  let key;
  try {
    key = parsePayerKey(raw, 'REFUND_SUBMITTER_KEY');
  } catch (err) {
    throw new SetupError(err.message);
  }
  try {
    return new Wallet(key);
  } catch {
    throw new SetupError('REFUND_SUBMITTER_KEY is not a valid private key (zero or above the curve order)');
  }
}

const isLocal = (url) => LOCAL_HOSTS.has(url.hostname) || url.hostname.endsWith('.localhost');

/**
 * A URL from the environment, or a SetupError naming the variable: https, or plain http to a loopback host only
 * (the same rule as a skill's GATEWAY_URL). A local RPC is refused unless the caller allows a local fork.
 */
function urlSetting(env, name, fallback, { allowLocal = false, rpcFor } = {}) {
  const value = env[name] || fallback;
  if (!value) throw new SetupError(`${name} is not set`);
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new SetupError(`${name} is not a URL`);
  }
  if (rpcFor && isLocal(url) && !allowLocal) {
    throw new SetupError(`${name} points at this machine (${url.host}): the refund goes to ${rpcFor} mainnet`);
  }
  if (!httpsOrLoopback(value)) {
    throw new SetupError(`${name} must be an https URL`);
  }
  return url;
}

/** A line as printed: no control or format characters (escape codes, bidi overrides) from what was read; line breaks stay. */
export const printable = (line) => String(line).replace(/[\p{Cf}]|[^\P{Cc}\n]/gu, '');

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '0.0.0.0']);

/** What a run needs, from the arguments and the environment only. */
function runConfig(argv, env, { allowLocal, chain }) {
  let values;
  try {
    ({ values } = parseArgs({ args: argv, options: { payment: { type: 'string' }, send: { type: 'boolean', default: false } } }));
  } catch (err) {
    throw new SetupError(`${err.message}\n${USAGE}`);
  }
  if (!/^0x[0-9a-fA-F]{64}$/.test(values.payment ?? '')) throw new SetupError(USAGE);
  if (!env.PAYER_ADDRESS) throw new SetupError('PAYER_ADDRESS is not set: the demo wallet the refund pays');
  urlSetting(env, 'GATEWAY_URL', undefined, { allowLocal });
  const rpcUrl = urlSetting(env, chain.rpcSetting, chain.defaultRpc, { allowLocal, rpcFor: chain.chainName });
  return {
    ...chain,
    paymentId: values.payment,
    send: values.send,
    payer: env.PAYER_ADDRESS,
    gateway: env.GATEWAY_URL,
    rpcUrl: rpcUrl.href,
    rpcHost: rpcUrl.host,
    runsDir: env.PAY_X402_RUNS || chain.defaultRunsDir,
    // A dry run uses the key too when it is set: it simulates from the submitter and sees its pending transaction.
    submitter: values.send || env.REFUND_SUBMITTER_KEY?.trim() ? submitterWallet(env) : undefined,
  };
}

/**
 * Checks the refund of one payment and, with --send, submits it. Returns the exit code: 0 done or nothing left to
 * do, 1 look at it, 2 a setting or argument to fix. `deps.source` names the source chain (refundChain);
 * `deps.print` prints a line; `deps.allowLocalRpc` lets the rehearsal use a local fork.
 */
export async function main(argv = process.argv.slice(2), env = process.env, deps = {}) {
  const out = deps.print ?? console.log;
  const print = (line) => out(printable(line));
  const chain = refundChain(deps.source);
  let cfg;
  try {
    cfg = runConfig(argv, env, { allowLocal: deps.allowLocalRpc === true, chain });
    return await refund(cfg, { print, pollMs: deps.pollMs ?? 2000 });
  } catch (err) {
    if (err instanceof SetupError) {
      print(err.message);
      return 2;
    }
    if (err instanceof RpcUnavailable) {
      print(`nothing sent: ${err.message}`);
      return 1;
    }
    if (err instanceof RpcError) {
      print(`no answer from the ${chain.chainName} RPC at ${cfg.rpcHost} (${err.message}): nothing sent, re-run`);
      return 1;
    }
    throw err;
  }
}

/** Payment statuses that can still change (the gateway client's README), and those that can't, besides refunded. */
const NOT_FINAL = new Set(['pending', 'finalizing', 'refunding']);
const FINAL = new Set(['completed', 'failed']);

/** The escrow's refusals of a refund signed for another deposit than the one it holds. */
const MISMATCH_ERRORS = new Set(['InvalidWitnessValues', 'InvalidSignature', 'QuoteHashCannotBeEmpty']);

/**
 * Where wallet-admin status saves this payment's refund_available status (refundFile): in the dir of the run
 * that made the payment, if one is here. A run record that can't be read is status's to report, not a reason
 * to stop a refund: the status then goes in the runs dir.
 */
function statusFile(cfg) {
  let dir;
  try {
    dir = runDirs(readRuns(cfg.runsDir)).get(cfg.paymentId);
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
  }
  return refundFile({ paymentId: cfg.paymentId, dir }, cfg.runsDir).file;
}

async function refund(cfg, { print, pollMs }) {
  const rpc = (method, params) => jsonRpc(cfg.rpcUrl, method, params, { chainName: cfg.chainName, rpcSetting: cfg.rpcSetting });
  const link = (hash) => txLink(cfg.network, hash) ?? hash;
  const chainId = BigInt(await rpc('eth_chainId', []));
  if (chainId !== cfg.chainId) {
    throw new SetupError(`the RPC at ${cfg.rpcHost} is on chain ${chainId}, not ${cfg.chainName} (${cfg.chainId}): check ${cfg.rpcSetting}`);
  }
  print(`payment ${cfg.paymentId}: gateway ${cfg.gateway}, ${cfg.chainName} RPC ${cfg.rpcHost}`);

  const client = new PaymentGatewayClient({ BASE: cfg.gateway });
  let status;
  try {
    status = await client.payments.getPaymentStatus({ paymentId: cfg.paymentId });
  } catch (err) {
    if (err.status === 404) {
      print(`payment ${cfg.paymentId} is not known to ${cfg.gateway}: check the id and GATEWAY_URL`);
      return 1;
    }
    if (err.status === undefined) {
      print(`no answer from the gateway at ${cfg.gateway} for payment ${cfg.paymentId} (${err.cause?.code ?? err.message}): nothing sent, re-run`);
      return 1;
    }
    print(`the gateway at ${cfg.gateway} answered ${err.status} for payment ${cfg.paymentId}: nothing sent, re-run`);
    return 1;
  }
  if (status.status === 'refunded') {
    const tx = status.transactions?.refund?.transaction_hash;
    print(`payment ${cfg.paymentId} is refunded: ${/^0x[0-9a-fA-F]{64}$/.test(tx ?? '') ? link(tx) : 'the refund transaction is not known yet'}`);
    return 0;
  }
  if (NOT_FINAL.has(status.status)) {
    print(`payment ${cfg.paymentId} is ${status.status}, not final yet: no refund to submit now; re-run later`);
    return 1;
  }
  if (FINAL.has(status.status)) {
    print(`payment ${cfg.paymentId} is ${status.status}, which is final: there is no refund to submit`);
    return 1;
  }
  if (status.status !== 'refund_available') {
    const word = /^[a-z_]{1,40}$/.test(status.status ?? '') ? status.status : shown(status.status);
    print(`payment ${cfg.paymentId} is ${word}: no refund to submit`);
    return 1;
  }
  const saved = statusFile(cfg);
  mkdirSync(path.dirname(saved), { recursive: true });
  writeFileSync(saved, `${JSON.stringify(status, null, 2)}\n`);
  print(`payment ${cfg.paymentId} is refund_available, status saved in ${saved}`);

  const signed = status.refund_signature;
  if (!signed) {
    print('the gateway sent no refund signature with it: nothing sent, re-run later');
    return 1;
  }
  const escalate = `contact Atum support with the payment id, this output and ${saved}`;
  let parsed;
  try {
    parsed = parseRefundPrehash(signed.message_prehash);
  } catch (err) {
    print(`nothing sent: the refund's signed message can't be read: ${err.message}; ${escalate}`);
    return 1;
  }
  const problems = witnessProblems(parsed, cfg);
  for (const problem of problems) print(`problem: ${problem.text}`);
  if (problems.some((problem) => problem.setting)) {
    print(`nothing sent: the refund is not for this payment of the demo wallet on ${cfg.chainName}: check PAYER_ADDRESS and that this is the stack the payment was made from`);
    return 2;
  }
  if (problems.length) {
    print(`nothing sent: the gateway's refund is not for this payment; ${escalate}`);
    return 1;
  }
  const badSignature = signatureProblem(signed.signature);
  if (badSignature) {
    print(`problem: ${badSignature}`);
    print(`nothing sent: the refund signature can't be submitted; ${escalate}`);
    return 1;
  }
  const { witness } = parsed;
  print(`refund ${witness.amount} of token ${witness.token} to ${witness.depositor} from the smart contract ${cfg.escrow}, signed by releaser ${witness.releaser}`);

  const { submitter } = cfg;
  const data = refundCalldata(witness, signed.signature);
  const call = { to: cfg.escrow, data, ...(submitter && { from: submitter.address }) };
  let revert;
  try {
    await rpc('eth_call', [call, 'latest']);
  } catch (err) {
    if (!(err instanceof RpcError) || !err.isRevert) throw err;
    revert = decodeRevert(err.data);
  }
  if (revert?.name === 'DepositNotFound') {
    let refundTx;
    try {
      refundTx = await findRefund(rpc, cfg.paymentId, status.transactions?.deposit?.block_number, cfg.escrow);
    } catch (err) {
      if (!(err instanceof RpcError || err instanceof RpcUnavailable)) throw err;
      print(`the smart contract no longer holds the deposit, and its refund events could not be searched (${err.message}): nothing sent; look up the payment on ${eventsLink(cfg.network, cfg.escrow) ?? `the events of the smart contract ${cfg.escrow}`}`);
      return 1;
    }
    if (refundTx) {
      print(`payment ${cfg.paymentId} is already refunded in ${link(refundTx)}: nothing sent`);
      return 0;
    }
    print('the smart contract no longer holds the deposit and no refund of it was found (released?): nothing sent, contact Atum support with the payment id');
    return 1;
  }
  if (revert?.name === 'EnforcedPause') {
    print('the smart contract is paused: nothing sent, re-run later');
    return 1;
  }
  if (revert) {
    const why = MISMATCH_ERRORS.has(revert.name) ? 'the signed refund does not match the deposit; ' : '';
    print(`the smart contract refuses it: ${revert.text}; nothing sent: ${why}${escalate}`);
    return 1;
  }
  print('the smart contract accepts it (simulated)');
  if (submitter) {
    const latest = BigInt(await rpc('eth_getTransactionCount', [submitter.address, 'latest']));
    const pending = BigInt(await rpc('eth_getTransactionCount', [submitter.address, 'pending']));
    if (pending !== latest) {
      print(`a transaction from the submitter ${submitter.address} is pending (nonce ${latest}): nothing sent; wait for it, then re-run`);
      return 1;
    }
  }
  if (!cfg.send) {
    print('dry run: nothing sent; re-run with --send to submit');
    return 0;
  }
  return submit({ cfg, rpc, print, submitter, call, pollMs });
}

/** Blocks searched for a refund when the gateway gives no deposit block: about 35 hours of Arbitrum's blocks. */
const REFUND_SEARCH_BLOCKS = 500_000;

/**
 * The transaction that refunded `paymentId`, if the escrow logged one since `depositBlock`: a Refunded of this
 * deposit, or a RefundedMany (a batch refund) whose witnesses include it. Never searches from genesis.
 */
async function findRefund(rpc, paymentId, depositBlock, escrow) {
  const refunded = ESCROW_ABI.getEvent('Refunded').topicHash;
  const refundedMany = ESCROW_ABI.getEvent('RefundedMany').topicHash;
  const fromBlock = Number.isSafeInteger(depositBlock)
    ? depositBlock
    : Math.max(0, Number(BigInt(await rpc('eth_blockNumber', []))) - REFUND_SEARCH_BLOCKS);
  const logs = await rpc('eth_getLogs', [{ address: escrow, topics: [[refunded, refundedMany]], fromBlock: toQuantity(fromBlock), toBlock: 'latest' }]);
  if (!Array.isArray(logs)) throw new RpcUnavailable(`eth_getLogs: ${shown(logs)}`);
  for (const log of logs) {
    if (log.topics?.[0] === refunded && sameHex(log.topics[1], paymentId)) return log.transactionHash;
    if (log.topics?.[0] === refundedMany) {
      const witnesses = ESCROW_ABI.parseLog(log)?.args.refundWitnesses ?? [];
      if (witnesses.some((w) => sameHex(w.depositId, paymentId))) return log.transactionHash;
    }
  }
  return null;
}

/** Broadcast errors that prove the node refused the transaction, so it is not out. */
const REFUSED = /nonce too low|insufficient funds|underpriced|intrinsic gas too low|less than block base fee|exceeds block gas limit|already known/i;

/** How many receipt polls --send waits, `pollMs` apart: 2 minutes at the default 2 s. */
const RECEIPT_POLLS = 60;

/**
 * Signs the simulated refund locally, prints its link, broadcasts it, and waits for the receipt. The link comes
 * before the broadcast, so whatever happens next the wallet admin knows which transaction to look for.
 */
async function submit({ cfg, rpc, print, submitter, call, pollMs }) {
  const link = (hash) => txLink(cfg.network, hash) ?? hash;
  const gasLimit = (BigInt(await rpc('eth_estimateGas', [call])) * 13n) / 10n;
  const gasPrice = BigInt(await rpc('eth_gasPrice', []));
  const nonce = Number(BigInt(await rpc('eth_getTransactionCount', [submitter.address, 'latest'])));
  const balance = BigInt(await rpc('eth_getBalance', [submitter.address, 'latest']));
  const needs = gasLimit * gasPrice * 2n;
  if (balance < needs) {
    throw new SetupError(`the submitter ${submitter.address} has ${formatEther(balance)} ETH on ${cfg.chainName}, the refund needs up to ${formatEther(needs)}: nothing sent; fund it, then re-run`);
  }
  const raw = await submitter.signTransaction({
    type: 2,
    chainId: cfg.chainId,
    nonce,
    to: call.to,
    data: call.data,
    gasLimit,
    maxFeePerGas: gasPrice * 2n, // what `needs` above pays for
    maxPriorityFeePerGas: 0n,
  });
  const hash = keccak256(raw);
  print(`sending ${link(hash)} from ${submitter.address}`);
  try {
    await rpc('eth_sendRawTransaction', [raw]);
  } catch (err) {
    if (!(err instanceof RpcError || err instanceof RpcUnavailable)) throw err;
    // An answer that doesn't prove a refusal (a timeout, a forwarding node's error) may come after the
    // transaction was passed on.
    if (!(err instanceof RpcError) || !REFUSED.test(err.message)) {
      print(`the refund may be out: ${link(hash)} (${err.message}); re-run without --send to check before sending again`);
      return 1;
    }
    // "already known": the node has this very transaction, so it is out.
    if (!/already known/i.test(err.message)) {
      print(`the ${cfg.chainName} RPC refused the transaction (${err.message}): nothing sent; re-run without --send to check, then again with it`);
      return 1;
    }
    print('the node already has it');
  }

  // From here the refund is out: whatever goes wrong, the wallet admin must check before sending again.
  try {
    return await minedOutcome({ cfg, rpc, print, call, hash, pollMs });
  } catch (err) {
    print(`the refund may be out: ${link(hash)} (${err.message}); re-run without --send to check before sending again`);
    return 1;
  }
}

/** Waits for the broadcast refund's receipt and says how it ended. Returns the exit code. */
async function minedOutcome({ cfg, rpc, print, call, hash, pollMs }) {
  const link = (txHash) => txLink(cfg.network, txHash) ?? txHash;
  let receipt;
  try {
    for (let i = 0; i < RECEIPT_POLLS && !receipt; i += 1) {
      receipt = await rpc('eth_getTransactionReceipt', [hash]);
      if (!receipt) await sleep(pollMs);
    }
  } catch (err) {
    if (!(err instanceof RpcUnavailable || err instanceof RpcError)) throw err;
    print(`the refund is out but its receipt could not be read (${err.message}): ${link(hash)}; re-run without --send to check`);
    return 1;
  }
  if (!receipt) {
    print(`the refund is out but not mined after ${RECEIPT_POLLS} checks: ${link(hash)}; re-run without --send to check (it sees the pending transaction)`);
    return 1;
  }
  if (receipt.status !== '0x1') {
    // The call again on the state its block left: near enough to name why (most likely another submitter's
    // refund in the same block, DepositNotFound).
    let reason = 'no reason';
    try {
      await rpc('eth_call', [call, receipt.blockNumber]);
    } catch (err) {
      if (err instanceof RpcError && err.isRevert) reason = decodeRevert(err.data).text;
      else if (!(err instanceof RpcUnavailable || err instanceof RpcError)) throw err;
    }
    print(`the refund reverted in ${link(hash)}: ${reason}; re-run without --send to check`);
    return 1;
  }
  const refunded = receipt.logs
    .filter((log) => log.address.toLowerCase() === cfg.escrow.toLowerCase())
    .map((log) => ESCROW_ABI.parseLog(log))
    .find((event) => event?.name === 'Refunded' && sameHex(event.args.depositId, cfg.paymentId));
  if (!refunded) {
    print(`the refund is mined in ${link(hash)} but carries no Refunded event of the smart contract: re-run without --send to check, and contact Atum support with the payment id if it still shows refund_available`);
    return 1;
  }
  print(`payment ${cfg.paymentId} refunded in ${link(hash)}: Refunded ${refunded.args.amount} of ${refunded.args.token} to ${refunded.args.depositor}`);
  print('the gateway shows refunded at its next check, which can take hours; re-run without --send to confirm meanwhile');
  return 0;
}
