import { describe, expect, it } from 'vitest';
import {
  AddressLookupTableAccount,
  NONCE_ACCOUNT_LENGTH,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js';
import bs58 from 'bs58';
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  SPL_TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  SYSVAR_INSTRUCTIONS_ID,
  U64_MAX,
  WSOL_MINT,
} from '../src/constants.js';
import { guardTransaction } from '../src/guard.js';
import {
  encodeAssertPostState,
  GF_CHECK_LAST_IX,
  GF_CHECK_USER_SYS_OWNER,
  TF_ALLOW_CLOSED_IF_ZERO,
  TF_REQUIRE_NO_CLOSE_AUTH,
  TF_REQUIRE_NO_DELEGATE,
  TF_REQUIRE_USER_OWNER,
} from '../src/encode.js';
import { receivedFloor } from '../src/bounds.js';
import { Acct, BLOCKHASH, CENT, cuLimit, cuPrice, FALLBACK_FEE, GUARD_CONFIG, GUARD_ID, guardConfigAcct, kp, MockConnection, PROTECTION_FEE, SOL, SOL_PRICE, SOL_USD_PRICE, solUsdPriceAcct, sysAcct, TREASURY, tokenAcct } from './helpers.js';

const ALL_TF = TF_REQUIRE_USER_OWNER | TF_REQUIRE_NO_DELEGATE | TF_REQUIRE_NO_CLOSE_AUTH;

function v0(payer: PublicKey, ixs: TransactionInstruction[], alts: AddressLookupTableAccount[] = []) {
  return new VersionedTransaction(
    new TransactionMessage({ payerKey: payer, recentBlockhash: BLOCKHASH, instructions: ixs }).compileToV0Message(alts),
  );
}

function tokenIx(program: PublicKey, keys: [PublicKey, boolean, boolean][], data: number[] | Uint8Array) {
  return new TransactionInstruction({
    programId: program,
    keys: keys.map(([pubkey, isWritable, isSigner]) => ({ pubkey, isWritable, isSigner })),
    data: Buffer.from(data),
  });
}

function u64le(v: bigint) {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(v);
  return [...b];
}

function guardIxOf(tx: VersionedTransaction | Transaction) {
  if (tx instanceof Transaction) return tx.instructions[tx.instructions.length - 1]!;
  const m = tx.message;
  const ci = m.compiledInstructions[m.compiledInstructions.length - 1]!;
  return { programId: m.staticAccountKeys[ci.programIdIndex]!, data: Buffer.from(ci.data), ci };
}

describe('enkodimi i AssertPostState', () => {
  it('swap me 2 kontrolle token = 31 bajtë dhe përputhet me vektorin e Rust-it', () => {
    const d = encodeAssertPostState({
      globalFlags: GF_CHECK_LAST_IX | GF_CHECK_USER_SYS_OWNER,
      minPostLamports: 1_000_000_000n,
      tokenChecks: [
        { account: PublicKey.default, minPostAmount: 500n, flags: ALL_TF },
        { account: PublicKey.default, minPostAmount: 149_250_000n, flags: ALL_TF | TF_ALLOW_CLOSED_IF_ZERO },
      ],
    });
    expect(d.length).toBe(31);
    // I njëjti vektor gjenerohet nga `layout::encode` në Rust (test `golden_vector_matches_sdk`).
    expect(Buffer.from(d).toString('hex')).toBe('010300ca9a3b0000000002' + '00f401000000000000' + '07' + '01' + 'd05fe508' + '00000000' + '0f');
  });

  it('formula e slippage', () => {
    expect(receivedFloor(0n, 150_000_000n, 50)).toBe(149_250_000n);
    expect(receivedFloor(10n, 10n, 50)).toBe(10n);
    expect(receivedFloor(100n, 40n, 50)).toBe(40n); // token që jepet: asnjë njësi më shumë
    expect(receivedFloor(0n, 1n, 50)).toBe(0n);
  });
});

describe('Test 1: pagesë normale 0.05 SOL', () => {
  for (const kind of ['legacy', 'v0'] as const) {
    it(`${kind}: 🟢 SAFE me roje on-chain`, async () => {
      const user = kp().publicKey;
      const to = kp().publicKey;
      const ix = SystemProgram.transfer({ fromPubkey: user, toPubkey: to, lamports: SOL / 20n });
      const tx = kind === 'v0' ? v0(user, [ix]) : Object.assign(new Transaction({ feePayer: user, recentBlockhash: BLOCKHASH }).add(ix));
      const post = SOL * 2n - SOL / 20n - 5_000n;
      const conn = new MockConnection(new Map([[user.toBase58(), sysAcct(SOL * 2n)]]), { post: new Map([[user.toBase58(), sysAcct(post)]]) });
      const r = await guardTransaction({ transaction: tx, userPubkey: user, connection: conn, guardProgramId: GUARD_ID });
      expect(r.status).toBe('SAFE');
      expect(r.guardAttached).toBe(true);
      expect(r.painsFindings).toEqual([]);
      const g = guardIxOf(r.guardedTx!);
      expect(g.programId.equals(GUARD_ID)).toBe(true);
      expect(g.data.length).toBe(11);
      expect(g.data.readBigUInt64LE(2)).toBe(post - 50_000n);
      expect(r.guarantees!.maxSolOut).toBe(SOL / 20n + 5_000n + 50_000n + PROTECTION_FEE);
      expect(r.guardedTx!.constructor).toBe(tx.constructor);
    });
  }
});

