import { Buffer } from 'buffer';
import { PublicKey } from '@solana/web3.js';
import { SPL_TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, TOKEN_ACCOUNT_LEN } from './constants.js';

/** Gjendja minimale e një llogarie (para ose pas simulimit). */
export interface AccountState {
  lamports: bigint;
  owner: PublicKey;
  data: Uint8Array;
}

export interface TokenAccountState {
  programId: PublicKey;
  mint: PublicKey;
  owner: PublicKey;
  amount: bigint;
  delegate: PublicKey | null;
  state: number;
  isNative: boolean;
  closeAuthority: PublicKey | null;
}

export function isTokenProgram(p: PublicKey): boolean {
  return p.equals(SPL_TOKEN_PROGRAM_ID) || p.equals(TOKEN_2022_PROGRAM_ID);
}

function u32(d: Uint8Array, o: number): number {
  return new DataView(d.buffer, d.byteOffset, d.byteLength).getUint32(o, true);
}
function u64(d: Uint8Array, o: number): bigint {
  return new DataView(d.buffer, d.byteOffset, d.byteLength).getBigUint64(o, true);
}

/** Lexon llogarinë token me offset-et e njëjta si programi on-chain. Kthen null nëse s'është llogari token. */
export function parseTokenAccount(a: AccountState | null | undefined): TokenAccountState | null {
  if (!a || a.lamports === 0n || !isTokenProgram(a.owner)) return null;
  const d = a.data;
  if (d.length < TOKEN_ACCOUNT_LEN) return null;
  if (d.length > TOKEN_ACCOUNT_LEN) {
    // Vetëm Token-2022 me extensions dhe AccountType::Account (2).
    if (!a.owner.equals(TOKEN_2022_PROGRAM_ID) || d[165] !== 2) return null;
  }
  const state = d[108]!;
  if (state === 0) return null;
  return {
    programId: a.owner,
    mint: new PublicKey(d.subarray(0, 32)),
    owner: new PublicKey(d.subarray(32, 64)),
    amount: u64(d, 64),
    delegate: u32(d, 72) !== 0 ? new PublicKey(d.subarray(76, 108)) : null,
    state,
    isNative: u32(d, 109) !== 0,
    closeAuthority: u32(d, 129) !== 0 ? new PublicKey(d.subarray(133, 165)) : null,
  };
}

/** Token-2022: kthen PermanentDelegate të mint-it (extension type 12), ose null. */
export function mintPermanentDelegate(mint: AccountState | null | undefined): PublicKey | null {
  if (!mint || !mint.owner.equals(TOKEN_2022_PROGRAM_ID)) return null;
  const d = mint.data;
  if (d.length <= 166 || d[165] !== 1) return null;
  const dv = new DataView(d.buffer, d.byteOffset, d.byteLength);
  let o = 166;
  while (o + 4 <= d.length) {
    const type = dv.getUint16(o, true);
    const len = dv.getUint16(o + 2, true);
    if (type === 0) break; // Uninitialized: fundi i TLV
    if (type === 12 && len === 32 && o + 36 <= d.length) {
      const key = d.subarray(o + 4, o + 36);
      return key.every((b) => b === 0) ? null : new PublicKey(key);
    }
    o += 4 + len;
  }
  return null;
}

export function fromBase64Account(v: { lamports: number; owner: string; data: unknown } | null): AccountState | null {
  if (!v) return null;
  let data: Uint8Array = new Uint8Array();
  if (Array.isArray(v.data) && typeof v.data[0] === 'string') data = Uint8Array.from(Buffer.from(v.data[0], 'base64'));
  else if (v.data instanceof Uint8Array) data = v.data;
  return { lamports: BigInt(v.lamports), owner: new PublicKey(v.owner), data };
}
