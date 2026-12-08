# SOL-12 Guard — MVP v1

Siguresë deterministe për transaksionet në Solana: SDK-ja simulon transaksionin, zbaton 4 rregullat PAINS
dhe ngjit në fund instruksionin `AssertPostState` të programit `blink-state-guard`. Nëse në ekzekutimin real
del më shumë SOL/token se sa u pranua, ose ndryshon pronësia/delegimi, Solana e anulon transaksionin.

## Struktura

| Dosja | Përmbajtja |
|---|---|
| `programs/blink-state-guard` | Programi on-chain (Rust + pinocchio 0.12, pa Anchor, pa heap, stateless). Logjika në `src/verify.rs`, formati binar në `src/layout.rs`, kodet e gabimeve në `src/error.rs`. |
| `programs/sol12-demo` | Program VETËM për teste/demo Devnet: swap i ndershëm SOL → Test-USDC, drainer bait-and-switch me kohë, drain, thirrje e rojes përmes CPI. |
| `tests/litesvm` | Testet e pranimit 1–5, Assign, swap me ATA të re, bait-and-switch me kohë dhe buxheti CU, mbi binarët SBF me litesvm. |
| `packages/guard-mvp` | SDK `@sol12/guard-mvp` (TypeScript, @solana/web3.js 1.98): `guardTransaction(...)`. |
| `apps/demo` | Faqja demo me 3 provat live (pagesë, swap, drainer). |
| `apps/extension` | Chrome Extension "SOL-12 Guard MVP" (Manifest V3): ndërhyn mbi `window.solana` / Phantom / Backpack / Solflare dhe Wallet Standard. |
| `apps/e2e` | Test end-to-end në Chrome (Playwright) mbi `solana-test-validator`: faqja demo + extension. |

## Build dhe teste

```bash
# 1. Testet native të logjikës së rojes (s'kërkojnë toolchain Solana)
cargo test -p blink-state-guard

# 2. Binarët SBF (kërkon Agave CLI: https://docs.anza.xyz/cli/install)
cargo build-sbf --manifest-path programs/blink-state-guard/Cargo.toml
cargo build-sbf --manifest-path programs/sol12-demo/Cargo.toml

# 3. Testet end-to-end me litesvm (kërkon rustc ≥ 1.97.1). SOL12_REQUIRE_SBF=1 e bën gabim mungesën e binarëve.
SOL12_REQUIRE_SBF=1 cargo test -p sol12-litesvm-tests -- --nocapture    # printon "CU REPORT: ..."

# 4. SDK
cd packages/guard-mvp && npm install && npm test && npm run build

# 5. Faqja demo + Chrome Extension → apps/dist/{demo,extension}
cd apps && npm install && npm run build

# 6. E2E në Chrome mbi validator lokal
solana-test-validator --reset \
  --bpf-program $(solana-keygen pubkey target/deploy/blink_state_guard-keypair.json) target/deploy/blink_state_guard.so \
  --bpf-program $(solana-keygen pubkey target/deploy/sol12_demo-keypair.json) target/deploy/sol12_demo.so
node apps/dist/scripts/init-demo.cjs http://127.0.0.1:8899 localnet <GUARD_ID> <DEMO_ID> ~/.config/solana/id.json
node apps/e2e/demo.e2e.cjs http://127.0.0.1:8899 <GUARD_ID> <DEMO_ID>
```

## CI dhe Devnet me GitHub Actions

`.github/workflows/ci.yml`:
- **Çdo push / PR:** build SBF, teste native, teste litesvm (me raport CU), SDK, faqja demo + extension.
- **Run workflow (workflow_dispatch):** deploy i të dy programeve në Devnet, `init-demo`, pastaj
  `apps/scripts/devnet-e2e.ts` ekzekuton 3 provat on-chain dhe shkruan tabelën te përmbledhja e run-it.
  Faqja demo e konfiguruar ruhet si artifact `sol12-demo-devnet`.

Sekretet e repo-s (Settings → Secrets → Actions, ose environment `devnet`):
`DEVNET_DEPLOYER_KEYPAIR`, `GUARD_PROGRAM_KEYPAIR`, `DEMO_PROGRAM_KEYPAIR` (përmbajtja JSON e keypair-it).
Nëse airdrop-i dështon, mbushni adresën e deployer-it te https://faucet.solana.com.

