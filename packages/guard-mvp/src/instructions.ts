import { PublicKey } from '@solana/web3.js';
import bs58 from 'bs58';
import {
  COMPUTE_BUDGET_PROGRAM_ID,
  STAKE_PROGRAM_ID,
  SYSTEM_PROGRAM_ID,
} from './constants.js';
import { isTokenProgram } from './accounts.js';

/** Instruksion i normalizuar (top-level ose i brendshëm nga CPI). */
export interface RawIx {
  programId: PublicKey;
  accounts: PublicKey[];
  data: Uint8Array;
  /** Indeksi i instruksionit top-level që e përmban. */
  topLevelIndex: number;
  /** true nëse vjen nga innerInstructions (CPI). */
  inner: boolean;
}

/** Ngjarje semantike që shqyrtojnë rregullat PAINS. */
export type IxEvent =
  | { kind: 'assign'; account: PublicKey; newOwner: PublicKey }
  | { kind: 'setAuthority'; target: PublicKey; authorityType: number; current: PublicKey; newAuthority: PublicKey | null }
  | { kind: 'stakeAuthorize'; stake: PublicKey; authority: PublicKey; newAuthority: PublicKey }
  | { kind: 'stakeWithdraw'; stake: PublicKey; authority: PublicKey; destination: PublicKey; lamports: bigint }
  | { kind: 'burn'; account: PublicKey; owner: PublicKey; amount: bigint }
  | { kind: 'approve'; source: PublicKey; delegate: PublicKey; owner: PublicKey; amount: bigint }
  | { kind: 'closeAccount'; account: PublicKey; destination: PublicKey; owner: PublicKey }
  | { kind: 'advanceNonce'; nonce: PublicKey }
  | { kind: 'solTransfer'; from: PublicKey; to: PublicKey; lamports: bigint }
  | { kind: 'tokenTransfer'; source: PublicKey; destination: PublicKey; owner: PublicKey; amount: bigint };

export interface LocatedEvent {
  event: IxEvent;
  programId: PublicKey;
  topLevelIndex: number;
  inner: boolean;
}

export const AuthorityType = { MintTokens: 0, FreezeAccount: 1, AccountOwner: 2, CloseAccount: 3 } as const;
const AUTHORITY_NAMES: Record<string, number> = {
  mintTokens: 0,
  freezeAccount: 1,
  accountOwner: 2,
  closeAccount: 3,
};

function dv(d: Uint8Array) {
  return new DataView(d.buffer, d.byteOffset, d.byteLength);
}
const ZERO = new PublicKey(new Uint8Array(32));