describe('Test 2 / Kriteri 7: swap SOL → token i ri (ATA e re) + WSOL i mbyllur te user-i', () => {
  it('🟢 SAFE, CU +3000, ATA e re në token_checks, WSOL allow_closed', async () => {
    const user = kp().publicKey;
    const dex = kp().publicKey;
    const usdcMint = kp().publicKey;
    const wsol = kp().publicKey;
    const ata = PublicKey.findProgramAddressSync(
      [user.toBuffer(), SPL_TOKEN_PROGRAM_ID.toBuffer(), usdcMint.toBuffer()],
      ASSOCIATED_TOKEN_PROGRAM_ID,
    )[0];
    const pool = kp().publicKey;
    const alt = new AddressLookupTableAccount({
      key: kp().publicKey,
      state: { deactivationSlot: U64_MAX, lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0, authority: undefined, addresses: [pool, usdcMint, SPL_TOKEN_PROGRAM_ID] },
    });
    const ixs = [
      cuLimit(180_000),
      cuPrice(100_000),
      tokenIx(ASSOCIATED_TOKEN_PROGRAM_ID, [[user, true, true], [ata, true, false], [user, false, false], [usdcMint, false, false], [SystemProgram.programId, false, false], [SPL_TOKEN_PROGRAM_ID, false, false]], [1]),
      tokenIx(dex, [[user, true, true], [wsol, true, false], [ata, true, false], [pool, true, false], [SPL_TOKEN_PROGRAM_ID, false, false]], [9, 9, 9]),
      tokenIx(SPL_TOKEN_PROGRAM_ID, [[wsol, true, false], [user, true, false], [user, false, true]], [9]),
    ];
    const tx = v0(user, ixs, [alt]);
    const pre = new Map<string, Acct>([
      [user.toBase58(), sysAcct(5n * SOL)],
      [wsol.toBase58(), tokenAcct({ mint: WSOL_MINT, owner: user, amount: 0n, isNative: true })],
    ]);
    const postUser = 5n * SOL - SOL - 2_039_280n - 23_000n;
    const conn = new MockConnection(pre, {
      post: new Map<string, Acct | null>([
        [user.toBase58(), sysAcct(postUser)],
        [wsol.toBase58(), null],
        [ata.toBase58(), tokenAcct({ mint: usdcMint, owner: user, amount: 150_000_000n })],
      ]),
      inner: [{
        index: 3,
        instructions: [
          { program: 'spl-token', programId: SPL_TOKEN_PROGRAM_ID.toBase58(), parsed: { type: 'transfer', info: { source: pool.toBase58(), destination: ata.toBase58(), authority: pool.toBase58(), amount: '150000000' } }, stackHeight: 2 },
        ],
      }],
    }, [alt]);
    const r = await guardTransaction({ transaction: tx, userPubkey: user, connection: conn, guardProgramId: GUARD_ID, slippageBps: 50 });
    expect(r.painsFindings).toEqual([]);
    expect(r.status).toBe('SAFE');
    expect(r.computeUnitLimit).toEqual({ before: 180_000, after: 185_000 });
    const a = r.guarantees!.assert;
    // ATA e re: +149.25 USDC minimumi; WSOL: lejohet vetëm mbyllja.
    const byKey = new Map(a.tokenChecks.map((c) => [c.account.toBase58(), c]));
    expect(byKey.get(ata.toBase58())).toMatchObject({ minPostAmount: 149_250_000n, flags: ALL_TF });
    expect(byKey.get(wsol.toBase58())).toMatchObject({ minPostAmount: 0n, flags: TF_ALLOW_CLOSED_IF_ZERO | ALL_TF });
    // Buffer i tarifës përfshin priority fee shtesë për +5000 CU (100_000 µL · 5000 / 1e6 = 500).
    expect(a.minPostLamports).toBe(postUser - 50_000n - 500n);
    expect(r.guarantees!.payloadBytes).toBe(31);
    // ALT ruhet; transaksioni mbetet v0.
    expect((r.guardedTx as VersionedTransaction).message.addressTableLookups.length).toBe(1);
    expect(r.analysisMs).toBeLessThan(15);

    // Tarifa on-chain: roja e merr vetë pasi kontrollet kalojnë; humbja maksimale e përfshin.
    expect(r.protectionFee).toBe(PROTECTION_FEE);
    expect(r.guarantees!.maxSolOut).toBe(5n * SOL - a.minPostLamports + PROTECTION_FEE);
  });
});

