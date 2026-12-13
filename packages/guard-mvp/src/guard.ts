import { jupiterSlippage } from './jupiter';
import { Buffer } from 'buffer';
import {
  AddressLookupTableAccount,
  Connection,
  MessageV0,
  PublicKey,
  Transaction,
  TransactionInstruction,
  TransactionMessage,
  VersionedMessage,
  VersionedTransaction,
  SystemProgram,
} from '@solana/web3.js';
import {
  COMPUTE_BUDGET_PROGRAM_ID,
  DEFAULT_CU_PER_IX,
  DEFAULT_FEE_SAFETY_BUFFER,
  DEFAULT_GUARD_PROGRAM_ID,
  DEFAULT_SLIPPAGE_BPS,
  GUARD_CU_BUMP,
  MAX_CU_LIMIT,
  PACKET_DATA_SIZE,
  SYSTEM_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
} from './constants.js';
import { AccountState, fromBase64Account, mintPermanentDelegate, parseTokenAccount, TokenAccountState } from './accounts.js';
import { decodeInner, decodeRaw, LocatedEvent, RawIx } from './instructions.js';
import { PainsFinding, runPains } from './pains.js';
import { computeBounds, TokenDiff } from './bounds.js';
import { AssertPostState, createGuardInstruction, encodeAssertPostState } from './encode.js';

/** Vetëm metodat RPC që përdor SDK-ja (lehtëson mock-et dhe përshtatjen me portofola). */
export type GuardConnection = Pick<Connection, 'getMultipleAccountsInfo' | 'getAddressLookupTable' | 'simulateTransaction'>;

export interface GuardOptions<T extends Transaction | VersionedTransaction> {
  transaction: T;
  userPubkey: PublicKey;
  connection: GuardConnection;
  /** Default 50 bps (0.5%). */
  slippageBps?: number;
  /** ID-ja e programit blink-state-guard në rrjetin aktual. */
  guardProgramId?: PublicKey;
  /** Default 50_000 lamports. */
  feeSafetyBuffer?: bigint;
  /**
   * Tarifa fikse e shërbimit për çdo transaksion të mbrojtur (kur ngjitet roja).
   * Shtohet si transferim SOL para rojes dhe shfaqet te karta. `onlySwaps` e kufizon te swap-et.
   */
  serviceFee?: { recipient: PublicKey; lamports: bigint; onlySwaps?: boolean };
}

export type GuardStatus = 'SAFE' | 'WARN' | 'BLOCKED';

export interface GuardResult<T extends Transaction | VersionedTransaction> {
  status: GuardStatus;
  /** Transaksioni për t'u nënshkruar (me rojën nëse `guardAttached`), ose null kur është BLOCKED. */
  guardedTx: T | null;
  painsFindings: PainsFinding[];
  balanceDiff: { sol: { pre: bigint; post: bigint; delta: bigint }; tokens: TokenDiff[] };
  guardAttached: boolean;
  /** Kufijtë që garanton roja on-chain (kur është ngjitur). */
  guarantees?: { assert: AssertPostState; maxSolOut: bigint; payloadBytes: number; addedBytes: number };
  /** Tarifa e shërbimit që u shtua (kur u ngjit roja). */
  serviceFee?: { recipient: PublicKey; lamports: bigint };
  /** Rritja e CU-së e aplikuar (nëse kishte SetComputeUnitLimit). */
  computeUnitLimit?: { before: number; after: number };
  txSize: { before: number; after: number };
  /** Koha e analizës lokale, pa latencën RPC. */
  analysisMs: number;
}

const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

function shortvecLen(n: number) {
  return n < 0x80 ? 1 : n < 0x4000 ? 2 : 3;
}
export function serializedSize(msg: VersionedMessage): number {
  const n = msg.header.numRequiredSignatures;
  try {
    return shortvecLen(n) + 64 * n + msg.serialize().length;
  } catch {
    // web3.js serializon në një buffer fiks 1232 B: mesazhi nuk futet fare.
    return Number.MAX_SAFE_INTEGER;
  }
}

