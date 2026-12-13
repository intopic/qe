import {
  AccountInfo,
  AddressLookupTableAccount,
  ComputeBudgetProgram,
  Keypair,
  PublicKey,
} from '@solana/web3.js';
import { GuardConnection } from '../src/guard.js';
import { SPL_TOKEN_PROGRAM_ID, SYSTEM_PROGRAM_ID } from '../src/constants.js';
import { CONFIG_LEN, guardConfigAddress } from '../src/config.js';
import { PRICE_UPDATE_V2_DISCRIMINATOR, PYTH_RECEIVER_ID, SOL_USD_FEED_ID, SOL_USD_PRICE_ACCOUNT } from '../src/price.js';

export const BLOCKHASH = '11111111111111111111111111111111';
export const GUARD_ID = new PublicKey('GuardSo1121111111111111111111111111111111111');
export const GUARD_CONFIG = guardConfigAddress(GUARD_ID);
export const TREASURY = new PublicKey('Treasury11111111111111111111111111111111111');
/** 1 cent në mikro-USD. */
export const CENT = 10_000n;
/** SOL/USD = $125 (12_500_000_000 · 10^-8) → 1 cent = 80_000 lamports. */
export const SOL_PRICE = 12_500_000_000n;
export const PROTECTION_FEE = 80_000n;
export const FALLBACK_FEE = 70_000n;

export function guardConfigAcct(fallbackFeeLamports: bigint, feeUsdMicros: bigint = CENT, owner: PublicKey = GUARD_ID): Acct {
  const data = new Uint8Array(CONFIG_LEN);
  data[0] = 0xc0;
  data.set(Keypair.generate().publicKey.toBytes(), 2);
  data.set(TREASURY.toBytes(), 34);
  const v = new DataView(data.buffer);
  v.setUint32(66, Number(fallbackFeeLamports), true);
  v.setUint32(70, Number(feeUsdMicros), true);
  return { lamports: 1_405_920n, owner, data };
}

/** Llogari `PriceUpdateV2` e Pyth për SOL/USD, e publikuar `ageSecs` më parë. */
export function solUsdPriceAcct(price: bigint = SOL_PRICE, ageSecs = 5): Acct {
  const data = new Uint8Array(134);
  data.set(PRICE_UPDATE_V2_DISCRIMINATOR, 0);
  data[40] = 1;
  data.set(Uint8Array.from(Buffer.from(SOL_USD_FEED_ID, 'hex')), 41);
  const v = new DataView(data.buffer);
  v.setBigInt64(73, price, true);
  v.setBigUint64(81, price / 1_000n, true);
  v.setInt32(89, -8, true);
  v.setBigInt64(93, BigInt(Math.floor(Date.now() / 1000) - ageSecs), true);
  return { lamports: 1_000_000n, owner: PYTH_RECEIVER_ID, data };
}
export const SOL_USD_PRICE = SOL_USD_PRICE_ACCOUNT;
export const SOL = 1_000_000_000n;

export interface Acct {
  lamports: bigint;
  owner: PublicKey;
  data: Uint8Array;
}

export function sysAcct(lamports: bigint): Acct {
  return { lamports, owner: SYSTEM_PROGRAM_ID, data: new Uint8Array() };
}

export function tokenAcct(opts: {
  mint: PublicKey;
  owner: PublicKey;
  amount: bigint;
  program?: PublicKey;
  delegate?: PublicKey;
  closeAuthority?: PublicKey;
  isNative?: boolean;
}): Acct {
  const d = new Uint8Array(165);
  const dv = new DataView(d.buffer);
  d.set(opts.mint.toBytes(), 0);
  d.set(opts.owner.toBytes(), 32);
  dv.setBigUint64(64, opts.amount, true);
  if (opts.delegate) {
    dv.setUint32(72, 1, true);
    d.set(opts.delegate.toBytes(), 76);
  }
  d[108] = 1;
  if (opts.isNative) dv.setUint32(109, 1, true);
  if (opts.closeAuthority) {
    dv.setUint32(129, 1, true);
    d.set(opts.closeAuthority.toBytes(), 133);
  }
  return { lamports: 2_039_280n, owner: opts.program ?? SPL_TOKEN_PROGRAM_ID, data: d };
}

export interface SimScript {
  /** Gjendja pas ekzekutimit; adresat që mungojnë = të pandryshuara; null = e mbyllur. */
  post: Map<string, Acct | null>;
  inner?: { index: number; instructions: unknown[] }[];
  err?: unknown;
}

export class MockConnection implements GuardConnection {
  calls = { simulate: 0, getMultiple: 0 };
  lastSimAddresses: string[] = [];
  constructor(
    public state: Map<string, Acct>,
    public script: SimScript,
    public alts: AddressLookupTableAccount[] = [],
  ) {
    // Konfigurimi on-chain i rojes, si pas InitConfig.
    if (!state.has(GUARD_CONFIG.toBase58())) state.set(GUARD_CONFIG.toBase58(), guardConfigAcct(FALLBACK_FEE));
    if (!state.has(SOL_USD_PRICE_ACCOUNT.toBase58())) state.set(SOL_USD_PRICE_ACCOUNT.toBase58(), solUsdPriceAcct());
  }

  async getMultipleAccountsInfo(keys: PublicKey[]): Promise<(AccountInfo<Buffer> | null)[]> {
    this.calls.getMultiple++;
    return keys.map((k) => {
      const a = this.state.get(k.toBase58());
      return a ? { lamports: Number(a.lamports), owner: a.owner, data: Buffer.from(a.data), executable: false, rentEpoch: 0 } : null;
    });
  }

  async getAddressLookupTable(key: PublicKey) {
    return { context: { slot: 1 }, value: this.alts.find((a) => a.key.equals(key)) ?? null };
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async simulateTransaction(_tx: any, config?: any): Promise<any> {
    this.calls.simulate++;
    const addrs: string[] = config?.accounts?.addresses ?? [];
    this.lastSimAddresses = addrs;
    const accounts = addrs.map((a) => {
      const v = this.script.post.has(a) ? this.script.post.get(a) : this.state.get(a);
      if (!v) return null;
      return {
        lamports: Number(v.lamports),
        owner: v.owner.toBase58(),
        data: [Buffer.from(v.data).toString('base64'), 'base64'],
        executable: false,
        rentEpoch: 0,
      };
    });
    return {
      context: { slot: 1 },
      value: { err: this.script.err ?? null, logs: [], accounts, innerInstructions: this.script.inner ?? [], unitsConsumed: 1000 },
    };
  }
}

export const kp = () => Keypair.generate();
export const cuLimit = (units: number) => ComputeBudgetProgram.setComputeUnitLimit({ units });
export const cuPrice = (microLamports: number) => ComputeBudgetProgram.setComputeUnitPrice({ microLamports });
