// Pas deploy-it: krijon mint-in Test-USDC (idempotent) dhe shkruan dist/demo/config.json.
// Përdorimi: node dist/scripts/init-demo.cjs <rpcUrl> <cluster> <guardProgramId> <demoProgramId> <payer-keypair.json>
import { Connection, Keypair, PublicKey, sendAndConfirmTransaction, Transaction } from '@solana/web3.js';
import { readFileSync, writeFileSync } from 'node:fs';
import { initTestUsdcIx } from '../shared/demo-client';

async function main() {
const [rpcUrl, cluster, guardProgramId, demoProgramId, payerPath] = process.argv.slice(2);
if (!payerPath) throw new Error('përdorimi: init-demo <rpcUrl> <cluster> <guardProgramId> <demoProgramId> <payer.json>');
const payer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(payerPath, 'utf8'))));
const connection = new Connection(rpcUrl, 'confirmed');
const demo = new PublicKey(demoProgramId);
const sig = await sendAndConfirmTransaction(connection, new Transaction().add(initTestUsdcIx(demo, payer.publicKey)), [payer]);
console.log('InitTestUsdc:', sig);
writeFileSync('dist/demo/config.json', JSON.stringify({ cluster, rpcUrl, guardProgramId, demoProgramId }, null, 2));
console.log('U shkrua dist/demo/config.json');
}
main().catch((e) => { console.error(e); process.exit(1); });