describe('Kriteri 6: 4 rregullat PAINS (top-level + CPI)', () => {
  const setup = () => {
    const user = kp().publicKey;
    const evil = kp().publicKey;
    const mint = kp().publicKey;
    const userAta = kp().publicKey;
    const pre = new Map<string, Acct>([
      [user.toBase58(), sysAcct(3n * SOL)],
      [userAta.toBase58(), tokenAcct({ mint, owner: user, amount: 1_000n })],
    ]);
    const callEvil = tokenIx(evil, [[user, true, true], [userAta, true, false]], [0]);
    return { user, evil, mint, userAta, pre, callEvil };
  };
  const run = (s: ReturnType<typeof setup>, ixs: TransactionInstruction[], inner: unknown[], post = new Map<string, Acct | null>()) =>
    guardTransaction({
      transaction: v0(s.user, ixs),
      userPubkey: s.user,
      connection: new MockConnection(s.pre, { post, inner: inner.length ? [{ index: ixs.length - 1, instructions: inner }] : [] }),
      guardProgramId: GUARD_ID,
    });

  it('PAINS-1 Assign top-level → 🔴', async () => {
    const s = setup();
    const r = await run(s, [SystemProgram.assign({ accountPubkey: s.user, programId: s.evil })], []);
    expect(r.status).toBe('BLOCKED');
    expect(r.guardedTx).toBeNull();
    expect(r.painsFindings[0]).toMatchObject({ rule: 'PAINS-1', code: 'SYSTEM_ASSIGN_USER', inner: false });
  });

  it('PAINS-1 SetAuthority(AccountOwner) brenda CPI (jsonParsed) → 🔴', async () => {
    const s = setup();
    const r = await run(s, [s.callEvil], [
      { program: 'spl-token', programId: SPL_TOKEN_PROGRAM_ID.toBase58(), parsed: { type: 'setAuthority', info: { account: s.userAta.toBase58(), authority: s.user.toBase58(), authorityType: 'accountOwner', newAuthority: s.evil.toBase58() } }, stackHeight: 2 },
    ]);
    expect(r.status).toBe('BLOCKED');
    expect(r.painsFindings[0]).toMatchObject({ rule: 'PAINS-1', code: 'TOKEN_SET_AUTHORITY_ACCOUNTOWNER', inner: true });
    expect(r.painsFindings[0]!.message).toContain('CPI');
  });

  it('PAINS-1 SetAuthority brenda CPI (raw / partially decoded) → 🔴', async () => {
    const s = setup();
    const data = Uint8Array.from([6, 3, 1, ...s.evil.toBytes()]);
    const r = await run(s, [s.callEvil], [
      { programId: TOKEN_2022_PROGRAM_ID.toBase58(), accounts: [s.userAta.toBase58(), s.user.toBase58()], data: bs58.encode(data), stackHeight: 2 },
    ]);
    expect(r.painsFindings[0]).toMatchObject({ rule: 'PAINS-1', code: 'TOKEN_SET_AUTHORITY_CLOSEACCOUNT' });
  });

  it('PAINS-2 Approve(u64::MAX) brenda CPI → 🔴', async () => {
    const s = setup();
    const r = await run(s, [s.callEvil], [
      { program: 'spl-token', programId: SPL_TOKEN_PROGRAM_ID.toBase58(), parsed: { type: 'approve', info: { source: s.userAta.toBase58(), delegate: s.evil.toBase58(), owner: s.user.toBase58(), amount: U64_MAX.toString() } }, stackHeight: 2 },
    ]);
    expect(r.status).toBe('BLOCKED');
    expect(r.painsFindings[0]).toMatchObject({ rule: 'PAINS-2', code: 'APPROVE_UNLIMITED' });
  });

  it('PAINS-2 Approve i kufizuar në CPI → 🔴, top-level → 🟡', async () => {
    const s = setup();
    const approve = tokenIx(SPL_TOKEN_PROGRAM_ID, [[s.userAta, true, false], [s.evil, false, false], [s.user, false, true]], [4, ...u64le(10n)]);
    const top = await run(s, [approve], [], new Map([[s.userAta.toBase58(), tokenAcct({ mint: s.mint, owner: s.user, amount: 1_000n, delegate: s.evil })]]));
    expect(top.status).toBe('WARN');
    expect(top.painsFindings[0]).toMatchObject({ rule: 'PAINS-2', severity: 'WARN', code: 'APPROVE_ABOVE_OUTFLOW' });
    // Delegate ekziston pas simulimit → roja nuk kërkon require_no_delegate (nuk prish tx-in).
    const chk = top.guarantees!.assert.tokenChecks[0]!;
    expect(chk.flags & TF_REQUIRE_NO_DELEGATE).toBe(0);

    const hidden = await run(s, [s.callEvil], [
      { programId: SPL_TOKEN_PROGRAM_ID.toBase58(), accounts: [s.userAta.toBase58(), s.evil.toBase58(), s.user.toBase58()], data: bs58.encode(Uint8Array.from([4, ...u64le(10n)])), stackHeight: 2 },
    ]);
    expect(hidden.painsFindings[0]).toMatchObject({ rule: 'PAINS-2', severity: 'BLOCK', code: 'APPROVE_HIDDEN_CPI' });
  });

  it('PAINS-3 CloseAccount drejt sulmuesit brenda CPI → 🔴; drejt user-it → OK', async () => {
    const s = setup();
    const bad = await run(s, [s.callEvil], [
      { program: 'spl-token', programId: SPL_TOKEN_PROGRAM_ID.toBase58(), parsed: { type: 'closeAccount', info: { account: s.userAta.toBase58(), destination: s.evil.toBase58(), owner: s.user.toBase58() } }, stackHeight: 2 },
    ]);
    expect(bad.status).toBe('BLOCKED');
    expect(bad.painsFindings[0]).toMatchObject({ rule: 'PAINS-3', code: 'CLOSE_TO_FOREIGN' });

    const s2 = setup();
    s2.pre.set(s2.userAta.toBase58(), tokenAcct({ mint: s2.mint, owner: s2.user, amount: 0n }));
    const close = tokenIx(SPL_TOKEN_PROGRAM_ID, [[s2.userAta, true, false], [s2.user, true, false], [s2.user, false, true]], [9]);
    const ok = await run(s2, [close], [], new Map([[s2.userAta.toBase58(), null]]));
    expect(ok.painsFindings).toEqual([]);
    expect(ok.status).toBe('SAFE');
  });

  it('PAINS-4 durable nonce + transferim te palë e huaj → 🔴', async () => {
    const s = setup();
    const nonce = kp().publicKey;
    s.pre.set(nonce.toBase58(), { ...sysAcct(1_500_000n), data: new Uint8Array(NONCE_ACCOUNT_LENGTH) });
    const r = await run(s, [
      SystemProgram.nonceAdvance({ noncePubkey: nonce, authorizedPubkey: s.user }),
      SystemProgram.transfer({ fromPubkey: s.user, toPubkey: s.evil, lamports: 2n * SOL }),
    ], []);
    expect(r.status).toBe('BLOCKED');
    expect(r.painsFindings.map((f) => f.code)).toContain('DURABLE_NONCE_OUTFLOW');
  });

  it('PAINS-4 humbje e 2+ tokenave vetëm përmes CPI → 🟡; 1 token (swap) → pa njoftim', async () => {
    const s = setup();
    const mint2 = kp().publicKey;
    const ata2 = kp().publicKey;
    s.pre.set(ata2.toBase58(), tokenAcct({ mint: mint2, owner: s.user, amount: 500n }));
    const drain = tokenIx(s.evil, [[s.user, true, true], [s.userAta, true, false], [ata2, true, false]], [0]);
    const post = new Map<string, Acct | null>([
      [s.userAta.toBase58(), tokenAcct({ mint: s.mint, owner: s.user, amount: 0n })],
      [ata2.toBase58(), tokenAcct({ mint: mint2, owner: s.user, amount: 0n })],
    ]);
    const r = await run(s, [drain], [], post);
    expect(r.status).toBe('WARN');
    expect(r.painsFindings.map((f) => f.code)).toEqual(['HIDDEN_MULTI_TOKEN_OUTFLOW']);
    // Roja on-chain ngjitet gjithsesi, me kufijtë e simulimit.
    expect(r.guardAttached).toBe(true);

    const one = await run(s, [drain], [], new Map([[s.userAta.toBase58(), tokenAcct({ mint: s.mint, owner: s.user, amount: 0n })]]));
    expect(one.painsFindings).toEqual([]);
  });
});

