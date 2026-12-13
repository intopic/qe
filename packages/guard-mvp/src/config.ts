// Konfigurimi on-chain i rojes: kush e administron, ku shkon tarifa e mbrojtjes dhe sa është
// (në USD, e konvertuar me çmimin e Pyth, plus një tarifë rezervë në lamports).
// Formati përputhet me `layout.rs` (CONFIG_LEN = 74 B) te programi blink-state-guard.
import { Buffer } from 'buffer';
import { PublicKey, SystemProgram, TransactionInstruction } from '@solana/web3.js';

export const CONFIG_SEED = 'config';
export const CONFIG_LEN = 74;
export const CONFIG_DISCRIMINATOR = 0xc0;
/** Kufiri i sipërm që zbaton programi (0.01 SOL). */
export const MAX_FEE_LAMPORTS = 10_000_000n;
/** Kufiri i sipërm i tarifës në USD ($0.10). 10_000 = 1 cent. */
export const MAX_FEE_USD_MICROS = 100_000n;

const IX_INIT_CONFIG = 0x02;
const IX_UPDATE_CONFIG = 0x03;
const BPF_LOADER_UPGRADEABLE_ID = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');

export interface GuardConfig {
  admin: PublicKey;
  treasury: PublicKey;
  /** Tarifa kur çmimi i Pyth mungon, është i vjetër ose i pasigurt. */
  fallbackFeeLamports: bigint;
  /** Tarifa në mikro-USD; 0 = vetëm tarifa rezervë. */
  feeUsdMicros: bigint;
}

export interface FeeSettings {
  fallbackFeeLamports: bigint;
  feeUsdMicros: bigint;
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
    fallbackFeeLamports: BigInt(new DataView(d.buffer, d.byteOffset, d.byteLength).getUint32(66, true)),
    feeUsdMicros: BigInt(new DataView(d.buffer, d.byteOffset, d.byteLength).getUint32(70, true)),
  };
}

function feeData(discriminator: number, fee: FeeSettings): Buffer {
  const { fallbackFeeLamports: fallback, feeUsdMicros: usd } = fee;
  if (fallback < 0n || fallback > MAX_FEE_LAMPORTS) throw new Error(`tarifa rezervë duhet të jetë 0..${MAX_FEE_LAMPORTS} lamports`);
  if (usd < 0n || usd > MAX_FEE_USD_MICROS) throw new Error(`tarifa në USD duhet të jetë 0..${MAX_FEE_USD_MICROS} mikro-USD`);
  const b = Buffer.alloc(9);
  b[0] = discriminator;
  b.writeUInt32LE(Number(fallback), 1);
  b.writeUInt32LE(Number(usd), 5);
  return b;
}

/** Një herë pas deploy-it; nënshkruhet nga upgrade authority e programit, që bëhet admin. */
export function createInitConfigInstruction(programId: PublicKey, authority: PublicKey, treasury: PublicKey, fee: FeeSettings): TransactionInstruction {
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
    data: feeData(IX_INIT_CONFIG, fee),
  });
}

/** Ndryshon tarifën, treasury-n dhe/ose adminin. Admini i ri duhet të nënshkruajë (mund të jetë i njëjti). */
export function createUpdateConfigInstruction(
  programId: PublicKey,
  admin: PublicKey,
  treasury: PublicKey,
  fee: FeeSettings,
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
    data: feeData(IX_UPDATE_CONFIG, fee),
  });
}