async function getAccounts(c: GuardConnection, keys: PublicKey[]): Promise<(AccountState | null)[]> {
  const out: (AccountState | null)[] = [];
  for (let i = 0; i < keys.length; i += 100) {
    const infos = await c.getMultipleAccountsInfo(keys.slice(i, i + 100));
    for (const a of infos) {
      out.push(a ? { lamports: BigInt(a.lamports), owner: a.owner, data: Uint8Array.from(a.data) } : null);
    }
  }
  return out;
}

/**
 * Legacy apo v0? Kontroll "duck-typed": dApp-et dhe portofolat shpesh kanë kopjen e tyre të
 * @solana/web3.js, kështu që `instanceof Transaction` nuk mjafton.
 */
export function isLegacyTransaction(tx: Transaction | VersionedTransaction): tx is Transaction {
  return tx instanceof Transaction || !('version' in tx && 'message' in tx);
}

function hasForeignSignature(tx: Transaction | VersionedTransaction, msg: VersionedMessage, user: PublicKey): boolean {
  const nonZero = (s: Uint8Array | null | undefined) => !!s && s.some((b) => b !== 0);
  if (isLegacyTransaction(tx)) return tx.signatures.some((s) => !s.publicKey.equals(user) && nonZero(s.signature));
  const signers = msg.staticAccountKeys.slice(0, msg.header.numRequiredSignatures);
  return signers.some((k, i) => !k.equals(user) && nonZero(tx.signatures[i]));
}

function readComputeBudget(ixs: RawIx[]) {
  let limitIdx = -1;
  let limit = 0;
  let microLamports = 0n;
  ixs.forEach((ix, i) => {
    if (!ix.programId.equals(COMPUTE_BUDGET_PROGRAM_ID)) return;
    const d = ix.data;
    const dv = new DataView(d.buffer, d.byteOffset, d.byteLength);
    if (d[0] === 2 && d.length >= 5) {
      limitIdx = i;
      limit = dv.getUint32(1, true);
    } else if (d[0] === 3 && d.length >= 9) {
      microLamports = dv.getBigUint64(1, true);
    }
  });
  return { limitIdx, limit, microLamports };
}

/** Maksimumi i llogarive që i kërkohen simulimit (`accounts.addresses`). */
export const MAX_WATCHED_ACCOUNTS = 64;

