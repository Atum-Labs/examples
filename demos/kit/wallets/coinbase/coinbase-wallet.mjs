// The wallet adapter for a Coinbase CDP server account: PAYER_ADDRESS pays, and coinbase-signer signs its
// deposits with the CDP API key and wallet secret from the env. It needs fresh signed requests, so it
// suits a shell or a shell agent, not an agent whose credentials are fixed headers.
import { UsageError } from '../../runs/run-record.mjs';
import { coinbaseSigner } from './coinbase-signer.mjs';
import { cdpEnv } from './cdp-auth.mjs';

export const coinbaseWallet = {
  kind: 'coinbase',
  address(cfg) {
    if (!cfg.env.PAYER_ADDRESS) throw new UsageError('PAYER_ADDRESS is not set');
    return cfg.env.PAYER_ADDRESS;
  },
  load(cfg) {
    const env = cfg.env;
    if (!env.PAYER_ADDRESS) throw new UsageError('PAYER_ADDRESS is not set', 'setup');
    let cdp;
    try {
      cdp = cdpEnv(env);
    } catch (err) {
      throw new UsageError(err.message, 'setup');
    }
    const [network, asset] = cfg.sourceAsset.split('/');
    const signer = coinbaseSigner({ cdp, payer: env.PAYER_ADDRESS, network, token: asset?.split(':')[1] });
    return { address: env.PAYER_ADDRESS, signer };
  },
};
