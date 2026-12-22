// The Permit2 deposit a payer signs, as any wallet in the kit must check it before signing: its types
// and the check itself. A wallet adapter calls checkDeposit on the typed data the SDK hands it,
// whatever signs it afterwards, with the parties its stack pins.

// The Permit2 domain fields in the order the SDK signs them.
export const PERMIT2_DOMAIN_TYPE = [
  { name: 'name', type: 'string' },
  { name: 'chainId', type: 'uint256' },
  { name: 'verifyingContract', type: 'address' },
];

export const PERMIT2 = '0x000000000022D473030F116dDEE9F6B43aC78BA3';

// The Permit2 deposit's types as the SDK builds them (SDK 7.0.0), in order. A signer sends only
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

const sameAddress = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

/**
 * Refuses typed data that isn't a Permit2 deposit of the source token to the pinned escrow contract,
 * reserver and releaser, on the signer's own chain, for at most the payment's max amount.
 * Every expected value comes from the signer's own settings, never from the typed data.
 *
 * `pins` ({ escrow, reserver, releaser }) are the deposit's parties on `network`, which the stack names
 * (its config's depositPins) rather than taking them from the gateway's /v1/defaults, where the SDK
 * gets them: the escrow is the Permit2 spender (the smart contract that holds the deposit), the reserver names the
 * settlement operator the contract pays, and the releaser signs the release. With any of them the
 * gateway's choice, a wrong or intercepted gateway could route the deposit to itself.
 */
export function checkDeposit({ domain, types, primaryType, message }, { network, token, maxAmount, pins }) {
  if (primaryType !== DEPOSIT_PRIMARY_TYPE) throw new Error(`refusing to sign: ${primaryType} is not a Permit2 deposit`);
  if (JSON.stringify(types) !== JSON.stringify(PERMIT2_DEPOSIT_TYPES)) throw new Error("refusing to sign: the typed data's types are not the Permit2 deposit's");
  const chainId = Number(domain.chainId);
  if (`eip155:${chainId}` !== network) throw new Error(`refusing to sign: the deposit is for chain ${chainId}, this signer pays from ${network}`);
  if (!sameAddress(domain.verifyingContract, PERMIT2)) {
    throw new Error(`refusing to sign: the typed data is for ${domain.verifyingContract}, not Permit2`);
  }
  if (!pins?.escrow || !pins.reserver || !pins.releaser) {
    throw new Error(`refusing to sign: the stack pins no escrow contract, reserver and releaser for ${network}`);
  }
  if (!sameAddress(message?.spender, pins.escrow)) throw new Error(`refusing to sign: the deposit pays ${message?.spender}, not the escrow contract ${pins.escrow}`);
  if (!sameAddress(message.witness?.reserver, pins.reserver)) {
    throw new Error(`refusing to sign: the deposit's reserver is ${message.witness?.reserver}, not ${pins.reserver}`);
  }
  if (!sameAddress(message.witness?.releaser, pins.releaser)) {
    throw new Error(`refusing to sign: the deposit's releaser is ${message.witness?.releaser}, not ${pins.releaser}`);
  }
  if (!sameAddress(message.permitted?.token, token)) throw new Error(`refusing to sign: the deposit moves ${message.permitted?.token}, not ${token}`);
  if (BigInt(message.permitted.amount) > maxAmount) throw new Error(`refusing to sign: the deposit takes ${message.permitted.amount}, more than the payment's max ${maxAmount}`);
}
