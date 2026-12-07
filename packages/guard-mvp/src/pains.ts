import { PublicKey } from '@solana/web3.js';
import { U64_MAX } from './constants.js';
import { AuthorityType, LocatedEvent } from './instructions.js';

export type Severity = 'BLOCK' | 'WARN';
export type PainsRule = 'PAINS-1' | 'PAINS-2' | 'PAINS-3' | 'PAINS-4';

export interface PainsFinding {
  rule: PainsRule;
  severity: Severity;
  /** Kod i qëndrueshëm për UI/telemetri. */
  code: string;
  /** Mesazh për përdoruesin (shqip). */
  message: string;
  topLevelIndex?: number;
  inner?: boolean;
  programId?: string;
}

export interface PainsContext {
  user: PublicKey;
  /** Llogaritë token që i përkasin përdoruesit (para ose pas simulimit). */
  userTokenAccounts: Set<string>;
  /** Dalja e simuluar për llogari token (pre - post, > 0). */
  simulatedOutflow: Map<string, bigint>;
  /** Llogaritë token të përdoruesit që humbën bilanc në simulim. */
  decreasedTokenAccounts: { account: string; mint: string }[];
  /**
   * true kur balanceDiff tregon humbje reale: SOL përtej marzhit të tarifave ose ulje bilanci
   * në ndonjë llogari token të përdoruesit. Përdoret nga rregulli i durable nonce.
   */
  realLoss: boolean;
  /** Mint-et Token-2022 me PermanentDelegate të huaj që përdoruesi po merr. */
  permanentDelegateMints: { mint: string; delegate: string }[];
}

const AUTH_NAMES = ['MintTokens', 'FreezeAccount', 'AccountOwner', 'CloseAccount'];
const where = (e: LocatedEvent) => (e.inner ? 'brenda një CPI të fshehur' : `në instruksionin #${e.topLevelIndex}`);

