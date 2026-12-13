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

export const BLOCKHASH = '11111111111111111111111111111111';
export const GUARD_ID = new PublicKey('GuardSo1121111111111111111111111111111111111');
export const GUARD_CONFIG = guardConfigAddress(GUARD_ID);
export const TREASURY = new PublicKey('Treasury11111111111111111111111111111111111');
export const PROTECTION_FEE = 70_000n;

export function guardConfigAcct(feeLamports: bigint, owner: PublicKey = GUARD_ID): Acct {
  const data = new Uint8Array(CONFIG_LEN);
  data[0] = 0xc0;
  data.set(Keypair.generate().publicKey.toBytes(), 2);
  data.set(TREASURY.toBytes(), 34);
  new DataView(data.buffer).setBigUint64(66, feeLamports, true);
  return { lamports: 1_405_920n, owner, data };
}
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
    if (!state.has(GUARD_CONFIG.toBase58())) state.set(GUARD_CONFIG.toBase58(), guardConfigAcct(PROTECTION_FEE));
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