describe('Kriteri 8: transaksion i para-nënshkruar nga dApp', () => {
  it('nuk e prek nënshkrimin, ekzekuton PAINS dhe jep 🟡', async () => {
    const user = kp().publicKey;
    const dapp = kp();
    const ix = SystemProgram.transfer({ fromPubkey: user, toPubkey: dapp.publicKey, lamports: 1_000n });
    const ix2 = new TransactionInstruction({ programId: kp().publicKey, keys: [{ pubkey: dapp.publicKey, isSigner: true, isWritable: false }], data: Buffer.from([1]) });
    const tx = v0(user, [ix, ix2]);
    tx.sign([dapp]);
    const before = Buffer.from(tx.serialize());
    const conn = new MockConnection(new Map([[user.toBase58(), sysAcct(SOL)]]), { post: new Map([[user.toBase58(), sysAcct(SOL - 6_000n)]]) });
    const r = await guardTransaction({ transaction: tx, userPubkey: user, connection: conn, guardProgramId: GUARD_ID });
    expect(r.status).toBe('WARN');
    expect(r.guardAttached).toBe(false);
    expect(r.painsFindings.map((f) => f.code)).toEqual(['PARTIALLY_SIGNED']);
    expect(r.guardedTx).toBe(tx);
    expect(Buffer.from(tx.serialize()).equals(before)).toBe(true);
    expect(tx.message.compiledInstructions.length).toBe(2);
  });
});