export function runPains(events: LocatedEvent[], ctx: PainsContext): PainsFinding[] {
  const out: PainsFinding[] = [];
  const u = ctx.user;
  const isUserTokenAcct = (k: PublicKey) => ctx.userTokenAccounts.has(k.toBase58());
  const loc = (e: LocatedEvent) => ({ topLevelIndex: e.topLevelIndex, inner: e.inner, programId: e.programId.toBase58() });

  let hasNonce = false;
  const nonUserOutflows: LocatedEvent[] = [];

  for (const le of events) {
    const e = le.event;
    switch (e.kind) {
      // ── PAINS-1: marrja e pronësisë / autoritetit ─────────────────────────────
      case 'assign':
        if (e.account.equals(u)) {
          out.push({
            rule: 'PAINS-1', severity: 'BLOCK', code: 'SYSTEM_ASSIGN_USER', ...loc(le),
            message: `PAINS-1: Kontrata po përpiqet t'ia kalojë llogarinë tuaj programit ${e.newOwner.toBase58()} (SystemProgram::Assign) ${where(le)}!`,
          });
        }
        break;
      case 'setAuthority':
        if ((e.current.equals(u) || isUserTokenAcct(e.target)) && !(e.newAuthority && e.newAuthority.equals(u))) {
          const name = AUTH_NAMES[e.authorityType] ?? `#${e.authorityType}`;
          const what = e.authorityType === AuthorityType.AccountOwner ? 'pronarin e llogarisë tuaj token' :
            e.authorityType === AuthorityType.CloseAccount ? 'autoritetin e mbylljes së llogarisë tuaj' : `autoritetin ${name}`;
          out.push({
            rule: 'PAINS-1', severity: 'BLOCK', code: `TOKEN_SET_AUTHORITY_${name.toUpperCase()}`, ...loc(le),
            message: `PAINS-1: Kontrata po përpiqet të ndryshojë ${what} (SetAuthority → ${e.newAuthority?.toBase58() ?? 'askush'}) ${where(le)}!`,
          });
        }
        break;
      case 'stakeAuthorize':
        if (e.authority.equals(u) && !e.newAuthority.equals(u)) {
          out.push({
            rule: 'PAINS-1', severity: 'BLOCK', code: 'STAKE_AUTHORIZE_FOREIGN', ...loc(le),
            message: `PAINS-1: Kontrata po përpiqet t'ia kalojë autoritetin e stake-ut tuaj adresës ${e.newAuthority.toBase58()} ${where(le)}!`,
          });
        }
        break;

      case 'stakeWithdraw':
        if (e.authority.equals(u) && !e.destination.equals(u)) {
          out.push({
            rule: 'PAINS-1', severity: 'BLOCK', code: 'STAKE_WITHDRAW_FOREIGN', ...loc(le),
            message: `PAINS-1: Kontrata po tërheq ${e.lamports} lamports nga stake-u juaj drejt ${e.destination.toBase58()} ${where(le)}!`,
          });
          nonUserOutflows.push(le);
        }
        break;

      // ── PAINS-2: delegim i fshehur / i pakufizuar ─────────────────────────────
      case 'approve': {
        if (!(e.owner.equals(u) || isUserTokenAcct(e.source))) break;
        const outflow = ctx.simulatedOutflow.get(e.source.toBase58()) ?? 0n;
        if (e.amount === U64_MAX) {
          out.push({
            rule: 'PAINS-2', severity: 'BLOCK', code: 'APPROVE_UNLIMITED', ...loc(le),
            message: `PAINS-2: Kontrata kërkon leje të PAKUFIZUAR (u64::MAX) për ${e.delegate.toBase58()} mbi tokenat tuaj ${where(le)}!`,
          });
        } else if (le.inner) {
          out.push({
            rule: 'PAINS-2', severity: 'BLOCK', code: 'APPROVE_HIDDEN_CPI', ...loc(le),
            message: `PAINS-2: Një leje (Approve ${e.amount}) për ${e.delegate.toBase58()} është fshehur brenda një CPI!`,
          });
        } else {
          const over = e.amount * 100n > outflow * 105n;
          out.push({
            rule: 'PAINS-2', severity: 'WARN', code: over ? 'APPROVE_ABOVE_OUTFLOW' : 'APPROVE_LIMITED', ...loc(le),
            message: over
              ? `PAINS-2: Leje për ${e.delegate.toBase58()} prej ${e.amount} njësish, më shumë se sa largohet në këtë transaksion (${outflow}). Konfirmo vetëm nëse i beson këtë dApp.`
              : `PAINS-2: Transaksioni i jep ${e.delegate.toBase58()} leje të kufizuar (${e.amount} njësi) mbi tokenat tuaj.`,
          });
        }
        break;
      }

      // ── PAINS-3: mbyllje llogarie drejt dikujt tjetër ─────────────────────────
      case 'closeAccount':
        if ((e.owner.equals(u) || isUserTokenAcct(e.account)) && !e.destination.equals(u)) {
          out.push({
            rule: 'PAINS-3', severity: 'BLOCK', code: 'CLOSE_TO_FOREIGN', ...loc(le),
            message: `PAINS-3: Kontrata po mbyll llogarinë tuaj token dhe dërgon rent-in te ${e.destination.toBase58()} ${where(le)}!`,
          });
        }
        break;

      case 'burn':
        if (e.owner.equals(u) || isUserTokenAcct(e.account)) {
          out.push(le.inner
            ? {
                rule: 'PAINS-3', severity: 'BLOCK', code: 'TOKEN_BURN_HIDDEN_CPI', ...loc(le),
                message: `PAINS-3: Kontrata po djeg ${e.amount} njësi nga tokenat tuaj brenda një CPI të fshehur!`,
              }
            : {
                rule: 'PAINS-3', severity: 'WARN', code: 'TOKEN_BURN', ...loc(le),
                message: `PAINS-3: Ky transaksion djeg (Burn) ${e.amount} njësi nga tokenat tuaj. Djegia është e pakthyeshme.`,
              });
          nonUserOutflows.push(le);
        }
        break;

      case 'advanceNonce':
        hasNonce = true;
        break;
      case 'solTransfer':
        if (e.from.equals(u) && !e.to.equals(u)) nonUserOutflows.push(le);
        break;
      case 'tokenTransfer':
        if ((e.owner.equals(u) || isUserTokenAcct(e.source)) && !isUserTokenAcct(e.destination)) nonUserOutflows.push(le);
        break;
    }
  }

  for (const p of ctx.permanentDelegateMints) {
    out.push({
      rule: 'PAINS-2', severity: 'WARN', code: 'TOKEN2022_PERMANENT_DELEGATE',
      message: `PAINS-2: Tokeni ${p.mint} (Token-2022) ka PermanentDelegate ${p.delegate}: ai mund t'jua marrë këta tokena në çdo kohë.`,
    });
  }

  // ── PAINS-4: durable nonce + dalje fondesh; anomali në diff-in e simulimit ──
  if (hasNonce && (nonUserOutflows.length > 0 || ctx.realLoss)) {
    out.push({
      rule: 'PAINS-4', severity: 'BLOCK', code: 'DURABLE_NONCE_OUTFLOW',
      message: 'PAINS-4: Transaksion me durable nonce (mund të ekzekutohet orë apo ditë më vonë) që dërgon fondet tuaja te palë të tjera. Ky është modeli tipik i drainer-ave.',
    });
  }
  // Humbje tokeni që nuk shpjegohet nga asnjë transferim/mbyllje top-level i përdoruesit.
  // Një swap normal (Jupiter/Raydium) humb 1 mint përmes CPI; ≥ 2 mint-e të ndryshme të humbura
  // vetëm përmes CPI-ve është modeli i një drainer-i multi-token.
  const explained = new Set<string>();
  for (const le of events) {
    if (le.inner) continue;
    const e = le.event;
    if (e.kind === 'tokenTransfer') explained.add(e.source.toBase58());
    if (e.kind === 'closeAccount') explained.add(e.account.toBase58());
    if (e.kind === 'burn') explained.add(e.account.toBase58());
  }
  const hidden = ctx.decreasedTokenAccounts.filter((d) => !explained.has(d.account));
  const hiddenMints = new Set(hidden.map((d) => d.mint));
  if (hiddenMints.size >= 2) {
    out.push({
      rule: 'PAINS-4', severity: 'WARN', code: 'HIDDEN_MULTI_TOKEN_OUTFLOW',
      message: `PAINS-4: Simulimi tregon humbje në ${hiddenMints.size} tokena të ndryshëm (${[...hiddenMints].join(', ')}) që ndodh vetëm brenda CPI-ve, pa asnjë instruksion të qartë transferimi. Kontrollo me kujdes para se të nënshkruash.`,
    });
  }
  return out;
}
