import { Buffer } from 'buffer';
import { PublicKey, TransactionInstruction } from '@solana/web3.js';
import { MAX_TOKEN_CHECKS, SYSTEM_PROGRAM_ID, SYSVAR_INSTRUCTIONS_ID } from './constants.js';
import { guardConfigAddress } from './config.js';
import { SOL_USD_PRICE_ACCOUNT } from './price.js';

export const GF_CHECK_LAST_IX = 1 << 0;
export const GF_CHECK_USER_SYS_OWNER = 1 << 1;
export const TF_REQUIRE_USER_OWNER = 1 << 0;
export const TF_REQUIRE_NO_DELEGATE = 1 << 1;
export const TF_REQUIRE_NO_CLOSE_AUTH = 1 << 2;
export const TF_ALLOW_CLOSED_IF_ZERO = 1 << 3;

export interface TokenCheck {
  account: PublicKey;
  minPostAmount: bigint;
  flags: number;
}

export interface AssertPostState {
  globalFlags: number;
  minPostLamports: bigint;
  tokenChecks: TokenCheck[];
}

/** Kodon të dhënat e `AssertPostState` (11 + 10·N bajtë). */
export function encodeAssertPostState(a: AssertPostState): Uint8Array {
  if (a.tokenChecks.length > MAX_TOKEN_CHECKS) throw new Error(`max ${MAX_TOKEN_CHECKS} token checks`);
  const out = new Uint8Array(11 + 10 * a.tokenChecks.length);
  const dv = new DataView(out.buffer);
  out[0] = 0x01;
  out[1] = a.globalFlags;
  dv.setBigUint64(2, a.minPostLamports, true);
  out[10] = a.tokenChecks.length;
  a.tokenChecks.forEach((c, i) => {
    const o = 11 + 10 * i;
    out[o] = i; // llogaria i-të pas 6 llogarive fikse (user, sysvar, config, treasury, system, çmimi)
    dv.setBigUint64(o + 1, c.minPostAmount, true);
    out[o + 9] = c.flags;
  });
  return out;
}

/** `treasury` duhet të jetë ai i konfigurimit on-chain (shih `parseGuardConfig`), ndryshe roja dështon. */
export function createGuardInstruction(
  programId: PublicKey,
  user: PublicKey,
  treasury: PublicKey,
  a: AssertPostState,
): TransactionInstruction {
  return new TransactionInstruction({
    programId,
    keys: [
      // User është writable: roja i merr tarifën e mbrojtjes pasi kontrollet kalojnë.
      { pubkey: user, isSigner: true, isWritable: true },
      { pubkey: SYSVAR_INSTRUCTIONS_ID, isSigner: false, isWritable: false },
      { pubkey: guardConfigAddress(programId), isSigner: false, isWritable: false },
      { pubkey: treasury, isSigner: false, isWritable: true },
      { pubkey: SYSTEM_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: SOL_USD_PRICE_ACCOUNT, isSigner: false, isWritable: false },
      ...a.tokenChecks.map((c) => ({ pubkey: c.account, isSigner: false, isWritable: false })),
    ],
    data: Buffer.from(encodeAssertPostState(a)),
  });
}
