// Ndërtuesit e instruksioneve të programit demo `sol12-demo` (shih programs/sol12-demo/src/lib.rs).
import { PublicKey, SystemProgram, TransactionInstruction } from '@solana/web3.js';
import { Buffer } from 'buffer';
import { ASSOCIATED_TOKEN_PROGRAM_ID, SPL_TOKEN_PROGRAM_ID } from '../../packages/guard-mvp/src/constants';

const enc = new TextEncoder();
export const pda = (programId: PublicKey, ...seeds: Uint8Array[]) => PublicKey.findProgramAddressSync(seeds, programId)[0];

export function demoAddresses(programId: PublicKey, user?: PublicKey) {
  const mint = pda(programId, enc.encode('test-usdc'));
  return {
    mint,
    mintAuth: pda(programId, enc.encode('mint-auth')),
    vault: pda(programId, enc.encode('vault')),
    switchPda: user ? pda(programId, enc.encode('switch'), user.toBytes()) : undefined,
    userAta: user ? ata(user, mint) : undefined,
  };
}

export function ata(owner: PublicKey, mint: PublicKey) {
  return pda(ASSOCIATED_TOKEN_PROGRAM_ID, owner.toBytes(), SPL_TOKEN_PROGRAM_ID.toBytes(), mint.toBytes());
}

const u64 = (v: bigint) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(v);
  return b;
};

export function createAtaIdempotentIx(payer: PublicKey, owner: PublicKey, mint: PublicKey) {
  return new TransactionInstruction({
    programId: ASSOCIATED_TOKEN_PROGRAM_ID,
    keys: [
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: ata(owner, mint), isSigner: false, isWritable: true },
      { pubkey: owner, isSigner: false, isWritable: false },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: SPL_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: Buffer.from([1]),
  });
}

export function initTestUsdcIx(programId: PublicKey, payer: PublicKey) {
  const a = demoAddresses(programId);
  return new TransactionInstruction({
    programId,
    keys: [
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: a.mint, isSigner: false, isWritable: true },
      { pubkey: a.mintAuth, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: SPL_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: Buffer.from([4]),
  });
}

/** Swap i ndershëm: `lamports` SOL → Test-USDC (1 SOL = 150 USDC). */
export function demoSwapIx(programId: PublicKey, user: PublicKey, lamports: bigint) {
  const a = demoAddresses(programId, user);
  return new TransactionInstruction({
    programId,
    keys: [
      { pubkey: user, isSigner: true, isWritable: true },
      { pubkey: a.vault, isSigner: false, isWritable: true },
      { pubkey: a.mint, isSigner: false, isWritable: true },
      { pubkey: a.userAta!, isSigner: false, isWritable: true },
      { pubkey: a.mintAuth, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: SPL_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: Buffer.concat([Buffer.from([5]), u64(lamports)]),
  });
}

/** Sulmuesi "armon" kontratën për `seconds` sekonda. */
export function armSwitchIx(programId: PublicKey, user: PublicKey, seconds: number) {
  const a = demoAddresses(programId, user);
  const d = Buffer.alloc(5);
  d[0] = 3;
  d.writeUInt32LE(seconds, 1);
  return new TransactionInstruction({
    programId,
    keys: [
      { pubkey: user, isSigner: true, isWritable: true },
      { pubkey: a.switchPda!, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: d,
  });
}

/** Kontrata drainer: merr `small` kur s'është e armuar (simulimi), `big` kur është. */
export function baitAndSwitchIx(programId: PublicKey, user: PublicKey, attacker: PublicKey, small: bigint, big: bigint) {
  const a = demoAddresses(programId, user);
  return new TransactionInstruction({
    programId,
    keys: [
      { pubkey: user, isSigner: true, isWritable: true },
      { pubkey: attacker, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: a.switchPda!, isSigner: false, isWritable: false },
    ],
    data: Buffer.concat([Buffer.from([1]), u64(small), u64(big)]),
  });
}
