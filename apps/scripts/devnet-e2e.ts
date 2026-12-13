// Test on-chain i 3 provave të demos mbi një rrjet real (Devnet), me SDK-në e vërtetë dhe një keypair.
// Përdorimi: node dist/scripts/devnet-e2e.cjs <rpcUrl> <guardId> <demoId> <user-keypair.json>
import { Connection, Keypair, PublicKey, TransactionInstruction, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import { readFileSync } from 'node:fs';
import { guardTransaction } from '../../packages/guard-mvp/src/guard';
import { guardErrorName } from '../../packages/guard-mvp/src/constants';
import { guardConfigAddress, parseGuardConfig } from '../../packages/guard-mvp/src/config';
import { parseSolUsdPrice, protectionFeeLamports, SOL_USD_PRICE_ACCOUNT } from '../../packages/guard-mvp/src/price';
import { armSwitchIx, baitAndSwitchIx, createAtaIdempotentIx, demoAddresses, demoSwapIx, pda } from '../shared/demo-client';
import { SystemProgram } from '@solana/web3.js';

const SOL = 1_000_000_000n;

async function main() {
  const [rpcUrl, guardIdS, demoIdS, kpPath] = process.argv.slice(2);
  const kp = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(kpPath!, 'utf8'))));
  const user = kp.publicKey;
  const conn = new Connection(rpcUrl!, 'confirmed');
  const guardId = new PublicKey(guardIdS!);
  const demoId = new PublicKey(demoIdS!);
  const rows: string[] = [];
  let failed = 0;
  const row = (name: string, ok: boolean, detail: string) => {
    if (!ok) failed++;
    rows.push(`| ${ok ? '✅' : '❌'} | ${name} | ${detail} |`);
  };
  const build = async (ixs: TransactionInstruction[]) => {
    const { blockhash } = await conn.getLatestBlockhash('confirmed');
    return new VersionedTransaction(new TransactionMessage({ payerKey: user, recentBlockhash: blockhash, instructions: ixs }).compileToV0Message());
  };
  // Konfirmim me polling (pa websocket): RPC publik i Devnet shpesh refuzon websocket-et me 429.
  const send = async (tx: VersionedTransaction) => {
    tx.sign([kp]);
    const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: true });
    for (let i = 0; i < 60; i++) {
      const st = (await conn.getSignatureStatuses([sig])).value[0];
      if (st && (st.confirmationStatus === 'confirmed' || st.confirmationStatus === 'finalized')) return { sig, err: st.err };
      await new Promise((r) => setTimeout(r, 1_000));
    }
    throw new Error(`Transaksioni ${sig} nuk u konfirmua brenda 60 s`);
  };
  const link = (sig: string) => `[${sig.slice(0, 12)}…](https://explorer.solana.com/tx/${sig}?cluster=devnet)`;
  // Tarifa e mbrojtjes: e merr vetë roja on-chain te treasury-ja e konfigurimit.
  const cfgAcct = await conn.getAccountInfo(guardConfigAddress(guardId));
  const cfg = parseGuardConfig(guardId, cfgAcct ? { owner: cfgAcct.owner, data: cfgAcct.data } : null);
  if (!cfg) throw new Error('Konfigurimi i rojes mungon: ekzekuto guard-config më parë');
  // Çmimi SOL/USD i Pyth që lexon roja; nëse mungon ose është i vjetër, roja merr tarifën rezervë.
  const priceAcct = await conn.getAccountInfo(SOL_USD_PRICE_ACCOUNT);
  const price = parseSolUsdPrice(priceAcct ? { owner: priceAcct.owner, data: priceAcct.data } : null, BigInt(Math.floor(Date.now() / 1000)));
  const FEE = protectionFeeLamports(cfg, price);
  const priceNote = price
    ? `Pyth SOL/USD $${(Number(price.price) / 10 ** price.negExp).toFixed(2)} → ${Number(FEE) / 1e9} SOL`
    : `çmimi i Pyth ${priceAcct ? 'i vjetër/i pavlefshëm' : 'mungon në këtë rrjet'} → tarifa rezervë ${Number(FEE) / 1e9} SOL`;
  // Çmimi mund të përditësohet mes analizës dhe ekzekutimit: pranohet ±5% ose tarifa rezervë.
  const feeOk = (paid: bigint, expected?: bigint) =>
    expected !== undefined && (paid === cfg.fallbackFeeLamports || (paid > 0n && (paid > expected ? paid - expected : expected - paid) * 20n <= expected));
  const feeBal = () => conn.getBalance(cfg.treasury).then(BigInt);
  const guarded = async (ixs: TransactionInstruction[]) => {
    const r = await guardTransaction({ transaction: await build(ixs), userPubkey: user, connection: conn, guardProgramId: guardId, slippageBps: 50 });
    return r;
  };

  // Test 1: pagesë 0.05 SOL
  {
    const f0 = await feeBal();
    const r = await guarded([SystemProgram.transfer({ fromPubkey: user, toPubkey: demoAddresses(demoId).vault, lamports: SOL / 20n })]);
    const s = r.guardAttached ? await send(r.guardedTx as VersionedTransaction) : null;
    const fee = (await feeBal()) - f0;
    row('Test 1: pagesë 0.05 SOL', r.status === 'SAFE' && !!s && !s.err && feeOk(fee, r.protectionFee),
      s ? `${r.status}, tarifë ${Number(fee) / 1e9} SOL, ${link(s.sig)}` : r.status);
  }
  // Test 2: swap 0.1 SOL → 15 Test-USDC (ATA e re herën e parë)
  {
    const a = demoAddresses(demoId, user);
    const before = await conn.getTokenAccountBalance(a.userAta!).then((b) => BigInt(b.value.amount)).catch(() => 0n);
    const f0 = await feeBal();
    const r = await guarded([createAtaIdempotentIx(user, user, a.mint), demoSwapIx(demoId, user, SOL / 10n)]);
    const s = r.guardAttached ? await send(r.guardedTx as VersionedTransaction) : null;
    const after = await conn.getTokenAccountBalance(a.userAta!).then((b) => BigInt(b.value.amount)).catch(() => 0n);
    const fee = (await feeBal()) - f0;
    row('Test 2: swap 0.1 SOL → Test-USDC', r.status === 'SAFE' && !!s && !s.err && after - before === 15_000_000n && feeOk(fee, r.protectionFee),
      s ? `${r.status}, +${Number(after - before) / 1e6} Test-USDC, tarifë ${Number(fee) / 1e9} SOL, ${link(s.sig)}` : r.status);
  }
  // Test 3: drainer bait-and-switch → revert SolBalanceBelowFloor
  {
    const attacker = pda(demoId, new TextEncoder().encode('attacker'));
    const attBefore = await conn.getBalance(attacker);
    const r = await guarded([baitAndSwitchIx(demoId, user, attacker, SOL / 100n, SOL / 2n)]);
    await send(await build([armSwitchIx(demoId, user, 60)]));
    const f0 = await feeBal();
    const s = await send(r.guardedTx as VersionedTransaction);
    const attAfter = await conn.getBalance(attacker);
    const fee = (await feeBal()) - f0;
    const ie = (s.err as { InstructionError?: [number, { Custom?: number }] } | null)?.InstructionError;
    const name = ie && typeof ie[1] === 'object' && ie[1].Custom !== undefined ? guardErrorName(ie[1].Custom) : undefined;
    row('Test 3: drainer bait-and-switch', name === 'SolBalanceBelowFloor' && attAfter === attBefore && fee === 0n,
      `${name ?? JSON.stringify(s.err)}, sulmuesi +${(attAfter - attBefore) / 1e9} SOL, tarifë ${fee} lamports, ${link(s.sig)}`);
  }

  console.log(`## SOL-12 Devnet\n\nRoja: \`${guardId.toBase58()}\` · Demo: \`${demoId.toBase58()}\` · Tarifa: $${Number(cfg.feeUsdMicros) / 1e6} (${priceNote}) → \`${cfg.treasury.toBase58()}\`\n\n| | Prova | Rezultati |\n|---|---|---|\n${rows.join('\n')}\n`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
