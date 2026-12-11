// The Permit2 deposit a payer signs, as any wallet in the kit must check it before signing: its types,
// the parties pinned per source chain, and the check itself. A wallet adapter calls checkDeposit on
// the typed data the SDK hands it, whatever signs it afterwards.

// The Permit2 domain fields in the order the SDK signs them.
export const PERMIT2_DOMAIN_TYPE = [
  { name: 'name', type: 'string' },
  { name: 'chainId', type: 'uint256' },
  { name: 'verifyingContract', type: 'address' },
];

export const PERMIT2 = '0x000000000022D473030F116dDEE9F6B43aC78BA3';

// The Permit2 deposit's types as the SDK builds them (SDK 6.0.0), in order. A signer sends only
// these, and a wallet policy that matches typed data (Privy's) matches only when its types are
// exactly the ones signed, EIP712Domain first.
export const PERMIT2_DEPOSIT_TYPES = Object.freeze({
  PermitWitnessTransferFrom: [
    { name: 'permitted', type: 'TokenPermissions' },
    { name: 'spender', type: 'address' },
    { name: 'nonce', type: 'uint256' },
    { name: 'deadline', type: 'uint256' },
    { name: 'witness', type: 'DepositWitness' },
  ],
  TokenPermissions: [
    { name: 'token', type: 'address' },
    { name: 'amount', type: 'uint256' },
  ],
  DepositWitness: [
    { name: 'depositRequestHash', type: 'bytes32' },
    { name: 'destination', type: 'string' },
    { name: 'reserver', type: 'address' },
    { name: 'releaser', type: 'address' },
  ],
});
export const DEPOSIT_TYPED_DATA_TYPES = Object.freeze({ EIP712Domain: PERMIT2_DOMAIN_TYPE, ...PERMIT2_DEPOSIT_TYPES });
export const DEPOSIT_PRIMARY_TYPE = 'PermitWitnessTransferFrom';

// The deposit's parties per source chain, pinned here rather than taken from the gateway's /v1/defaults,
// which is where the SDK gets them: the escrow is the Permit2 spender (the settlement vault), the
// reserver names the settlement operator the vault pays, and the releaser signs the release. With any
// of them the gateway's choice, a wrong or intercepted gateway could route the deposit to itself.
// These are production-mainnet's values, as its /v1/defaults returns them (recorded in test/fixtures/).
const PRODUCTION = Object.freeze({
  escrow: '0x815d450F443466d52D3c1fB7a57D74D463D1E6F0',
  reserver: '0xA8062A58adBF640D4eA994da355C124F5866720C',
  releaser: '0x27050EE47befC43F4dF7807a7AA8073039e5fa89',
});
export const DEPOSIT_PINS = Object.freeze({ 'eip155:42161': PRODUCTION, 'eip155:8453': PRODUCTION });

const sameAddress = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

/**
 * Refuses typed data that isn't a Permit2 deposit of the source token to the pinned settlement vault,
 * reserver and releaser, on the signer's own chain, for at most the payment's max amount.
 * Every expected value comes from the signer's own settings, never from the typed data.
 */
export function checkDeposit({ domain, types, primaryType, message }, { network, token, maxAmount }) {
  if (primaryType !== DEPOSIT_PRIMARY_TYPE) throw new Error(`refusing to sign: ${primaryType} is not a Permit2 deposit`);
  if (JSON.stringify(types) !== JSON.stringify(PERMIT2_DEPOSIT_TYPES)) throw new Error("refusing to sign: the typed data's types are not the Permit2 deposit's");
  const chainId = Number(domain.chainId);
  if (`eip155:${chainId}` !== network) throw new Error(`refusing to sign: the deposit is for chain ${chainId}, this signer pays from ${network}`);
  if (!sameAddress(domain.verifyingContract, PERMIT2)) {
    throw new Error(`refusing to sign: the typed data is for ${domain.verifyingContract}, not Permit2`);
  }
  const pins = DEPOSIT_PINS[network];
  if (!pins) throw new Error(`refusing to sign: no settlement vault is pinned for ${network}`);
  if (!sameAddress(message?.spender, pins.escrow)) throw new Error(`refusing to sign: the deposit pays ${message?.spender}, not the settlement vault ${pins.escrow}`);
  if (!sameAddress(message.witness?.reserver, pins.reserver)) {
    throw new Error(`refusing to sign: the deposit's reserver is ${message.witness?.reserver}, not ${pins.reserver}`);
  }
  if (!sameAddress(message.witness?.releaser, pins.releaser)) {
    throw new Error(`refusing to sign: the deposit's releaser is ${message.witness?.releaser}, not ${pins.releaser}`);
  }
  if (!sameAddress(message.permitted?.token, token)) throw new Error(`refusing to sign: the deposit moves ${message.permitted?.token}, not ${token}`);
  if (BigInt(message.permitted.amount) > maxAmount) throw new Error(`refusing to sign: the deposit takes ${message.permitted.amount}, more than the payment's max ${maxAmount}`);
}
