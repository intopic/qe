import {
  Connection,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionError,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js';
import { guardTransaction } from '../../packages/guard-mvp/src/guard';
import { guardErrorName } from '../../packages/guard-mvp/src/constants';
import { formatSol, showGuardCard, TokenInfo } from '../shared/card';
import { armSwitchIx, baitAndSwitchIx, createAtaIdempotentIx, demoAddresses, demoSwapIx, pda } from '../shared/demo-client';

type AnyTx = Transaction | VersionedTransaction;
interface Provider {
  publicKey: PublicKey | null;
  connect(): Promise<{ publicKey: PublicKey }>;
  signTransaction<T extends AnyTx>(tx: T): Promise<T>;
  signAllTransactions?<T extends AnyTx>(txs: T[]): Promise<T[]>;
}
interface Config { cluster: string; rpcUrl: string; guardProgramId: string; demoProgramId: string }

const $ = <T extends HTMLElement>(sel: string) => document.querySelector(sel) as T;
const SOL = 1_000_000_000n;
let cfg: Config;
let connection: Connection;
let provider: Provider | null = null;
let user: PublicKey | null = null;
let guardId: PublicKey;
let demoId: PublicKey;

/** Një rresht në log: tekst i thjeshtë, lidhje ose kod. Asgjë nuk kalon përmes innerHTML. */
type Part = string | { link: string; text: string } | { code: string } | { strong: string };
type Line = Part | Part[];

function render(p: Part): Node {
  if (typeof p === 'string') return document.createTextNode(p);
  if ('link' in p) {
    const a = document.createElement('a');
    a.href = p.link;
    a.target = '_blank';
    a.rel = 'noopener';
    a.textContent = p.text;
    return a;
  }
  const e = document.createElement('code' in p ? 'code' : 'strong');
  e.textContent = 'code' in p ? p.code : p.strong;
  return e;
}

function log(kind: 'ok' | 'warn' | 'bad' | 'info', title: string, ...lines: Line[]) {
  const el = document.createElement('div');
  el.className = `entry ${kind === 'info' ? '' : kind}`;
  const b = document.createElement('b');
  b.textContent = title;
  el.append(b);
  for (const line of lines) {
    const div = document.createElement('div');
    (Array.isArray(line) ? line : [line]).forEach((p) => div.append(render(p)));
    el.append(div);
  }
  $('#log').prepend(el);
}

const explorer = (sig: string): Part => {
  const c = cfg.cluster === 'mainnet-beta' ? '' : cfg.cluster === 'localnet'
    ? `?cluster=custom&customUrl=${encodeURIComponent(cfg.rpcUrl)}` : `?cluster=${encodeURIComponent(cfg.cluster)}`;
  return { link: `https://explorer.solana.com/tx/${encodeURIComponent(sig)}${c}`, text: `${sig.slice(0, 20)}…` };
};

function findProvider(): Provider | null {
  const w = window as unknown as Record<string, any>;
  return w.phantom?.solana ?? w.backpack ?? w.solflare ?? w.solana ?? null;
}
const extensionActive = () => !!(window as unknown as Record<string, unknown>).__SOL12_GUARD_EXTENSION__;

async function refreshBalance() {
  if (!user) return;
  const b = BigInt(await connection.getBalance(user, 'confirmed'));
  $('#balance').textContent = `${formatSol(b)} SOL`;
  return b;
}

const tokenInfo: TokenInfo = (mint) => (demoId && mint === demoAddresses(demoId).mint.toBase58() ? { symbol: 'Test-USDC', decimals: 6 } : undefined);

async function buildTx(ixs: TransactionInstruction[]) {
  const { blockhash } = await connection.getLatestBlockhash('confirmed');
  return new VersionedTransaction(new TransactionMessage({ payerKey: user!, recentBlockhash: blockhash, instructions: ixs }).compileToV0Message());
}

/** Kur mbrojtja është ON dhe s'ka extension, faqja vetë përdor SDK-në. */
async function protect(tx: VersionedTransaction, slippageBps = 50): Promise<VersionedTransaction | null> {
  if (!$<HTMLInputElement>('#protect').checked || extensionActive()) return tx;
  const r = await guardTransaction({ transaction: tx, userPubkey: user!, connection, guardProgramId: guardId, slippageBps });
  const go = await showGuardCard(r as never, tokenInfo);
  if (!go || !r.guardedTx) {
    log(r.status === 'BLOCKED' ? 'bad' : 'warn', r.status === 'BLOCKED' ? '🔴 U bllokua para nënshkrimit' : 'Anuluar nga ju',
      ...r.painsFindings.map((f) => f.message));
    return null;
  }
  return r.guardedTx;
}

function describeErr(err: TransactionError | null | unknown): string {
  const ie = (err as { InstructionError?: [number, { Custom?: number } | string] })?.InstructionError;
  const code = ie && typeof ie[1] === 'object' ? ie[1].Custom : undefined;
  const name = code !== undefined ? guardErrorName(code) : undefined;
  return name ? `${name} (0x${code!.toString(16)}) në instruksionin #${ie![0]}` : JSON.stringify(err);
}

async function sendAndReport(tx: AnyTx, label: string, before: bigint) {
  const raw = tx.serialize();
  const sig = await connection.sendRawTransaction(raw, { skipPreflight: true });
  const conf = await connection.confirmTransaction(sig, 'confirmed');
  const after = (await refreshBalance())!;
  const delta: Line = ['Ndryshimi i bilancit: ', { strong: `${formatSol(after - before)} SOL` }];
  if (conf.value.err) {
    log('ok', `🛡️ ${label}: Solana e anuloi transaksionin atomikisht`, ['Gabimi on-chain: ', { code: describeErr(conf.value.err) }], delta, explorer(sig));
  } else {
    log('ok', `🟢 ${label}: u konfirmua`, delta, explorer(sig));
  }
  return conf.value.err;
}

async function test1() {
  const before = (await refreshBalance())!;
  const tx = await buildTx([SystemProgram.transfer({ fromPubkey: user!, toPubkey: demoAddresses(demoId).vault, lamports: SOL / 20n })]);
  const guarded = await protect(tx);
  if (!guarded) return;
  await sendAndReport(await provider!.signTransaction(guarded), 'Pagesa 0.05 SOL', before);
}

async function test2() {
  const before = (await refreshBalance())!;
  const a = demoAddresses(demoId, user!);
  const tx = await buildTx([createAtaIdempotentIx(user!, user!, a.mint), demoSwapIx(demoId, user!, SOL / 10n)]);
  const guarded = await protect(tx, 50);
  if (!guarded) return;
  await sendAndReport(await provider!.signTransaction(guarded), 'Swap 0.1 SOL → 15 Test-USDC', before);
}

async function test3() {
  const before = (await refreshBalance())!;
  if (before < SOL / 2n + SOL / 100n) {
    log('warn', 'Ju duhen të paktën 0.52 SOL në Devnet për këtë provë', ['Merrni SOL falas te ', { link: 'https://faucet.solana.com', text: 'faucet.solana.com' }, '.']);
    return;
  }
  const attacker = pda(demoId, new TextEncoder().encode('attacker'));
  // 1) Transaksioni që sheh përdoruesi: simulimi tregon -0.01 SOL.
  const bait = await buildTx([baitAndSwitchIx(demoId, user!, attacker, SOL / 100n, SOL / 2n)]);
  const guarded = await protect(bait);
  if (!guarded) return;
  // 2) "Sulmuesi" armon kontratën pas simulimit (këtu e nënshkruani ju për thjeshtësi të demos).
  const arm = await buildTx([armSwitchIx(demoId, user!, 45)]);
  const [signedArm, signedBait] = provider!.signAllTransactions
    ? await provider!.signAllTransactions([arm, guarded])
    : [await provider!.signTransaction(arm), await provider!.signTransaction(guarded)];
  const armSig = await connection.sendRawTransaction(signedArm!.serialize());
  await connection.confirmTransaction(armSig, 'confirmed');
  log('info', '⚠️ Sulmuesi e armoi kontratën pas simulimit', explorer(armSig));
  const err = await sendAndReport(signedBait!, 'Drainer bait-and-switch', before);
  if (!err) log('bad', '💸 Pa mbrojtje: kontrata mori 0.5 SOL', 'Kjo është ajo që ndodh sot me simulimin off-chain.');
}

async function main() {
  cfg = await (await fetch('config.json')).json();
  $('#cluster').textContent = cfg.cluster;
  connection = new Connection(cfg.rpcUrl, 'confirmed');
  if (!cfg.guardProgramId || !cfg.demoProgramId) {
    log('warn', 'Konfigurimi mungon', ['Vendosni ', { code: 'guardProgramId' }, ' dhe ', { code: 'demoProgramId' }, ' te ', { code: 'config.json' }, ' pas deploy-it.']);
    return;
  }
  guardId = new PublicKey(cfg.guardProgramId);
  demoId = new PublicKey(cfg.demoProgramId);
  const ext = () => ($('#ext').hidden = !extensionActive());
  ext();
  setTimeout(ext, 1000);

  $('#connect').addEventListener('click', async () => {
    provider = findProvider();
    if (!provider) return log('warn', 'Nuk u gjet portofol', 'Instaloni Phantom, Backpack ose Solflare dhe kaloni në Devnet.');
    // Portofoli e kthen PublicKey nga kopja e vet e web3.js: e kthejmë në klasën tonë.
    user = new PublicKey((await provider.connect()).publicKey.toBase58());
    $('#wallet').textContent = user.toBase58();
    document.querySelectorAll<HTMLButtonElement>('button[data-test]').forEach((b) => (b.disabled = false));
    await refreshBalance();
  });
  const tests: Record<string, () => Promise<void>> = { '1': test1, '2': test2, '3': test3 };
  document.querySelectorAll<HTMLButtonElement>('button[data-test]').forEach((b) =>
    b.addEventListener('click', async () => {
      b.disabled = true;
      try {
        await tests[b.dataset.test!]!();
      } catch (e) {
        log('warn', 'Gabim', (e as Error).message);
      } finally {
        b.disabled = false;
      }
    }),
  );
}
main();
