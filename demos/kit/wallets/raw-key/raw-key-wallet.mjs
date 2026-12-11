// The wallet adapter for a raw private key in a file (PAYER_KEY_FILE): for rehearsals from a shell, and
// for any stack that holds its own key. The key file must live outside the app folder, which gets
// copied and shared.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { Wallet } from 'ethers';
import { createSenderSigner } from '@atumlabs/payment-gateway-client';
import { UsageError } from '../../runs/run-record.mjs';

/**
 * The payer's private key from the contents of PAYER_KEY_FILE, as 0x-prefixed hex. A malformed file
 * gets a fixed message: a parser's own error (ethers' "invalid BytesLike value ...") echoes its
 * input, and this output lands in an agent's transcript.
 */
export function parsePayerKey(content) {
  const key = String(content).trim();
  if (!/^(0x)?[0-9a-fA-F]{64}$/.test(key)) throw new Error('PAYER_KEY_FILE must hold only a 32-byte hex private key');
  return key.startsWith('0x') ? key : `0x${key}`;
}

/** The payer key must live outside the app dir, which gets copied into the skill and shared. */
export function assertKeyOutside(keyPath, appDir) {
  const rel = path.relative(path.resolve(appDir), path.resolve(keyPath));
  const outside = rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
  // Names the variable, not its value: a key path is not for the agent's transcript.
  if (!outside) throw new Error('PAYER_KEY_FILE is inside the app directory, which gets shared; keep the key outside');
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
    const sourceChain = cfg.sourceAsset.split('/')[0];
    return { address, signer: createSenderSigner(sourceChain, { provider: 'raw', privateKey: key, pinnedAddress: address }) };
  };
  return { kind: 'raw', address: (cfg) => load(cfg).address, load };
}
