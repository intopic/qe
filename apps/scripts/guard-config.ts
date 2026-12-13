// Administrimi i konfigurimit on-chain të rojes (tarifa e mbrojtjes dhe ku shkon).
// Tarifa: `feeUsdMicros` (10000 = 1 cent) konvertohet on-chain me çmimin SOL/USD të Pyth;
// `fallbackLamports` përdoret kur çmimi mungon ose është i vjetër.
// Herën e parë e krijon (InitConfig, nënshkruar nga upgrade authority e programit); më pas e përditëson.
// Nëse treasury s'ka rent-exempt minimum, admini e mbush në të njëjtin transaksion.
// Përdorimi: node dist/scripts/guard-config.cjs <rpcUrl> <guardProgramId> <admin-keypair.json> <treasury> <fallbackLamports> <feeUsdMicros>
import { Connection, Keypair, PublicKey, sendAndConfirmTransaction, SystemProgram, Transaction } from '@solana/web3.js';
import { readFileSync } from 'node:fs';
import {
  createInitConfigInstruction,
  createUpdateConfigInstruction,
  guardConfigAddress,
  parseGuardConfig,
} from '../../packages/guard-mvp/src/config';

async function main() {
  const [rpcUrl, guardIdS, adminPath, treasuryS, fallbackS, usdS] = process.argv.slice(2);
  if (!usdS) throw new Error('përdorimi: guard-config <rpcUrl> <guardProgramId> <admin.json> <treasury> <fallbackLamports> <feeUsdMicros>');
  const admin = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(adminPath!, 'utf8'))));
  const programId = new PublicKey(guardIdS!);
  const treasury = new PublicKey(treasuryS!);
  const fee = { fallbackFeeLamports: BigInt(fallbackS!), feeUsdMicros: BigInt(usdS) };
  const connection = new Connection(rpcUrl!, 'confirmed');

  const read = async () => {
    const a = await connection.getAccountInfo(guardConfigAddress(programId));
    return parseGuardConfig(programId, a ? { owner: a.owner, data: a.data } : null);
  };
  const current = await read();
  const tx = new Transaction();
  // Programi kërkon që treasury të jetë rent-exempt (ndryshe çdo tarifë e vogël do dështonte).
  const rent = await connection.getMinimumBalanceForRentExemption(0);
  const balance = await connection.getBalance(treasury);
  if (balance < rent) tx.add(SystemProgram.transfer({ fromPubkey: admin.publicKey, toPubkey: treasury, lamports: rent - balance }));
  const ix = current
    ? createUpdateConfigInstruction(programId, admin.publicKey, treasury, fee)
    : createInitConfigInstruction(programId, admin.publicKey, treasury, fee);
  const sig = await sendAndConfirmTransaction(connection, tx.add(ix), [admin]);
  const cfg = await read();
  console.log(`${current ? 'UpdateConfig' : 'InitConfig'}: ${sig}`);
  console.log(`Konfigurimi ${guardConfigAddress(programId).toBase58()}: admin ${cfg?.admin.toBase58()}, treasury ${cfg?.treasury.toBase58()}, tarifa $${Number(cfg?.feeUsdMicros) / 1e6} (rezervë ${cfg?.fallbackFeeLamports} lamports)`);
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