/** Dekodon bajtët e një instruksioni të njohur në ngjarje. Instruksionet e panjohura → []. */
export function decodeRaw(ix: Pick<RawIx, 'programId' | 'accounts' | 'data'>): IxEvent[] {
  const { programId: p, accounts: a, data: d } = ix;
  const acc = (i: number) => a[i] ?? ZERO;
  try {
    if (p.equals(SYSTEM_PROGRAM_ID) && d.length >= 4) {
      const tag = dv(d).getUint32(0, true);
      if (tag === 1 && d.length >= 36) return [{ kind: 'assign', account: acc(0), newOwner: new PublicKey(d.subarray(4, 36)) }];
      if (tag === 10) {
        const seedLen = Number(dv(d).getBigUint64(36, true));
        const ownerOff = 44 + seedLen;
        return [{ kind: 'assign', account: acc(0), newOwner: new PublicKey(d.subarray(ownerOff, ownerOff + 32)) }];
      }
      if (tag === 2 && d.length >= 12) return [{ kind: 'solTransfer', from: acc(0), to: acc(1), lamports: dv(d).getBigUint64(4, true) }];
      if (tag === 11) return [{ kind: 'solTransfer', from: acc(0), to: acc(2), lamports: dv(d).getBigUint64(4, true) }];
      if (tag === 4) return [{ kind: 'advanceNonce', nonce: acc(0) }];
      return [];
    }
    if (isTokenProgram(p) && d.length >= 1) {
      switch (d[0]) {
        case 3:
          return [{ kind: 'tokenTransfer', source: acc(0), destination: acc(1), owner: acc(2), amount: dv(d).getBigUint64(1, true) }];
        case 12:
          return [{ kind: 'tokenTransfer', source: acc(0), destination: acc(2), owner: acc(3), amount: dv(d).getBigUint64(1, true) }];
        case 4:
          return [{ kind: 'approve', source: acc(0), delegate: acc(1), owner: acc(2), amount: dv(d).getBigUint64(1, true) }];
        case 13:
          return [{ kind: 'approve', source: acc(0), delegate: acc(2), owner: acc(3), amount: dv(d).getBigUint64(1, true) }];
        case 6: {
          const hasNew = d[2] === 1 && d.length >= 35;
          return [{
            kind: 'setAuthority',
            target: acc(0),
            authorityType: d[1] ?? 255,
            current: acc(1),
            newAuthority: hasNew ? new PublicKey(d.subarray(3, 35)) : null,
          }];
        }
        case 9:
          return [{ kind: 'closeAccount', account: acc(0), destination: acc(1), owner: acc(2) }];
        case 8:
        case 15:
          return [{ kind: 'burn', account: acc(0), owner: acc(2), amount: dv(d).getBigUint64(1, true) }];
      }
      return [];
    }
    if (p.equals(STAKE_PROGRAM_ID) && d.length >= 4) {
      const tag = dv(d).getUint32(0, true);
      if (tag === 1 && d.length >= 36) return [{ kind: 'stakeAuthorize', stake: acc(0), authority: acc(2), newAuthority: new PublicKey(d.subarray(4, 36)) }];
      if (tag === 10) return [{ kind: 'stakeAuthorize', stake: acc(0), authority: acc(2), newAuthority: acc(3) }];
      // AuthorizeWithSeed: autoriteti rrjedh nga `base` (accounts[1]); new_authorized në data[4..36].
      if (tag === 8 && d.length >= 36) return [{ kind: 'stakeAuthorize', stake: acc(0), authority: acc(1), newAuthority: new PublicKey(d.subarray(4, 36)) }];
      // AuthorizeCheckedWithSeed: new authority është accounts[3] (signer).
      if (tag === 11) return [{ kind: 'stakeAuthorize', stake: acc(0), authority: acc(1), newAuthority: acc(3) }];
      if (tag === 4 && d.length >= 12) {
        return [{ kind: 'stakeWithdraw', stake: acc(0), destination: acc(1), authority: acc(4), lamports: dv(d).getBigUint64(4, true) }];
      }
    }
  } catch {
    // Të dhëna të korruptuara: injorohen këtu; simulimi dhe roja on-chain mbeten mbrojtja.
  }
  return [];
}

type ParsedLike = {
  program?: string;
  programId?: string | PublicKey;
  /** Format i kompiluar (CompiledInnerInstruction): indekse në listën e plotë të llogarive. */
  programIdIndex?: number;
  parsed?: unknown;
  accounts?: (string | PublicKey | number)[];
  data?: string;
};

const pk = (v: unknown): PublicKey | null => {
  if (v instanceof PublicKey) return v;
  if (typeof v === 'string') {
    try {
      return new PublicKey(v);
    } catch {
      return null;
    }
  }
  return null;
};
const big = (v: unknown): bigint => {
  if (typeof v === 'bigint') return v;
  if (typeof v === 'number' || typeof v === 'string') return BigInt(v);
  if (v && typeof v === 'object' && 'amount' in v) return big((v as { amount: unknown }).amount);
  return 0n;
};

/**
 * Normalizon një instruksion të brendshëm nga `simulateTransaction`. RPC-ja i kthen në format
 * `jsonParsed`: programet e njohura (system, spl-token, stake) vijnë si `{parsed: {type, info}}`,
 * të tjerat si `{programId, accounts, data(base58)}`.
 */
