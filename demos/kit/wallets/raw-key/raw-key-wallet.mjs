// The wallet adapter for a raw private key in a file (PAYER_KEY_FILE): for rehearsals from a shell, and
// for any stack that holds its own key. The key file must live outside the app folder, which gets
// copied and shared.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { Wallet } from 'ethers';
import { createSenderSigner } from '@atumlabs/payment-gateway-client';
import { UsageError } from '../../runs/run-record.mjs';
import { checkDeposit } from '../../atum/deposit-check.mjs';

/**
 * A private key from the contents of `setting` (PAYER_KEY_FILE, or refund-admin's REFUND_SUBMITTER_KEY), as
 * 0x-prefixed hex. A malformed key gets a fixed message naming only the setting: a parser's own error
 * (ethers' "invalid BytesLike value ...") echoes its input, and this output lands in an agent's transcript.
 */
export function parsePayerKey(content, setting = 'PAYER_KEY_FILE') {
  const key = String(content).trim();
  if (!/^(0x)?[0-9a-fA-F]{64}$/.test(key)) throw new Error(`${setting} must hold only a 32-byte hex private key`);
  return key.startsWith('0x') ? key : `0x${key}`;
}

/** The payer key must live outside the app dir, which gets copied into the skill and shared. */
export function assertKeyOutside(keyPath, appDir) {
  const rel = path.relative(path.resolve(appDir), path.resolve(keyPath));
  const outside = rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
  // Names the variable, not its value: a key path is not for the agent's transcript.
  if (!outside) throw new Error('PAYER_KEY_FILE is inside the app directory, which gets shared; keep the key outside');
}

/**
 * The SDK's raw-key signer behind checkDeposit, paying `token` from `network` to the stack's `pins`. Bind it per payment with
 * forPayment: `maxAmount` is the most the deposit may take. The SDK's own signer refuses a digest
 * that isn't its prehash's, so checking the prehash covers what it signs.
 */
export function rawKeySigner(sdkSigner, { network, token, pins, maxAmount }) {
  return {
    network,
    forPayment: (bound) => rawKeySigner(sdkSigner, { network, token, pins, maxAmount: bound.maxAmount }),
    async sign(signedMessage) {
      if (typeof maxAmount !== 'bigint') throw new Error('refusing to sign: no max amount (use forPayment)');
      if (!signedMessage.message_prehash) throw new Error('refusing to sign: the signed message has no message_prehash');
      checkDeposit(JSON.parse(signedMessage.message_prehash), { network, token, maxAmount, pins });
      return sdkSigner.sign(signedMessage);
    },
  };
}

/** The raw-key wallet adapter; `appDir` is the folder the key must stay out of. */
export function rawKeyWallet({ appDir }) {
  // Every refusal here is the payer's setup: re-running won't fix it.
  const load = (cfg) => {
    const keyFile = cfg.env.PAYER_KEY_FILE;
    if (!keyFile) throw new UsageError('PAYER_KEY_FILE is not set', 'setup');
    try {
      assertKeyOutside(keyFile, appDir);
    } catch (err) {
      throw new UsageError(err.message, 'setup');
    }
    let content;
    try {
      content = readFileSync(keyFile, 'utf8');
    } catch (err) {
      throw new UsageError(`PAYER_KEY_FILE can't be read (${err.code})`, 'setup');
    }
    let key;
    let address;
    try {
      key = parsePayerKey(content);
      address = new Wallet(key).address;
    } catch {
      // Never pass a parser's message on: it can carry the key.
      throw new UsageError('PAYER_KEY_FILE must hold only a 32-byte hex private key', 'setup');
    }
    const [network, asset] = cfg.sourceAsset.split('/');
    const sdkSigner = createSenderSigner(network, { provider: 'raw', privateKey: key, pinnedAddress: address });
    return { address, signer: rawKeySigner(sdkSigner, { network, token: asset?.split(':')[1], pins: cfg.depositPins }) };
  };
  return { kind: 'raw', address: (cfg) => load(cfg).address, load };
}
