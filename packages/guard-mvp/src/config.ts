// Konfigurimi on-chain i rojes: kush e administron, ku shkon tarifa e mbrojtjes dhe sa është.
// Formati përputhet me `layout.rs` (CONFIG_LEN = 74 B) te programi blink-state-guard.
import { Buffer } from 'buffer';
import { PublicKey, SystemProgram, TransactionInstruction } from '@solana/web3.js';

export const CONFIG_SEED = 'config';
export const CONFIG_LEN = 74;
export const CONFIG_DISCRIMINATOR = 0xc0;
/** Kufiri i sipërm që zbaton programi (0.01 SOL). */
export const MAX_FEE_LAMPORTS = 10_000_000n;

const IX_INIT_CONFIG = 0x02;
const IX_UPDATE_CONFIG = 0x03;
const BPF_LOADER_UPGRADEABLE_ID = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');

export interface GuardConfig {
  admin: PublicKey;
  treasury: PublicKey;
  feeLamports: bigint;
}

export function guardConfigAddress(programId: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([Buffer.from(CONFIG_SEED)], programId)[0];
}

/** null nëse llogaria s'ekziston, s'është e programit ose ka format tjetër. */
export function parseGuardConfig(programId: PublicKey, account: { owner: PublicKey; data: Uint8Array } | null): GuardConfig | null {
  const d = account?.data;
  if (!account || !account.owner.equals(programId) || !d || d.length !== CONFIG_LEN || d[0] !== CONFIG_DISCRIMINATOR) return null;
  return {
    admin: new PublicKey(d.subarray(2, 34)),
    treasury: new PublicKey(d.subarray(34, 66)),
    feeLamports: new DataView(d.buffer, d.byteOffset, d.byteLength).getBigUint64(66, true),
  };
}

function feeData(discriminator: number, feeLamports: bigint): Buffer {
  if (feeLamports < 0n || feeLamports > MAX_FEE_LAMPORTS) throw new Error(`tarifa duhet të jetë 0..${MAX_FEE_LAMPORTS} lamports`);
  const b = Buffer.alloc(9);
  b[0] = discriminator;
  b.writeBigUInt64LE(feeLamports, 1);
  return b;
}

/** Një herë pas deploy-it; nënshkruhet nga upgrade authority e programit, që bëhet admin. */
export function createInitConfigInstruction(programId: PublicKey, authority: PublicKey, treasury: PublicKey, feeLamports: bigint): TransactionInstruction {
  const programData = PublicKey.findProgramAddressSync([programId.toBuffer()], BPF_LOADER_UPGRADEABLE_ID)[0];
  return new TransactionInstruction({
    programId,
    keys: [
      { pubkey: authority, isSigner: true, isWritable: true },
      { pubkey: guardConfigAddress(programId), isSigner: false, isWritable: true },
      { pubkey: treasury, isSigner: false, isWritable: false },
      { pubkey: programId, isSigner: false, isWritable: false },
      { pubkey: programData, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: feeData(IX_INIT_CONFIG, feeLamports),
  });
}

/** Ndryshon tarifën, treasury-n dhe/ose adminin. Admini i ri duhet të nënshkruajë (mund të jetë i njëjti). */
export function createUpdateConfigInstruction(
  programId: PublicKey,
  admin: PublicKey,
  treasury: PublicKey,
  feeLamports: bigint,
  newAdmin: PublicKey = admin,
): TransactionInstruction {
  return new TransactionInstruction({
    programId,
    keys: [
      { pubkey: admin, isSigner: true, isWritable: false },
      { pubkey: guardConfigAddress(programId), isSigner: false, isWritable: true },
      { pubkey: treasury, isSigner: false, isWritable: false },
      { pubkey: newAdmin, isSigner: true, isWritable: false },
    ],
    data: feeData(IX_UPDATE_CONFIG, feeLamports),
  });
}