## Deploy në Devnet (manual)

```bash
solana config set -u devnet
solana program deploy target/deploy/blink_state_guard.so --program-id target/deploy/blink_state_guard-keypair.json
solana program deploy target/deploy/sol12_demo.so --program-id target/deploy/sol12_demo-keypair.json
cd apps && npm run build && node dist/scripts/init-demo.cjs https://api.devnet.solana.com devnet <GUARD_ID> <DEMO_ID> ~/.config/solana/id.json
# apps/dist/demo/ është faqe statike: mund të hostohet kudo (GitHub Pages, Vercel, etj.)
```

Extension: `chrome://extensions` → Developer mode → "Load unpacked" → `apps/dist/extension`, pastaj vendosni
Program ID-në e rojes te cilësimet (ikona e extension-it).

## Përdorimi i SDK-së

```ts
import { guardTransaction } from '@sol12/guard-mvp';

const result = await guardTransaction({
  transaction,            // Transaction (legacy) ose VersionedTransaction (v0, me ALT)
  userPubkey,
  connection,
  slippageBps: 50,        // opsionale, default 50 bps
  guardProgramId,         // ID-ja e blink-state-guard pas deploy-it
});
// result = { status: 'SAFE' | 'WARN' | 'BLOCKED', guardedTx, painsFindings, balanceDiff, guardAttached,
//            guarantees, computeUnitLimit, txSize, analysisMs }
```

## Gjendja e kritereve të pranimit

| # | Kriteri | Gjendja |
|---|---|---|
| 1 | Bait-and-switch SOL → `SolBalanceBelowFloor` | ✅ native + litesvm (SBF real) + Chrome E2E (faqja demo dhe extension) |
| 2 | Bait-and-switch SPL + Token-2022 → `TokenBalanceBelowFloor` | ✅ native + litesvm |
| 3 | Roja jo e fundit → `GuardNotLastInstruction` (përjashtim: pas rojes lejohen vetëm ix të Lighthouse `L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95`, që Phantom i shton si assertion) | ✅ native + litesvm |
| 4 | Roja përmes CPI → `CpiInvocationForbidden` | ✅ native + litesvm |
| 5 | Sysvar fals → `InvalidSysvarAccount` | ✅ native + litesvm |
| 6 | PAINS 1–4 në top-level + CPI → 🔴 | ✅ SDK (jsonParsed, raw dhe CompiledInnerInstruction) + extension E2E (Assign) |
| 7 | Swap me WSOL + ATA e re, 0.5% slippage → 🟢 | ✅ SDK (mock) + swap demo me ATA të re në litesvm dhe Chrome E2E. Jupiter/Raydium real: pret Devnet/Mainnet |
| 8 | partialSign → 🟡 pa prekur nënshkrimin | ✅ SDK |
| 9 | Rritja e CU (+2,000, shih pikën 12) dhe fallback 1232 B → 🟡 | ✅ SDK |
| 10 | ≤ 5,000 CU · payload ≤ 64 B · SDK ≤ 15 ms | ✅ **515 CU** (1 SOL + 2 token checks, litesvm) · payload 31 B · SDK ~4 ms |

## Ndryshime ndaj specifikimit (dhe pse)

1. **ALT publike e SOL-12 u hoq.** Solana nuk lejon që program ID-ja e një instruksioni të ngarkohet nga një Address Lookup
   Table; duhet të jetë çelës statik. ALT-ja do kursente vetëm adresën e sysvar-it (~31 B), ndërsa shtimi i një tabele të re
   kushton ~34 B. Kostoja reale e rojes është ~80 B për pagesë (2 çelësa statikë + instruksioni), jo 31 B.
2. **Kontrolli kundër CPI përdor `sol_get_stack_height() == 1`** (gjithmonë aktiv), krahas krahasimit të program ID-së në sysvar.
3. **Adresa e sysvar-it verifikohet gjithmonë**, jo vetëm kur `check_last_ix = 1`.
4. **Validim më i rreptë i payload-it:** gjatësia duhet të jetë saktësisht `11 + 10·N`; bitet e panjohura në flags refuzohen
   (`InvalidInstructionData`), që një version i ardhshëm të mos interpretohet gabimisht si "pa kontroll".