describe('Kriteri 9: limiti 1232 B dhe CU', () => {
  it('tx afër 1232 B → 🟡 fallback pa error, tx i pandryshuar', async () => {
    const user = kp().publicKey;
    const prog = kp().publicKey;
    const ixs = [cuLimit(300_000)];
    // ~ 1180 B: shumë llogari statike.
    for (let i = 0; i < 3; i++) {
      // 3 × 9 llogari unike + 40 B data ≈ 1150–1200 B
      ixs.push(new TransactionInstruction({ programId: prog, keys: Array.from({ length: 9 }, () => ({ pubkey: kp().publicKey, isSigner: false, isWritable: true })), data: Buffer.alloc(40) }));
    }
    const tx = v0(user, ixs);
    const conn = new MockConnection(new Map([[user.toBase58(), sysAcct(SOL)]]), { post: new Map() });
    const r = await guardTransaction({ transaction: tx, userPubkey: user, connection: conn, guardProgramId: GUARD_ID });
    expect(r.txSize.before).toBeGreaterThan(1100);
    expect(r.txSize.before).toBeLessThanOrEqual(1232);
    expect(r.status).toBe('WARN');
    expect(r.painsFindings.map((f) => f.code)).toEqual(['TX_SIZE_LIMIT']);
    expect(r.guardedTx).toBe(tx);
  });

  it('SetComputeUnitLimit i ngushtë → +3000 CU', async () => {
    const user = kp().publicKey;
    const tx = v0(user, [cuLimit(1_000), SystemProgram.transfer({ fromPubkey: user, toPubkey: kp().publicKey, lamports: 1n })]);
    const conn = new MockConnection(new Map([[user.toBase58(), sysAcct(SOL)]]), { post: new Map() });
    const r = await guardTransaction({ transaction: tx, userPubkey: user, connection: conn, guardProgramId: GUARD_ID });
    expect(r.status).toBe('SAFE');
    expect(r.computeUnitLimit).toEqual({ before: 1_000, after: 6_000 });
    const m = (r.guardedTx as VersionedTransaction).message;
    const cb = m.compiledInstructions[0]!;
    expect(Buffer.from(cb.data).readUInt32LE(1)).toBe(6_000);
    // Roja është e fundit dhe merr sysvar-in.
    const last = m.compiledInstructions[m.compiledInstructions.length - 1]!;
    const keys = m.staticAccountKeys;
    expect(keys[last.programIdIndex]!.equals(GUARD_ID)).toBe(true);
    expect(keys[last.accountKeyIndexes[1]!]!.equals(SYSVAR_INSTRUCTIONS_ID)).toBe(true);
  });
});

describe('raste të tjera', () => {
  it('simulim i dështuar → 🟡 pa roje', async () => {
    const user = kp().publicKey;
    const tx = v0(user, [SystemProgram.transfer({ fromPubkey: user, toPubkey: kp().publicKey, lamports: 1n })]);
    const conn = new MockConnection(new Map([[user.toBase58(), sysAcct(SOL)]]), { post: new Map(), err: { InstructionError: [0, 'Custom'] } });
    const r = await guardTransaction({ transaction: tx, userPubkey: user, connection: conn, guardProgramId: GUARD_ID });
    expect(r.status).toBe('WARN');
    expect(r.painsFindings[0]!.code).toBe('SIMULATION_FAILED');
  });

  it('Token-2022 me PermanentDelegate të huaj → 🟡', async () => {
    const user = kp().publicKey;
    const mint = kp().publicKey;
    const thief = kp().publicKey;
    const ata = kp().publicKey;
    const mintData = new Uint8Array(166 + 4 + 32);
    mintData[45] = 1;
    mintData[165] = 1;
    new DataView(mintData.buffer).setUint16(166, 12, true);
    new DataView(mintData.buffer).setUint16(168, 32, true);
    mintData.set(thief.toBytes(), 170);
    const pre = new Map<string, Acct>([
      [user.toBase58(), sysAcct(SOL)],
      [mint.toBase58(), { lamports: 1n, owner: TOKEN_2022_PROGRAM_ID, data: mintData }],
    ]);
    const tx = v0(user, [tokenIx(kp().publicKey, [[user, true, true], [ata, true, false]], [1])]);
    const conn = new MockConnection(pre, { post: new Map([[ata.toBase58(), tokenAcct({ mint, owner: user, amount: 5n, program: TOKEN_2022_PROGRAM_ID })]]) });
    const r = await guardTransaction({ transaction: tx, userPubkey: user, connection: conn, guardProgramId: GUARD_ID });
    expect(r.status).toBe('WARN');
    expect(r.painsFindings.map((f) => f.code)).toEqual(['TOKEN2022_PERMANENT_DELEGATE']);
    expect(r.guardAttached).toBe(true);
  });

  it('pa guardProgramId → 🟡, vetëm PAINS + simulim', async () => {
    const user = kp().publicKey;
    const tx = v0(user, [SystemProgram.transfer({ fromPubkey: user, toPubkey: kp().publicKey, lamports: 1n })]);
    const conn = new MockConnection(new Map([[user.toBase58(), sysAcct(SOL)]]), { post: new Map() });
    const r = await guardTransaction({ transaction: tx, userPubkey: user, connection: conn });
    expect(r.painsFindings.map((f) => f.code)).toEqual(['GUARD_PROGRAM_NOT_CONFIGURED']);
  });
});

