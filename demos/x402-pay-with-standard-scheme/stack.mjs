// The stack this demo builds from the kit: a payer wallet on Arbitrum paying x402 merchants on Base in
// USDC, at most 0.10 USDC a payment, through the fulfillment proxy that can authorize. Every chain, token
// and limit the demo uses is named here; the kit's parts take them from this file.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { UsageError } from '../kit/runs/run-record.mjs';
import { x402Binding, x402Merchant } from '../kit/merchants/x402-standard-scheme/x402-merchant.mjs';
import { privyWalletAdmin } from '../kit/wallets/privy/privy-wallet-admin.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

// The authorization-capable fulfillment proxy on EVM mainnets. A typo here costs a deposit (the
// gateway accepts a proxy that can't authorize), so the config must name exactly this one.
export const FULFILLMENT_PROXY = '0x1FaF7640110Fb09BaD288dBEf5B4f676b0eC1932';

/** Where the payer deposits from. */
export const SOURCE = Object.freeze({
  network: 'eip155:42161',
  token: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
  symbol: 'USDC',
  decimals: 6,
  label: 'USDC on Arbitrum',
  chainName: 'Arbitrum',
  rpcSetting: 'ARBITRUM_RPC_URL',
  defaultRpc: 'https://arb1.arbitrum.io/rpc',
});
export const SOURCE_ASSET = `${SOURCE.network}/erc20:${SOURCE.token}`;

// The deposit's parties on Arbitrum mainnet, as production's /v1/defaults returns them: the settlement
// vault, the reserver (the settlement operator the vault pays) and the releaser. Pinned here, never taken
// from the gateway being paid (see "Deposit pins" in kit/README.md).
export const DEPOSIT_PINS = Object.freeze({
  escrow: '0x815d450F443466d52D3c1fB7a57D74D463D1E6F0',
  reserver: '0xA8062A58adBF640D4eA994da355C124F5866720C',
  releaser: '0x27050EE47befC43F4dF7807a7AA8073039e5fa89',
});

/** Where the merchant is paid. */
export const DESTINATION = Object.freeze({
  network: 'eip155:8453',
  token: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
  decimals: 6,
  label: 'USDC on Base',
  chainName: 'Base',
  defaultRpcs: ['https://mainnet.base.org', 'https://base-rpc.publicnode.com'],
});

// Demo cap: 0.10 USDC per payment.
export const MAX_AMOUNT = 100000n;
/** The most any demo payment takes from the payer (the demo wallet's Privy policy caps a deposit at it). */
export const MAX_SOURCE_AMOUNT = x402Binding({ destination: DESTINATION, maxAmount: MAX_AMOUNT }).maxSourceAmount;

const DEFAULT_RUNS_DIR = path.join(HERE, 'runs');

/** The source chain and the limits every demo wallet is held to, whichever service holds its key. */
export const WALLET_LIMITS = Object.freeze({
  ...SOURCE,
  depositPins: DEPOSIT_PINS,
  maxDeposit: MAX_SOURCE_AMOUNT,
  // The most a demo payment takes from the wallet: the you.com price (5000) plus the 1% cap margin.
  typicalDeposit: 5050n,
  // Enough for a take and a retake.
  paymentsNeeded: 2n,
  // Whoever holds the wallet's API credentials controls it: keep it small.
  maxBalance: 5_000_000n,
  maxGas: 1_000_000_000_000_000n,
  maxApprove: 2_000_000n,
  defaultRunsDir: DEFAULT_RUNS_DIR,
});

/** The demo wallet's admin: its balance, its Privy policy, and the one-time Permit2 approval. */
export const walletAdmin = privyWalletAdmin(WALLET_LIMITS);

/** The source chain as refund-admin takes it. */
export const REFUND_SOURCE = Object.freeze({
  network: SOURCE.network,
  chainName: SOURCE.chainName,
  rpcSetting: SOURCE.rpcSetting,
  defaultRpc: SOURCE.defaultRpc,
  defaultRunsDir: DEFAULT_RUNS_DIR,
  depositPins: DEPOSIT_PINS,
});

/**
 * The purchase flow's cfg (kit/atum/purchase.mjs) from settings in the environment's shape: GATEWAY_URL,
 * FULFILLMENT_PROXY (required, and refused unless it is the pinned one); optional SOURCE_ASSET, SOURCE_LABEL, BASE_RPC_URLS, PAY_X402_RUNS. `wallet`
 * is the wallet adapter that pays.
 */
export function purchaseConfig(env, { wallet, resumeCommand = 'pay-x402 resume' }) {
  const need = (name) => {
    if (!env[name]) throw new UsageError(`${name} is not set`);
    return env[name];
  };
  const rpcs = env.BASE_RPC_URLS ? env.BASE_RPC_URLS.split(',') : DESTINATION.defaultRpcs;
  const proxy = need('FULFILLMENT_PROXY');
  if (proxy.toLowerCase() !== FULFILLMENT_PROXY.toLowerCase()) {
    throw new UsageError(`FULFILLMENT_PROXY is ${proxy}, not ${FULFILLMENT_PROXY}: nothing sent`);
  }
  return {
    gateway: need('GATEWAY_URL'),
    proxy: FULFILLMENT_PROXY,
    sourceAsset: env.SOURCE_ASSET ?? SOURCE_ASSET,
    sourceLabel: env.SOURCE_LABEL ?? SOURCE.label,
    depositPins: DEPOSIT_PINS,
    runsDir: env.PAY_X402_RUNS ?? DEFAULT_RUNS_DIR,
    resumeCommand,
    merchant: x402Merchant({ destination: DESTINATION, maxAmount: MAX_AMOUNT, rpcs }),
    wallet,
    env,
  };
}