5. **Mbrojtje kundër ngatërrimit me Mint:** SPL Token kërkon saktësisht 165 B; Token-2022 me extensions kërkon
   `AccountType::Account` në bajtin 165; llogaritë e pa-inicializuara refuzohen (`InvalidTokenAccount`).
6. **Flamujt `require_no_delegate` / `require_no_close_auth` vendosen vetëm kur simulimi i plotëson**, që një delegate
   ekzistues ose një Approve i pranuar (🟡) të mos e prishë transaksionin.
7. **PAINS-4 "humbje e padukshme":** çdo llogari që prek një CPI duhet të jetë në listën e llogarive të një instruksioni
   top-level, ndaj kontrolli "nuk shfaqet te top-level" nuk kap asgjë. Rregulli u përkufizua si: ≥ 2 mint-e të ndryshme
   humbin bilanc pa asnjë Transfer/CloseAccount top-level që ta shpjegojë → 🟡. Një swap normal (1 mint) nuk prek rregullin.
8. **Priority fee:** kur tx s'ka `SetComputeUnitLimit`, instruksioni i ri i rojes shton 200,000 CU implicite dhe rrit
   priority fee-n; SDK-ja e llogarit këtë në `fee_safety_buffer`.
9. **Durable nonce + çdo dalje fondesh te një palë tjetër → 🔴.** Në v1 nuk ka listë adresash të besuara, kështu që edhe
   pagesat legjitime me durable nonce bllokohen.
10. **Kodet e gabimeve** fillojnë nga `0x1200` (shih `error.rs` / `GuardErrorCode`).

11. **Pas auditimit (Faza 1–2):** PAINS ekzekutohet edhe kur simulimi dështon; llogaritë e mbyllura në simulim marrin
    të gjithë flamujt e pronësisë; u shtuan Burn/BurnChecked, Stake Withdraw / AuthorizeWithSeed / AuthorizeCheckedWithSeed;
    durable nonce bllokohet edhe kur `balanceDiff` tregon humbje reale; mbështetet formati `CompiledInnerInstruction`;
    roja ekzistuese zëvendësohet (asnjëherë dy roje); simulohen vetëm llogaritë writable (≤ 64); legacy tx ruan `lastValidBlockHeight`.
12. **Roja konsumon vetëm 515 CU**, ndaj rritja e `SetComputeUnitLimit` u ul nga +8,000 (specifikimi) në **+2,000**: marzh i mjaftueshëm pa rritur priority fee-n pa nevojë.

## Faza 3: shënime

- **Extension:** dy content script në `document_start`; `inpage.js` ekzekutohet në botën MAIN para çdo skripti të faqes dhe
  merr cilësimet përmes një `MessagePort` privat, kështu që faqja s'mund ta çaktivizojë. Karta është në Shadow DOM të mbyllur
  dhe pranon vetëm klikime reale (`isTrusted`). Transaksionet e dApp-it kalohen nëpër bajtë, sepse dApp-i dhe portofoli kanë
  kopje të ndryshme të web3.js.
- **Wallet Standard** mbështillet duke kapur eventet `wallet-standard:register-wallet` dhe `app-ready`. E2E-ja teston rrugën
  `window.solana`; rruga Wallet Standard dhe portofolat realë (Phantom, Backpack, Solflare) duhen provuar me dorë.
- **Demo Test 3:** në jetën reale sulmuesi e armon kontratën vetë. Në demo, tx-i "arm" nënshkruhet nga përdoruesi bashkë me
  tx-in e sulmit (`signAllTransactions`), që faqja të mos ketë nevojë për server apo çelës të sulmuesit.

## Ende jo i bërë

- Deploy në Devnet dhe hostimi i faqes demo.
- Testim me portofola realë dhe me swap-e Jupiter/Raydium.
- Faza 4: fuzzing me inpute SBF, auditim, deploy `--final` në Mainnet.
