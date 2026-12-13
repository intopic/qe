// Tarifa e shërbimit SOL-12: fikse $0.05 për çdo transaksion të mbrojtur (kur ngjitet roja).
// Nuk është cilësim i përdoruesit; ndryshohet këtu dhe publikohet me versionin e ri të extension-it.
import type { Network } from './settings';

export const SERVICE_FEE_USD_CENTS = 5;

/** Ku shkon tarifa. Bosh = pa tarifë në atë rrjet. Llogaria duhet të ekzistojë (me SOL) në rrjet. */
export const FEE_RECIPIENT: Record<Network, string> = {
  mainnet: '',
  devnet: 'F6gAwQf6LhnaXpEz5EgBFW2Anf5PTW2Xqix5qHimqese',
  localnet: '',
};

/** Çmimi i SOL më i vjetër se kaq nuk përdoret (s'merret tarifë në vend që të merret gabim). */
export const PRICE_MAX_AGE_MS = 30 * 60_000;

/** $ → lamports me çmimin aktual; null nëse s'kemi çmim të vlefshëm. */
export function feeLamports(cents: number, price: { usd: number; ts: number } | undefined, nowMs = Date.now()): bigint | null {
  if (!price || !(price.usd > 1) || nowMs - price.ts > PRICE_MAX_AGE_MS) return null;
  return BigInt(Math.round((cents / 100 / price.usd) * 1e9));
}