describe('rregullimet e auditimit', () => {
  const base = () => {
    const user = kp().publicKey;
    const evil = kp().publicKey;
    const mint = kp().publicKey;
    const userAta = kp().publicKey;
    const pre = new Map<string, Acct>([
      [user.toBase58(), sysAcct(3n * SOL)],
      [userAta.toBase58(), tokenAcct({ mint, owner: user, amount: 1_000n })],
    ]);
    return { user, evil, mint, userAta, pre };
  };

  it('#1 simulim i dështuar + Assign top-level → 🔴 (jo 🟡 SIMULATION_FAILED)', async () => {
    const s = base();
    const tx = v0(s.user, [SystemProgram.assign({ accountPubkey: s.user, programId: s.evil })]);
    const conn = new MockConnection(s.pre, { post: new Map(), err: { InstructionError: [0, 'Custom'] } });
    const r = await guardTransaction({ transaction: tx, userPubkey: s.user, connection: conn, guardProgramId: GUARD_ID });
    expect(r.status).toBe('BLOCKED');
    expect(r.guardedTx).toBeNull();
    expect(r.painsFindings.map((f) => f.code)).toEqual(['SYSTEM_ASSIGN_USER', 'SIMULATION_FAILED']);
  });

  it('#1 simulim i dështuar + SetAuthority mbi llogarinë token të user-it → 🔴', async () => {
    const s = base();
    const ix = tokenIx(SPL_TOKEN_PROGRAM_ID, [[s.userAta, true, false], [s.user, false, true]], [6, 2, 1, ...s.evil.toBytes()]);
    const conn = new MockConnection(s.pre, { post: new Map(), err: 'AccountInUse' });
    const r = await guardTransaction({ transaction: v0(s.user, [ix]), userPubkey: s.user, connection: conn, guardProgramId: GUARD_ID });
    expect(r.status).toBe('BLOCKED');
  });

  it('#3 Burn brenda CPI → 🔴, Burn top-level → 🟡', async () => {
    const s = base();
    const call = tokenIx(s.evil, [[s.user, true, true], [s.userAta, true, false]], [0]);
    const post = new Map([[s.userAta.toBase58(), tokenAcct({ mint: s.mint, owner: s.user, amount: 0n })]]);
    const hidden = await guardTransaction({
      transaction: v0(s.user, [call]), userPubkey: s.user, guardProgramId: GUARD_ID,
      connection: new MockConnection(s.pre, { post, inner: [{ index: 0, instructions: [
        { program: 'spl-token', programId: SPL_TOKEN_PROGRAM_ID.toBase58(), parsed: { type: 'burnChecked', info: { account: s.userAta.toBase58(), mint: s.mint.toBase58(), authority: s.user.toBase58(), tokenAmount: { amount: '1000' } } } },
      ] }] }),
    });
    expect(hidden.painsFindings[0]).toMatchObject({ code: 'TOKEN_BURN_HIDDEN_CPI', severity: 'BLOCK' });

    const burn = tokenIx(SPL_TOKEN_PROGRAM_ID, [[s.userAta, true, false], [s.mint, true, false], [s.user, false, true]], [8, ...u64le(1000n)]);
    const top = await guardTransaction({ transaction: v0(s.user, [burn]), userPubkey: s.user, guardProgramId: GUARD_ID, connection: new MockConnection(s.pre, { post }) });
    expect(top.status).toBe('WARN');
    expect(top.painsFindings.map((f) => f.code)).toEqual(['TOKEN_BURN']);
  });

  it('#3 Stake Withdraw drejt sulmuesit dhe AuthorizeWithSeed → 🔴', async () => {
    const s = base();
    const stake = kp().publicKey;
    const STAKE = new PublicKey('Stake11111111111111111111111111111111111111');
    const clock = new PublicKey('SysvarC1ock11111111111111111111111111111111');
    const hist = new PublicKey('SysvarStakeHistory1111111111111111111111111');
    const wd = Buffer.alloc(12); wd.writeUInt32LE(4, 0); wd.writeBigUInt64LE(5n * SOL, 4);
    const withdraw = tokenIx(STAKE, [[stake, true, false], [s.evil, true, false], [clock, false, false], [hist, false, false], [s.user, false, true]], wd);
    const r = await guardTransaction({ transaction: v0(s.user, [withdraw]), userPubkey: s.user, guardProgramId: GUARD_ID, connection: new MockConnection(s.pre, { post: new Map() }) });
    expect(r.painsFindings[0]).toMatchObject({ code: 'STAKE_WITHDRAW_FOREIGN', severity: 'BLOCK' });

    const call = tokenIx(s.evil, [[s.user, true, true], [stake, true, false]], [0]);
    const r2 = await guardTransaction({
      transaction: v0(s.user, [call]), userPubkey: s.user, guardProgramId: GUARD_ID,
      connection: new MockConnection(s.pre, { post: new Map(), inner: [{ index: 0, instructions: [
        { program: 'stake', programId: STAKE.toBase58(), parsed: { type: 'authorizeWithSeed', info: { stakeAccount: stake.toBase58(), authorityBase: s.user.toBase58(), newAuthorized: s.evil.toBase58(), authorityType: 'Withdrawer' } } },
      ] }] }),
    });
    expect(r2.painsFindings[0]).toMatchObject({ code: 'STAKE_AUTHORIZE_FOREIGN', severity: 'BLOCK', inner: true });
  });

  it('#3 durable nonce + humbje reale vetëm përmes CPI → 🔴', async () => {
    const s = base();
    const nonce = kp().publicKey;
    s.pre.set(nonce.toBase58(), { ...sysAcct(1_500_000n), data: new Uint8Array(NONCE_ACCOUNT_LENGTH) });
    const call = tokenIx(s.evil, [[s.user, true, true]], [0]);
    const r = await guardTransaction({
      transaction: v0(s.user, [SystemProgram.nonceAdvance({ noncePubkey: nonce, authorizedPubkey: s.user }), call]),
      userPubkey: s.user, guardProgramId: GUARD_ID,
      // CPI-ja e dukshme s'është e dekodueshme, por balanceDiff tregon -2 SOL.
      connection: new MockConnection(s.pre, { post: new Map([[s.user.toBase58(), sysAcct(SOL)]]) }),
    });
    expect(r.status).toBe('BLOCKED');
    expect(r.painsFindings.map((f) => f.code)).toContain('DURABLE_NONCE_OUTFLOW');
  });

  it('#3 CompiledInnerInstruction (programIdIndex) dekodohet', async () => {
    const s = base();
    const call = tokenIx(s.evil, [[s.user, true, true], [s.userAta, true, false], [SPL_TOKEN_PROGRAM_ID, false, false]], [0]);
    const tx = v0(s.user, [call]);
    const keys = tx.message.staticAccountKeys;
    const idx = (k: PublicKey) => keys.findIndex((x) => x.equals(k));
    const data = Uint8Array.from([4, ...u64le(U64_MAX)]);
    const r = await guardTransaction({
      transaction: tx, userPubkey: s.user, guardProgramId: GUARD_ID,
      connection: new MockConnection(s.pre, { post: new Map(), inner: [{ index: 0, instructions: [
        { programIdIndex: idx(SPL_TOKEN_PROGRAM_ID), accounts: [idx(s.userAta), idx(s.evil), idx(s.user)], data: bs58.encode(data), stackHeight: 2 },
      ] }] }),
    });
    expect(r.painsFindings[0]).toMatchObject({ code: 'APPROVE_UNLIMITED', severity: 'BLOCK' });
  });

  it('#4 roja ekzistuese zëvendësohet: saktësisht 1 roje, e fundit', async () => {
    const s = base();
    const fakeGuard = new TransactionInstruction({
      programId: GUARD_ID,
      keys: [{ pubkey: s.user, isSigner: true, isWritable: false }, { pubkey: SYSVAR_INSTRUCTIONS_ID, isSigner: false, isWritable: false }],
      data: Buffer.from(encodeAssertPostState({ globalFlags: 0, minPostLamports: 0n, tokenChecks: [] })),
    });
    const tx = v0(s.user, [fakeGuard, SystemProgram.transfer({ fromPubkey: s.user, toPubkey: kp().publicKey, lamports: 1n })]);
    const r = await guardTransaction({ transaction: tx, userPubkey: s.user, guardProgramId: GUARD_ID, connection: new MockConnection(s.pre, { post: new Map() }) });
    expect(r.guardAttached).toBe(true);
    const m = (r.guardedTx as VersionedTransaction).message;
    const guards = m.compiledInstructions.filter((ci) => m.staticAccountKeys[ci.programIdIndex]!.equals(GUARD_ID));
    expect(guards.length).toBe(1);
    const last = m.compiledInstructions[m.compiledInstructions.length - 1]!;
    expect(m.staticAccountKeys[last.programIdIndex]!.equals(GUARD_ID)).toBe(true);
    expect(last.data[1]).toBe(GF_CHECK_LAST_IX | GF_CHECK_USER_SYS_OWNER);
  });

  it('#4 watched: vetëm writable dhe ≤ 64', async () => {
    const s = base();
    const ro = kp().publicKey;
    const prog = kp().publicKey;
    const keys = Array.from({ length: 70 }, () => kp().publicKey);
    const ixs = [
      tokenIx(prog, [[ro, false, false], [s.userAta, true, false]], [0]),
      ...[0, 1, 2, 3, 4, 5, 6].map((j) => tokenIx(prog, keys.slice(j * 10, j * 10 + 10).map((k) => [k, true, false] as [PublicKey, boolean, boolean]), [1])),
    ];
    const alt = new AddressLookupTableAccount({ key: kp().publicKey, state: { deactivationSlot: U64_MAX, lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0, authority: undefined, addresses: [...keys, ro] } });
    const conn = new MockConnection(s.pre, { post: new Map() }, [alt]);
    const r = await guardTransaction({ transaction: v0(s.user, ixs, [alt]), userPubkey: s.user, guardProgramId: GUARD_ID, connection: conn });
    expect(conn.lastSimAddresses.length).toBe(64);
    expect(conn.lastSimAddresses[0]).toBe(s.user.toBase58());
    expect(conn.lastSimAddresses[1]).toBe(s.userAta.toBase58()); // llogaritë token kanë përparësi
    expect(conn.lastSimAddresses).not.toContain(ro.toBase58());
    expect(conn.lastSimAddresses).not.toContain(prog.toBase58());
    expect(r.painsFindings.map((f) => f.code)).toContain('WATCH_LIMIT');
  });

  it('#4 legacy: lastValidBlockHeight ruhet', async () => {
    const s = base();
    const tx = new Transaction({ feePayer: s.user, blockhash: BLOCKHASH, lastValidBlockHeight: 123_456 }).add(
      SystemProgram.transfer({ fromPubkey: s.user, toPubkey: kp().publicKey, lamports: 1n }),
    );
    const r = await guardTransaction({ transaction: tx, userPubkey: s.user, guardProgramId: GUARD_ID, connection: new MockConnection(s.pre, { post: new Map() }) });
    expect(r.guardAttached).toBe(true);
    expect((r.guardedTx as Transaction).lastValidBlockHeight).toBe(123_456);
    expect((r.guardedTx as Transaction).recentBlockhash).toBe(BLOCKHASH);
  });
});