export function decodeInner(
  ix: ParsedLike,
  accountKeys: PublicKey[] = [],
): { programId: PublicKey; accounts: PublicKey[]; events: IxEvent[] } {
  const byIndex = (v: unknown) => (typeof v === 'number' ? accountKeys[v] ?? null : pk(v));
  const programId = (ix.programIdIndex !== undefined ? byIndex(ix.programIdIndex) : pk(ix.programId)) ?? ZERO;
  if (ix.parsed && typeof ix.parsed === 'object') {
    const { type, info } = ix.parsed as { type?: string; info?: Record<string, unknown> };
    const i = info ?? {};
    const accounts = Object.values(i).map(pk).filter((x): x is PublicKey => !!x);
    return { programId, accounts, events: fromParsed(programId, type ?? '', i) };
  }
  const accounts = (ix.accounts ?? []).map(byIndex).filter((x): x is PublicKey => !!x);
  let data: Uint8Array = new Uint8Array();
  try {
    if (typeof ix.data === 'string') data = bs58.decode(ix.data);
  } catch {
    // data e pavlefshme base58 → trajtohet si instruksion i panjohur
  }
  return { programId, accounts, events: decodeRaw({ programId, accounts, data }) };
}

function fromParsed(p: PublicKey, type: string, i: Record<string, unknown>): IxEvent[] {
  const k = (name: string) => pk(i[name]);
  const first = (...names: string[]) => names.map(k).find((x) => x) ?? ZERO;
  if (p.equals(SYSTEM_PROGRAM_ID)) {
    if (type === 'assign' || type === 'assignWithSeed') return [{ kind: 'assign', account: first('account'), newOwner: first('owner') }];
    if (type === 'transfer' || type === 'transferWithSeed')
      return [{ kind: 'solTransfer', from: first('source'), to: first('destination'), lamports: big(i.lamports) }];
    if (type === 'advanceNonce') return [{ kind: 'advanceNonce', nonce: first('nonceAccount') }];
    return [];
  }
  if (isTokenProgram(p)) {
    switch (type) {
      case 'transfer':
      case 'transferChecked':
        return [{
          kind: 'tokenTransfer',
          source: first('source'),
          destination: first('destination'),
          owner: first('authority', 'multisigAuthority', 'owner'),
          amount: big(i.amount ?? i.tokenAmount),
        }];
      case 'approve':
      case 'approveChecked':
        return [{
          kind: 'approve',
          source: first('source'),
          delegate: first('delegate'),
          owner: first('owner', 'multisigOwner'),
          amount: big(i.amount ?? i.tokenAmount),
        }];
      case 'setAuthority':
        return [{
          kind: 'setAuthority',
          target: first('account', 'mint'),
          authorityType: AUTHORITY_NAMES[String(i.authorityType)] ?? 255,
          current: first('authority', 'multisigAuthority'),
          newAuthority: k('newAuthority'),
        }];
      case 'closeAccount':
        return [{ kind: 'closeAccount', account: first('account'), destination: first('destination'), owner: first('owner', 'multisigOwner') }];
      case 'burn':
      case 'burnChecked':
        return [{ kind: 'burn', account: first('account'), owner: first('authority', 'multisigAuthority', 'owner'), amount: big(i.amount ?? i.tokenAmount) }];
    }
    return [];
  }
  if (p.equals(STAKE_PROGRAM_ID)) {
    switch (type) {
      case 'authorize':
      case 'authorizeChecked':
      case 'authorizeWithSeed':
      case 'authorizeCheckedWithSeed':
        return [{
          kind: 'stakeAuthorize',
          stake: first('stakeAccount'),
          authority: first('authority', 'authorityBase'),
          newAuthority: first('newAuthority', 'newAuthorized'),
        }];
      case 'withdraw':
        return [{
          kind: 'stakeWithdraw',
          stake: first('stakeAccount'),
          destination: first('destination'),
          authority: first('withdrawAuthority'),
          lamports: big(i.lamports),
        }];
    }
  }
  return [];
}

export function isComputeBudget(p: PublicKey) {
  return p.equals(COMPUTE_BUDGET_PROGRAM_ID);
}
