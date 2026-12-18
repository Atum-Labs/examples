// Text for the screen and the agent: amounts, progress lines, and merchant-supplied text made safe to print.

const EXPLORERS = {
  'eip155:1': 'https://etherscan.io',
  'eip155:42161': 'https://arbiscan.io',
  'eip155:421614': 'https://sepolia.arbiscan.io',
  'eip155:8453': 'https://basescan.org',
  'eip155:84532': 'https://sepolia.basescan.org',
  'eip155:5042002': 'https://explorer.testnet.arc.io',
  'eip155:11155111': 'https://sepolia.etherscan.io',
  'eip155:11155420': 'https://optimism-sepolia.blockscout.com',
  'eip155:43113': 'https://testnet.snowtrace.io',
  'eip155:80002': 'https://amoy.polygonscan.com',
  'eip155:11142220': 'https://celo-sepolia.blockscout.com',
};

/** The explorer link of transaction `tx` on `chain` (a CAIP-2 id), or undefined for a chain without one here. */
export function txLink(chain, tx) {
  return EXPLORERS[chain] ? `${EXPLORERS[chain]}/tx/${tx}` : undefined;
}

/** The explorer link of the events of contract `address` on `chain`, or undefined for a chain without one here. */
export function eventsLink(chain, address) {
  return EXPLORERS[chain] ? `${EXPLORERS[chain]}/address/${address}#events` : undefined;
}

/** Atomic units as a decimal string with every decimal shown, so amounts line up on screen. */
export function units(atomic, decimals) {
  const value = BigInt(atomic);
  const scale = 10n ** BigInt(decimals);
  return `${value / scale}.${(value % scale).toString().padStart(decimals, '0')}`;
}

/**
 * One progress step for the screen, in the examples' terminal style: an emoji, what happened and the elapsed
 * time, then the explorer link indented on its own line when there is a tx.
 */
export function formatStep({ elapsedMs, text, chain, tx, emoji = '•' }) {
  const seconds = (elapsedMs / 1000).toFixed(1);
  const link = tx && txLink(chain, tx) ? `\n    ${txLink(chain, tx)}` : '';
  return `${emoji}  ${text}  (${seconds}s)${link}`;
}

/**
 * Merchant-supplied text made safe to print to an agent or a terminal: control and escape
 * characters removed (newline and tab kept), capped at `max` characters.
 */
export function cleanText(text, max) {
  return String(text).replace(/[\p{Cf}]|[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/gu, '').slice(0, max);
}

/** Merchant-supplied text kept on one line: line breaks and tabs become spaces, then cleanText. */
export function cleanLine(text, max) {
  return cleanText(String(text).replace(/[\r\n\t\u2028\u2029]/g, ' '), max);
}

const MERCHANT_LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

/**
 * Why a merchant URL can't be paid, if it can't: over plain http, anyone on the path could rewrite
 * the merchant's payment request and take the settlement operator's transfer. Loopback http stays
 * allowed for rehearsals.
 */
export function merchantUrlProblem(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return `${url} is not a URL`;
  }
  if (parsed.protocol === 'https:') return undefined;
  if (parsed.protocol === 'http:' && MERCHANT_LOOPBACK.has(parsed.hostname)) return undefined;
  return 'only https merchant URLs can be paid';
}

// The hosts plain http is allowed on for a setting, as the Privy signer allows them.
const SETTING_LOOPBACK = new Set(['127.0.0.1', 'localhost']);

/** Whether `value` is an https URL, or plain http on this machine (the tests' stubs). */
export function httpsOrLoopback(value) {
  try {
    const url = new URL(String(value));
    return url.protocol === 'https:' || (url.protocol === 'http:' && SETTING_LOOPBACK.has(url.hostname));
  } catch {
    return false;
  }
}