describe('VersionedTransaction me mesazh legacy', () => {
  it('mbetet legacy pas ngjitjes së rojes', async () => {
    const user = kp().publicKey;
    const legacy = new Transaction({ feePayer: user, blockhash: BLOCKHASH, lastValidBlockHeight: 1 }).add(
      SystemProgram.transfer({ fromPubkey: user, toPubkey: kp().publicKey, lamports: 1n }),
    );
    const vtx = VersionedTransaction.deserialize(legacy.serialize({ requireAllSignatures: false, verifySignatures: false }));
    expect(vtx.version).toBe('legacy');
    const r = await guardTransaction({ transaction: vtx, userPubkey: user, guardProgramId: GUARD_ID, connection: new MockConnection(new Map([[user.toBase58(), sysAcct(SOL)]]), { post: new Map() }) });
    expect(r.guardAttached).toBe(true);
    expect((r.guardedTx as VersionedTransaction).version).toBe('legacy');
  });
});

describe('Konfigurimi on-chain i rojes', () => {
  const payment = () => {
    const user = kp().publicKey;
    const to = kp().publicKey;
    const tx = new Transaction({ feePayer: user, recentBlockhash: BLOCKHASH }).add(SystemProgram.transfer({ fromPubkey: user, toPubkey: to, lamports: SOL / 20n }));
    const pre = new Map<string, Acct>([[user.toBase58(), sysAcct(2n * SOL)]]);
    const post = new Map<string, Acct | null>([[user.toBase58(), sysAcct(2n * SOL - SOL / 20n - 5_000n)]]);
    return { user, tx, pre, post };
  };

  it('roja merr llogaritë e tarifës dhe të çmimit në rendin e programit; user është writable', async () => {
    const { user, tx, pre, post } = payment();
    const r = await guardTransaction({ transaction: tx, userPubkey: user, connection: new MockConnection(pre, { post }), guardProgramId: GUARD_ID });
    expect(r.status).toBe('SAFE');
    const guard = (r.guardedTx as Transaction).instructions.at(-1)!;
    expect(guard.programId.equals(GUARD_ID)).toBe(true);
    expect(guard.keys.slice(0, 6).map((k) => [k.pubkey.toBase58(), k.isSigner, k.isWritable])).toEqual([
      [user.toBase58(), true, true],
      ['Sysvar1nstructions1111111111111111111111111', false, false],
      [GUARD_CONFIG.toBase58(), false, false],
      [TREASURY.toBase58(), false, true],
      ['11111111111111111111111111111111', false, false],
      ['7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE', false, false],
    ]);
  });

  it('tarifa = 1 cent me çmimin e Pyth; çmim i vjetër, i munguar ose USD = 0 → tarifa rezervë', async () => {
    const cases: [Acct | null, bigint, bigint, bigint][] = [
      // [çmimi, tarifa rezervë, tarifa USD, tarifa e pritur]
      [solUsdPriceAcct(), FALLBACK_FEE, CENT, PROTECTION_FEE],
      [solUsdPriceAcct(2n * SOL_PRICE), FALLBACK_FEE, CENT, PROTECTION_FEE / 2n],
      [solUsdPriceAcct(SOL_PRICE, 301), FALLBACK_FEE, CENT, FALLBACK_FEE],
      [null, FALLBACK_FEE, CENT, FALLBACK_FEE],
      [solUsdPriceAcct(), 5_000n, 0n, 5_000n],
    ];
    for (const [price, fallback, usd, fee] of cases) {
      const { user, tx, pre, post } = payment();
      const conn = new MockConnection(pre, { post });
      conn.state.set(GUARD_CONFIG.toBase58(), guardConfigAcct(fallback, usd));
      if (price) conn.state.set(SOL_USD_PRICE.toBase58(), price);
      else conn.state.delete(SOL_USD_PRICE.toBase58());
      const r = await guardTransaction({ transaction: tx, userPubkey: user, connection: conn, guardProgramId: GUARD_ID });
      expect(r.protectionFee).toBe(fee);
      // Humbja maksimale mbulon edhe rastin kur rrjeti përdor tarifën rezervë.
      const maxFee = fee > fallback ? fee : fallback;
      expect(r.guarantees!.maxSolOut).toBe(2n * SOL - r.guarantees!.assert.minPostLamports + maxFee);
    }
  });

  it("pa konfigurim (ose me pronar të huaj) roja s'ngjitet dhe s'paguhet asgjë", async () => {
    for (const cfg of [null, guardConfigAcct(FALLBACK_FEE, CENT, kp().publicKey)]) {
      const { user, tx, pre, post } = payment();
      const conn = new MockConnection(pre, { post });
      if (cfg) conn.state.set(GUARD_CONFIG.toBase58(), cfg);
      else conn.state.delete(GUARD_CONFIG.toBase58());
      const r = await guardTransaction({ transaction: tx, userPubkey: user, connection: conn, guardProgramId: GUARD_ID });
      expect(r.guardAttached).toBe(false);
      expect(r.protectionFee).toBeUndefined();
      expect(r.painsFindings.map((f) => f.code)).toContain('GUARD_CONFIG_MISSING');
    }
  });
});
