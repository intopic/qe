// Tarifa e mbrojtjes në USD, e konvertuar në lamports me çmimin SOL/USD të Pyth.
// Pasqyron `price.rs` te programi blink-state-guard: i njëjti format, kufij dhe rrumbullakim.
import { PublicKey } from '@solana/web3.js';
import type { GuardConfig } from './config.js';
import { MAX_FEE_LAMPORTS } from './config.js';

/** Pyth Solana Receiver: pronari i llogarive të çmimit. */
export const PYTH_RECEIVER_ID = new PublicKey('rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ');
/** Llogaria "sponsored" SOL/USD e push oracle-it të Pyth (e njëjta në Mainnet dhe Devnet). */
export const SOL_USD_PRICE_ACCOUNT = new PublicKey('7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE');
export const SOL_USD_FEED_ID = 'ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d';
export const PRICE_UPDATE_V2_DISCRIMINATOR = [34, 241, 35, 99, 157, 126, 244, 205];
/** Çmimi më i vjetër se kaq (sekonda) nuk përdoret. */
export const MAX_PRICE_AGE_SECS = 300n;
/** Pasiguria maksimale e çmimit (bps). */
export const MAX_CONF_BPS = 200n;

export interface SolUsdPrice {
  /** Çmimi = price · 10^-negExp USD. */
  price: bigint;
  negExp: number;
  publishTime: bigint;
}

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

/** Çmimi nëse llogaria është `PriceUpdateV2` e vlefshme, e freskët dhe e sigurt; ndryshe null. */
export function parseSolUsdPrice(account: { owner: PublicKey; data: Uint8Array } | null, nowSecs: bigint): SolUsdPrice | null {
  const d = account?.data;
  if (!account || !d || !account.owner.equals(PYTH_RECEIVER_ID) || d.length < 101) return null;
  if (PRICE_UPDATE_V2_DISCRIMINATOR.some((b, i) => d[i] !== b) || d[40] !== 1 || hex(d.subarray(41, 73)) !== SOL_USD_FEED_ID) return null;
  const v = new DataView(d.buffer, d.byteOffset, d.byteLength);
  const price = v.getBigInt64(73, true);
  const conf = v.getBigUint64(81, true);
  const exponent = v.getInt32(89, true);
  const publishTime = v.getBigInt64(93, true);
  if (price <= 0n || exponent < -18 || exponent > 0 || nowSecs - publishTime > MAX_PRICE_AGE_SECS) return null;
  if (conf * 10_000n > price * MAX_CONF_BPS) return null;
  return { price, negExp: -exponent, publishTime };
}

/** Tarifa në lamports që do të marrë roja, me të njëjtën formulë si programi. */
export function protectionFeeLamports(config: GuardConfig, price: SolUsdPrice | null): bigint {
  if (config.feeUsdMicros === 0n || !price) return config.fallbackFeeLamports;
  const lamports = (config.feeUsdMicros * 1_000n * 10n ** BigInt(price.negExp)) / price.price;
  return lamports < MAX_FEE_LAMPORTS ? lamports : MAX_FEE_LAMPORTS;
}