export async function guardTransaction<T extends Transaction | VersionedTransaction>(
  opts: GuardOptions<T>,
): Promise<GuardResult<T>> {
  let t0 = now();
  let analysisMs = 0;
  const pause = () => (analysisMs += now() - t0);
  const resume = () => (t0 = now());

  const { transaction: tx, userPubkey: user, connection } = opts;
  const slippageBps = opts.slippageBps ?? DEFAULT_SLIPPAGE_BPS;
  const guardProgramId = opts.guardProgramId ?? DEFAULT_GUARD_PROGRAM_ID;
  const isLegacy = isLegacyTransaction(tx);
  const message: VersionedMessage = isLegacy ? (tx as Transaction).compileMessage() : (tx as VersionedTransaction).message;

  // ── A. Zbërthimi: ALT + lista e plotë e adresave ──────────────────────────
  pause();
  const alts: AddressLookupTableAccount[] = [];
  for (const l of message.addressTableLookups) {
    const r = await connection.getAddressLookupTable(l.accountKey);
    if (!r.value) throw new Error(`Address Lookup Table ${l.accountKey.toBase58()} nuk u gjet`);
    alts.push(r.value);
  }
  resume();
  const keys = message.getAccountKeys({ addressLookupTableAccounts: alts }).keySegments().flat();
  const topLevel: RawIx[] = message.compiledInstructions.map((ci, i) => ({
    programId: keys[ci.programIdIndex]!,
    accounts: ci.accountKeyIndexes.map((k) => keys[k]!),
    data: ci.data,
    topLevelIndex: i,
    inner: false,
  }));
  // Kufiri i swap-it ndjek slippage-in e Jupiter-it kur ai është më i gjerë se cilësimi ynë.
  const jup = jupiterSlippage(topLevel);
  const swapSlippageBps = Math.max(slippageBps, jup?.slippageBps ?? 0);
  const isGuardIx = (ix: { programId: PublicKey }) => !!guardProgramId && ix.programId.equals(guardProgramId);
  const existingGuards = topLevel.filter(isGuardIx).length;
  const sizeBefore = serializedSize(message);
  const partiallySigned = hasForeignSignature(tx, message, user);

  const events: LocatedEvent[] = [];
  for (const ix of topLevel) {
    for (const event of decodeRaw(ix)) events.push({ event, programId: ix.programId, topLevelIndex: ix.topLevelIndex, inner: false });
  }

  // ── Compute budget dhe marzhi i tarifave (s'varen nga simulimi) ───────────
  const cb = readComputeBudget(topLevel);
  const nonCbIxs = topLevel.filter((ix) => !ix.programId.equals(COMPUTE_BUDGET_PROGRAM_ID) && !isGuardIx(ix)).length;
  const implicitLimit = (n: number) => Math.min(MAX_CU_LIMIT, DEFAULT_CU_PER_IX * n);
  const limitBefore = cb.limitIdx >= 0 ? cb.limit : implicitLimit(nonCbIxs + existingGuards);
  const limitAfter = cb.limitIdx >= 0 ? Math.min(MAX_CU_LIMIT, cb.limit + GUARD_CU_BUMP) : implicitLimit(nonCbIxs + 1);
  const priorityFee = (lim: number) => (cb.microLamports * BigInt(lim) + 999_999n) / 1_000_000n;
  const extraPriorityFee = limitAfter > limitBefore ? priorityFee(limitAfter) - priorityFee(limitBefore) : 0n;
  const feeBuffer = (opts.feeSafetyBuffer ?? DEFAULT_FEE_SAFETY_BUFFER) + extraPriorityFee;
  const expectedFee = 5_000n * BigInt(message.header.numRequiredSignatures) + priorityFee(limitBefore);

  // ── Gjendja para ekzekutimit ──────────────────────────────────────────────
  pause();
  const preList = await getAccounts(connection, keys);
  resume();
  const pre = new Map<string, AccountState | null>();
  keys.forEach((k, i) => pre.set(k.toBase58(), preList[i] ?? null));
  const userKey = user.toBase58();
  const preUserTokenAccounts = new Set(
    keys.filter((k) => parseTokenAccount(pre.get(k.toBase58()))?.owner.equals(user)).map((k) => k.toBase58()),
  );

  // Shikojmë vetëm llogari writable (vetëm ato mund të ndryshojnë): user, llogaritë token të tij,
  // pastaj adresat që s'ekzistojnë ende (ATA të reja). Maksimumi 64.
  const seen = new Set<string>([userKey]);
  const ownTokens: PublicKey[] = [];
  const fresh: PublicKey[] = [];
  keys.forEach((k, i) => {
    const s = k.toBase58();
    if (seen.has(s) || !message.isAccountWritable(i)) return;
    seen.add(s);
    if (preUserTokenAccounts.has(s)) ownTokens.push(k);
    else if (pre.get(s) === null) fresh.push(k);
  });
  const candidates = [user, ...ownTokens, ...fresh];
  const uniqueWatched = candidates.slice(0, MAX_WATCHED_ACCOUNTS);
  const watchOverflow = candidates.length - uniqueWatched.length;

  // ── Simulimi ──────────────────────────────────────────────────────────────
  const vtx = isLegacy ? new VersionedTransaction(message) : (tx as VersionedTransaction);
  pause();
  const sim = await connection.simulateTransaction(vtx, {
    sigVerify: false,
    replaceRecentBlockhash: true,
    innerInstructions: true,
    accounts: { encoding: 'base64', addresses: uniqueWatched.map((k) => k.toBase58()) },
  });
  resume();

  const preUser = pre.get(userKey) ?? null;
  const preLamports = preUser?.lamports ?? 0n;

  if (sim.value.err) {
    // Edhe pa simulim, instruksionet top-level kontrollohen: një Assign / SetAuthority / durable-nonce
    // drainer s'duhet të kalojë si 🟡 thjesht sepse simulimi u bë të dështonte.
    const findings = runPains(events, {
      user,
      userTokenAccounts: preUserTokenAccounts,
      simulatedOutflow: new Map(),
      decreasedTokenAccounts: [],
      realLoss: false,
      permanentDelegateMints: [],
    });
    findings.push({
      rule: 'PAINS-4', severity: 'WARN', code: 'SIMULATION_FAILED',
      message: `Simulimi dështoi (${JSON.stringify(sim.value.err)}). Transaksioni ka shumë gjasa të dështojë; roja on-chain nuk u ngjit.`,
    });
    const blocked = findings.some((f) => f.severity === 'BLOCK');
    pause();
    return {
      status: blocked ? 'BLOCKED' : 'WARN',
      guardedTx: blocked ? null : tx,
      painsFindings: findings,
      balanceDiff: { sol: { pre: preLamports, post: preLamports, delta: 0n }, tokens: [] },
      guardAttached: false,
      txSize: { before: sizeBefore, after: sizeBefore },
      analysisMs,
    };
  }

  const post = new Map<string, AccountState | null>();
  uniqueWatched.forEach((k, i) => post.set(k.toBase58(), fromBase64Account((sim.value.accounts?.[i] as never) ?? null)));
  const postUser = post.get(userKey) ?? null;
  const postLamports = postUser?.lamports ?? 0n;

  // Llogaritë token të përdoruesit (para ose pas).
  const tokens: { account: PublicKey; pre: TokenAccountState | null; post: TokenAccountState | null }[] = [];
  for (const k of uniqueWatched.slice(1)) {
    const s = k.toBase58();
    const tp = parseTokenAccount(pre.get(s));
    const tq = parseTokenAccount(post.get(s));
    const mine = (t: TokenAccountState | null) => !!t && t.owner.equals(user);
    if (mine(tp) || mine(tq)) tokens.push({ account: k, pre: mine(tp) ? tp : null, post: tq });
  }
  // Kujdes: nëse post.owner != user, `post` mbetet (owner i ndryshuar) që roja ta kapë TokenOwnerChanged;
  // rregulli PAINS-1 e bllokon gjithsesi më herët.

  // ── B. Ngjarjet e CPI-ve ──────────────────────────────────────────────────
  for (const group of (sim.value.innerInstructions ?? []) as { index: number; instructions: unknown[] }[]) {
    for (const raw of group.instructions) {
      const d = decodeInner(raw as never, keys);
      for (const event of d.events) events.push({ event, programId: d.programId, topLevelIndex: group.index, inner: true });
    }
  }

  const userTokenAccounts = new Set([...preUserTokenAccounts, ...tokens.map((t) => t.account.toBase58())]);
  const simulatedOutflow = new Map<string, bigint>();
  const decreased: { account: string; mint: string }[] = [];
  for (const t of tokens) {
    const a = t.pre?.amount ?? 0n;
    const b = t.post?.amount ?? 0n;
    if (b < a) {
      simulatedOutflow.set(t.account.toBase58(), a - b);
      decreased.push({ account: t.account.toBase58(), mint: (t.pre ?? t.post)!.mint.toBase58() });
    }
  }
  const solLoss = preLamports > postLamports ? preLamports - postLamports : 0n;
  const realLoss = solLoss > expectedFee + (opts.feeSafetyBuffer ?? DEFAULT_FEE_SAFETY_BUFFER) || decreased.length > 0;

  // Token-2022 PermanentDelegate te tokenat që po merr përdoruesi.
  const incomingT22 = tokens.filter(
    (t) => t.post && t.post.programId.equals(TOKEN_2022_PROGRAM_ID) && t.post.amount > (t.pre?.amount ?? 0n),
  );
  const permanentDelegateMints: { mint: string; delegate: string }[] = [];
  if (incomingT22.length) {
    const mints = [...new Map(incomingT22.map((t) => [t.post!.mint.toBase58(), t.post!.mint])).values()];
    pause();
    const infos = await getAccounts(connection, mints);
    resume();
    mints.forEach((m, i) => {
      const d = mintPermanentDelegate(infos[i]);
      if (d && !d.equals(user)) permanentDelegateMints.push({ mint: m.toBase58(), delegate: d.toBase58() });
    });
  }

  const findings = runPains(events, {
    user,
    userTokenAccounts,
    simulatedOutflow,
    decreasedTokenAccounts: decreased,
    realLoss,
    permanentDelegateMints,
  });

  // ── C. Kufijtë ────────────────────────────────────────────────────────────
  const bounds = computeBounds({
    user,
    preLamports,
    postLamports,
    userOwnedBySystem: (postUser?.owner ?? SYSTEM_PROGRAM_ID).equals(SYSTEM_PROGRAM_ID),
    tokens,
    slippageBps: swapSlippageBps,
    exactOut: jup?.exactOut ?? false,
    feeBuffer,
  });
  const balanceDiff = { sol: { pre: preLamports, post: postLamports, delta: postLamports - preLamports }, tokens: bounds.diffs };

  const blocked = findings.some((f) => f.severity === 'BLOCK');
  const base = { painsFindings: findings, balanceDiff, txSize: { before: sizeBefore, after: sizeBefore } };
  if (blocked) {
    pause();
    return { ...base, status: 'BLOCKED', guardedTx: null, guardAttached: false, analysisMs };
  }

  const warn = (code: string, message: string) => findings.push({ rule: 'PAINS-4', severity: 'WARN', code, message });
  const finish = (guardedTx: T, attached: boolean, extra: Partial<GuardResult<T>> = {}): GuardResult<T> => {
    pause();
    const status: GuardStatus = findings.some((f) => f.severity === 'WARN') || !attached ? 'WARN' : 'SAFE';
    return { ...base, ...extra, status, guardedTx, guardAttached: attached, analysisMs };
  };

  if (watchOverflow > 0) {
    warn('WATCH_LIMIT', `Transaksioni prek më shumë se ${MAX_WATCHED_ACCOUNTS} llogari writable; ${watchOverflow} prej tyre nuk u simuluan dhe nuk mbrohen nga roja.`);
  }
  if (!guardProgramId) {
    warn('GUARD_PROGRAM_NOT_CONFIGURED', 'ID-ja e programit blink-state-guard nuk është konfiguruar për këtë rrjet; u verifikua vetëm me PAINS + simulim.');
    return finish(tx, false);
  }
  if (partiallySigned) {
    warn('PARTIALLY_SIGNED', 'Transaksion i para-nënshkruar nga dApp (roja on-chain nuk mund të shtohet pas nënshkrimit). U verifikua me PAINS + simulim.');
    return finish(tx, false);
  }
  if (bounds.skipped.length) {
    warn('TOO_MANY_TOKEN_ACCOUNTS', `Roja mbron 16 llogari token; ${bounds.skipped.length} të tjera u verifikuan vetëm me simulim.`);
  }

  // ── D. Ngjitja e rojes ────────────────────────────────────────────────────
  const decompiled = TransactionMessage.decompile(message, { addressLookupTableAccounts: alts });
  const instructions: TransactionInstruction[] = [...decompiled.instructions];
  let cuInfo: GuardResult<T>['computeUnitLimit'];
  if (cb.limitIdx >= 0) {
    const data = Buffer.alloc(5);
    data[0] = 2;
    data.writeUInt32LE(limitAfter, 1);
    const old = instructions[cb.limitIdx]!;
    instructions[cb.limitIdx] = new TransactionInstruction({ programId: old.programId, keys: old.keys, data });
    cuInfo = { before: cb.limit, after: limitAfter };
  }
  // Asnjëherë dy roje: një roje ekzistuese (p.sh. nga dApp-i, me kufij që s'i kemi llogaritur ne)
  // zëvendësohet me rojën me kufijtë e simulimit tonë.
  const withoutGuards = instructions.filter((ix) => !isGuardIx(ix));
  const legacyMessage = isLegacy || (tx as VersionedTransaction).version === 'legacy';
  const fee =
    opts.serviceFee && opts.serviceFee.lamports > 0n && !opts.serviceFee.recipient.equals(user) &&
    (!opts.serviceFee.onlySwaps || isSwap(bounds.diffs, preLamports, postLamports))
      ? { recipient: opts.serviceFee.recipient, lamports: opts.serviceFee.lamports }
      : undefined;
  const build = (withFee: boolean) => {
    const assert = withFee && fee
      ? { ...bounds.assert, minPostLamports: bounds.assert.minPostLamports > fee.lamports ? bounds.assert.minPostLamports - fee.lamports : 0n }
      : bounds.assert;
    const ixs = [...withoutGuards];
    if (withFee && fee) ixs.push(SystemProgram.transfer({ fromPubkey: user, toPubkey: fee.recipient, lamports: fee.lamports }));
    ixs.push(createGuardInstruction(guardProgramId, user, assert));
    const m = new TransactionMessage({ payerKey: decompiled.payerKey, recentBlockhash: decompiled.recentBlockhash, instructions: ixs });
    // Një VersionedTransaction me mesazh legacy (p.sh. nga Wallet Standard) mbetet legacy.
    const msg = legacyMessage ? m.compileToLegacyMessage() : m.compileToV0Message(alts);
    return { msg, assert, size: serializedSize(msg) };
  };

  let built: ReturnType<typeof build>;
  try {
    built = build(!!fee);
    // Mbrojtja ka përparësi: nëse tarifa s'futet në 1232 B, roja ngjitet pa tarifë.
    if (fee && built.size > PACKET_DATA_SIZE) built = build(false);
  } catch (e) {
    warn('GUARD_COMPILE_FAILED', `Roja nuk u ngjit dot: ${(e as Error).message}`);
    return finish(tx, false);
  }
  const guardedMsg = built.msg;
  const sizeAfter = built.size;
  if (sizeAfter > PACKET_DATA_SIZE) {
    warn('TX_SIZE_LIMIT', `Transaksioni është në limit ${PACKET_DATA_SIZE} B (do bëhej ${sizeAfter} B me rojën). U verifikua me PAINS + simulim, por Roja On-Chain s'mund të ngjitet.`);
    return finish(tx, false);
  }
  const feeCharged = fee && built.assert !== bounds.assert ? fee : undefined;

  let guardedTx: T;
  if (isLegacy) {
    const src = tx as Transaction;
    const legacy = Transaction.populate(guardedMsg as never);
    // `populate` humb fushat e konfirmimit; pa to, sendAndConfirm s'di kur skadon blockhash-i.
    legacy.lastValidBlockHeight = src.lastValidBlockHeight;
    legacy.minNonceContextSlot = src.minNonceContextSlot;
    guardedTx = legacy as T;
  } else {
    guardedTx = new VersionedTransaction(guardedMsg) as T;
  }
  return finish(guardedTx, true, {
    computeUnitLimit: cuInfo,
    serviceFee: feeCharged,
    txSize: { before: sizeBefore, after: sizeAfter },
    guarantees: {
      assert: built.assert,
      maxSolOut: preLamports > built.assert.minPostLamports ? preLamports - built.assert.minPostLamports : 0n,
      payloadBytes: encodeAssertPostState(built.assert).length,
      addedBytes: sizeAfter - sizeBefore,
    },
  });
}

/** Lëvizje SOL nën këtë prag (tarifa, rent i ATA-ve) nuk llogaritet si "jep/merr SOL". */
export const SWAP_SOL_THRESHOLD = 10_000_000n; // 0.01 SOL

/** Swap = përdoruesi jep një aset dhe merr një aset tjetër (SOL numërohet si aset). */
export function isSwap(diffs: TokenDiff[], preLamports: bigint, postLamports: bigint): boolean {
  const net = new Map<string, bigint>();
  for (const d of diffs) net.set(d.mint, (net.get(d.mint) ?? 0n) + d.delta);
  const solDelta = postLamports - preLamports;
  const gives = [...net].filter(([, v]) => v < 0n).map(([m]) => m);
  const gets = [...net].filter(([, v]) => v > 0n).map(([m]) => m);
  if (solDelta < -SWAP_SOL_THRESHOLD) gives.push('SOL');
  if (solDelta > SWAP_SOL_THRESHOLD) gets.push('SOL');
  return gives.some((g) => gets.some((r) => r !== g));
}
