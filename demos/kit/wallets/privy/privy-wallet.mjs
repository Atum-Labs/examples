// The wallet adapter for a Privy server wallet: PAYER_ADDRESS pays, and privy-signer signs its deposits with
// the agent's key, agent.key in PRIVY_KEYS_DIR (wallet-admin keys makes it).
// Every wallet adapter has this shape: address(cfg) for a preview, which signs nothing, and load(cfg)
// for a payment, which returns the payer and its SenderSigner.
import path from 'node:path';
import { UsageError } from '../../runs/run-record.mjs';
import { privySigner, privyEnv } from './privy-signer.mjs';
import { KEY_FILES, keysDir, readKeyFile } from './privy-auth.mjs';

export const privyWallet = {
  kind: 'privy',
  address(cfg) {
    if (!cfg.env.PAYER_ADDRESS) throw new UsageError('PAYER_ADDRESS is not set');
    return cfg.env.PAYER_ADDRESS;
  },
  load(cfg) {
    const env = cfg.env;
    if (!env.PAYER_ADDRESS) throw new UsageError('PAYER_ADDRESS is not set', 'setup');
    let privy;
    let agent;
    try {
      privy = privyEnv(env);
      agent = readKeyFile(path.join(keysDir(env), KEY_FILES.agent));
    } catch (err) {
      throw new UsageError(err.message, 'setup');
    }
    const [network, asset] = cfg.sourceAsset.split('/');
    const signer = privySigner({ ...privy, agent, payer: env.PAYER_ADDRESS, network, token: asset?.split(':')[1], pins: cfg.depositPins });
    return { address: env.PAYER_ADDRESS, signer };
  },
};
