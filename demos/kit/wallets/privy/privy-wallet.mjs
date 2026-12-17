// The wallet adapter for a Privy server wallet: PAYER_ADDRESS pays, and privy-signer signs its deposits.
// Every wallet adapter has this shape: address(cfg) for a preview, which signs nothing, and load(cfg)
// for a payment, which returns the payer and its SenderSigner.
import { UsageError } from '../../runs/run-record.mjs';
import { privySigner, privyEnv } from './privy-signer.mjs';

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
    try {
      privy = privyEnv(env);
    } catch (err) {
      throw new UsageError(err.message, 'setup');
    }
    const [network, asset] = cfg.sourceAsset.split('/');
    const signer = privySigner({ ...privy, payer: env.PAYER_ADDRESS, network, token: asset?.split(':')[1], pins: cfg.depositPins });
    return { address: env.PAYER_ADDRESS, signer };
  },
};
