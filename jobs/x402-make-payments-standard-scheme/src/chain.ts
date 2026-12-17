/*
 * Copyright (c) 2026 Atum Labs, Inc.
 * SPDX-License-Identifier: MIT
 */

import { createPublicClient, http, parseAbi, type PublicClient } from "viem";
import { x402Facilitator } from "@x402/core/facilitator";
import { registerExactEvmScheme } from "@x402/evm/exact/facilitator";
import { toFacilitatorEvmSigner } from "@x402/evm";
import type { AcceptEntry, TokenDomain } from "./entry.js";

// The merchant's chain, read-only. The payer never sends a transaction here: the merchant's
// facilitator submits the transfer. The payer reads four things:
//   - the token's signing domain, which the merchant's offer must name;
//   - the chain's clock, which is what the transfer's validBefore is judged against;
//   - the stock x402 verify, run on the exact payment it is about to send, so a transfer the
//     merchant would refuse is held instead of sent;
//   - whether the transfer was used, which says the merchant was paid when its answer doesn't.

export interface MerchantChain {
  tokenDomain(asset: string): Promise<TokenDomain>;
  /** The latest block's timestamp, in seconds. */
  now(): Promise<number>;
  /** The merchant facilitator's own verify of `payload` against `entry`. */
  verify(payload: unknown, entry: AcceptEntry): Promise<VerifyResult>;
  /** Whether the transfer was used: true once the merchant's facilitator submitted it. */
  authorizationUsed(asset: string, from: string, nonce: string): Promise<boolean>;
}

export interface VerifyResult {
  isValid: boolean;
  invalidReason?: string;
}

const TOKEN = parseAbi([
  "function name() view returns (string)",
  "function version() view returns (string)",
  "function authorizationState(address authorizer, bytes32 nonce) view returns (bool)",
]);

/** A revert is an answer about the payment (a used nonce); any other read error is the RPC failing. */
function isRevert(err: unknown): boolean {
  for (let e = err as { name?: string; cause?: unknown } | undefined; e; e = e.cause as typeof e) {
    if (e.name === "ExecutionRevertedError") return true;
  }
  return false;
}

/**
 * The stock x402 facilitator's verify on `network`, reading through `client` and never writing.
 * The stock verify answers "invalid" when its own reads fail, which would look like a refusal of
 * the payment. So the signer records read failures, and the verify throws on them instead: the
 * RPC failed, the merchant has not answered. A revert stays an answer (that is how the verify
 * reports a used nonce).
 */
export function stockVerifier(client: PublicClient, network: string) {
  const readFailures: unknown[] = [];
  const track =
    <A, R>(fn: (args: A) => Promise<R>) =>
    async (args: A): Promise<R> => {
      try {
        return await fn(args);
      } catch (err) {
        if (!isRevert(err)) readFailures.push(err);
        throw err;
      }
    };
  const neverWrites = async (): Promise<never> => {
    throw new Error("the payer never sends a transaction on the merchant's chain");
  };
  const signer = toFacilitatorEvmSigner({
    address: "0x0000000000000000000000000000000000000001",
    readContract: track((a: Parameters<PublicClient["readContract"]>[0]) => client.readContract(a)),
    verifyTypedData: track((a: Parameters<PublicClient["verifyTypedData"]>[0]) => client.verifyTypedData(a)),
    getCode: track((a: Parameters<PublicClient["getCode"]>[0]) => client.getCode(a)),
    writeContract: neverWrites,
    sendTransaction: neverWrites,
    waitForTransactionReceipt: neverWrites,
  } as unknown as Parameters<typeof toFacilitatorEvmSigner>[0]);
  const facilitator = new x402Facilitator();
  registerExactEvmScheme(facilitator, { signer, networks: network as `${string}:${string}` });

  return async (payload: unknown, entry: AcceptEntry): Promise<VerifyResult> => {
    readFailures.length = 0;
    const result = await facilitator.verify(
      payload as Parameters<typeof facilitator.verify>[0],
      entry as Parameters<typeof facilitator.verify>[1],
    );
    if (!result.isValid && readFailures.length > 0) {
      const failure = readFailures[0] as { shortMessage?: string; message?: string };
      throw new Error(`the RPC could not answer the verify: ${failure.shortMessage ?? failure.message}`);
    }
    return result;
  };
}

export function merchantChain(rpcUrl: string, network: string): MerchantChain {
  const client = createPublicClient({ transport: http(rpcUrl, { retryCount: 1 }) }) as PublicClient;
  const verify = stockVerifier(client, network);

  return {
    async tokenDomain(asset) {
      const address = asset as `0x${string}`;
      const [name, version] = await Promise.all([
        client.readContract({ address, abi: TOKEN, functionName: "name" }),
        client.readContract({ address, abi: TOKEN, functionName: "version" }),
      ]);
      return { name, version };
    },
    async now() {
      return Number((await client.getBlock({ blockTag: "latest" })).timestamp);
    },
    verify,
    async authorizationUsed(asset, from, nonce) {
      return client.readContract({
        address: asset as `0x${string}`,
        abi: TOKEN,
        functionName: "authorizationState",
        args: [from as `0x${string}`, nonce as `0x${string}`],
      });
    },
  };
}
