// Karta minimaliste me 3 gjendje (🟢 / 🟡 / 🔴), e izoluar në Shadow DOM që faqja të mos e prekë stilin.
import type { GuardResult } from '../../packages/guard-mvp/src/guard';
import { TF_ALLOW_CLOSED_IF_ZERO } from '../../packages/guard-mvp/src/encode';

export type TokenInfo = (mint: string) => { symbol: string; decimals: number } | undefined;

const CSS = `
:host { all: initial; }
.backdrop { position: fixed; inset: 0; background: rgba(8,10,20,.45); display: flex; align-items: flex-start;
  justify-content: center; z-index: 2147483647; font: 14px/1.45 system-ui, -apple-system, Segoe UI, sans-serif; }
.card { margin-top: 72px; width: min(440px, calc(100vw - 32px)); background: #fff; color: #111827; border-radius: 14px;
  box-shadow: 0 20px 60px rgba(0,0,0,.25); overflow: hidden; border-top: 6px solid var(--c); }
.head { display: flex; gap: 10px; align-items: center; padding: 16px 18px 6px; font-weight: 650; font-size: 16px; }
.dot { width: 12px; height: 12px; border-radius: 50%; background: var(--c); flex: none; }
.brand { margin-left: auto; font-size: 11px; font-weight: 600; color: #6b7280; letter-spacing: .04em; }
.body { padding: 4px 18px 12px; }
ul { margin: 8px 0; padding-left: 18px; }
li { margin: 4px 0; }
.mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; color: #374151; }
.muted { color: #6b7280; font-size: 12px; }
label { display: flex; gap: 8px; align-items: flex-start; margin-top: 10px; font-size: 13px; }
.actions { display: flex; gap: 8px; justify-content: flex-end; padding: 12px 18px 16px; background: #f9fafb; }
button { font: inherit; border-radius: 8px; padding: 8px 14px; border: 1px solid #d1d5db; background: #fff; cursor: pointer; }
button.primary { background: #111827; color: #fff; border-color: #111827; }
button:disabled { opacity: .45; cursor: not-allowed; }
@media (prefers-color-scheme: dark) {
  .card { background: #111827; color: #f3f4f6; } .mono { color: #d1d5db; } .actions { background: #0b1220; }
  button { background: #1f2937; color: #f3f4f6; border-color: #374151; } button.primary { background: #f3f4f6; color: #111827; }
}`;

const COLORS = { SAFE: '#16a34a', WARN: '#d97706', BLOCKED: '#dc2626' } as const;
const TITLES = { SAFE: 'Protected On-Chain', WARN: 'Kujdes', BLOCKED: 'Bllokuar nga PAINS' } as const;

export function formatSol(lamports: bigint): string {
  const neg = lamports < 0n;
  const v = neg ? -lamports : lamports;
  const s = `${v / 1_000_000_000n}.${(v % 1_000_000_000n).toString().padStart(9, '0').slice(0, v < 10_000_000n ? 6 : 4)}`;
  return `${neg ? '-' : ''}${s}`;
}

export function formatToken(raw: bigint, mint: string, info?: TokenInfo): string {
  const t = info?.(mint);
  if (!t) return `${raw} njësi (${mint.slice(0, 4)}…${mint.slice(-4)})`;
  const d = BigInt(10) ** BigInt(t.decimals);
  const frac = (raw % d).toString().padStart(t.decimals, '0').replace(/0+$/, '').slice(0, 4);
  return `${raw / d}${frac ? '.' + frac : ''} ${t.symbol}`;
}

/** Përmbledhja e garancive on-chain, p.sh. "max -1.00 SOL, min +149.25 USDC". */
export function guaranteeLines(r: GuardResult<never>, info?: TokenInfo): string[] {
  if (!r.guarantees) return [];
  const lines = [`max -${formatSol(r.guarantees.maxSolOut)} SOL (përfshirë tarifat)`];
  const diffs = new Map(r.balanceDiff.tokens.map((d) => [d.account, d]));
  for (const c of r.guarantees.assert.tokenChecks) {
    const d = diffs.get(c.account.toBase58());
    if (!d) continue;
    if (c.flags & TF_ALLOW_CLOSED_IF_ZERO) lines.push(`${formatToken(d.pre, d.mint, info)} → mund të mbyllet vetëm drejt jush`);
    else if (c.minPostAmount >= d.pre) lines.push(`min +${formatToken(c.minPostAmount - d.pre, d.mint, info)}`);
    else lines.push(`max -${formatToken(d.pre - c.minPostAmount, d.mint, info)}`);
  }
  return lines;
}

/** Shfaq kartën dhe kthen true nëse përdoruesi vazhdon te portofoli. */
export function showGuardCard(r: GuardResult<never>, info?: TokenInfo): Promise<boolean> {
  return new Promise((resolve) => {
    const host = document.createElement('sol12-guard-card');
    const root = host.attachShadow({ mode: 'closed' });
    const status = r.status;
    const findings = r.painsFindings.filter((f) => (status === 'BLOCKED' ? f.severity === 'BLOCK' : true));
    // Skeleti statik përmban vetëm konstante; çdo vlerë dinamike (mesazhe, adresa, shuma) shtohet me textContent.
    root.innerHTML = `<style>${CSS}</style>
      <div class="backdrop"><div class="card" role="dialog" aria-modal="true" aria-labelledby="t">
        <div class="head"><span class="dot"></span><span id="t"></span><span class="brand">SOL-12 GUARD</span></div>
        <div class="body" id="body"></div>
        <div class="actions"><button id="no"></button><button id="yes" class="primary"></button></div></div></div>`;
    const el = <K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, cls?: string) => {
      const e = document.createElement(tag);
      if (text !== undefined) e.textContent = text;
      if (cls) e.className = cls;
      return e;
    };
    const list = (items: string[]) => {
      const ul = el('ul');
      items.forEach((t) => ul.append(el('li', t)));
      return ul;
    };
    (root.querySelector('.card') as HTMLElement).style.setProperty('--c', COLORS[status]);
    root.getElementById('t')!.textContent = TITLES[status];
    const body = root.getElementById('body')!;
    if (status === 'SAFE' || r.guardAttached) {
      body.append(el('div', `Roja SOL-12 u ngjit (+${r.guarantees?.addedBytes ?? 0} B). Garanci on-chain:`), list(guaranteeLines(r, info)));
    }
    if (r.guardAttached && r.protectionFee) {
      body.append(el('div', `Tarifa e mbrojtjes: ${formatSol(r.protectionFee)} SOL (merret on-chain vetëm nëse transaksioni kalon; e përfshirë më sipër).`));
    }
    if (findings.length) body.append(list(findings.map((f) => f.message)));
    if (status === 'WARN') {
      const label = el('label');
      const box = el('input');
      box.type = 'checkbox';
      box.id = 'ack';
      label.append(box, document.createTextNode(' E kuptoj rrezikun dhe dua të vazhdoj'));
      body.append(label);
    }
    if (status === 'BLOCKED') body.append(el('div', 'Transaksioni nuk u dërgua te portofoli. Asnjë fond nuk u prek.', 'muted'));
    body.append(el('div', `Analiza: ${r.analysisMs.toFixed(1)} ms · ${r.txSize.after} B`, 'muted mono'));
    root.getElementById('no')!.textContent = status === 'BLOCKED' ? 'Mbyll' : 'Anulo';
    const yes = root.getElementById('yes') as HTMLButtonElement;
    if (status === 'BLOCKED') yes.remove();
    else {
      yes.textContent = 'Vazhdo te portofoli';
      yes.disabled = status === 'WARN';
    }
    const done = (v: boolean) => {
      host.remove();
      resolve(v);
    };
    // Vetëm klikime reale të përdoruesit: një skript i faqes nuk mund ta "miratojë" kartën vetë.
    root.getElementById('no')!.addEventListener('click', () => done(false));
    root.getElementById('yes')?.addEventListener('click', (e) => e.isTrusted && done(true));
    const ack = root.getElementById('ack') as HTMLInputElement | null;
    ack?.addEventListener('change', (e) => {
      if (e.isTrusted) (root.getElementById('yes') as HTMLButtonElement).disabled = !ack.checked;
    });
    document.documentElement.appendChild(host);
    // Fokusi parazgjedhur është gjithmonë "Anulo": një Enter i nxituar nuk miraton kurrë.
    root.getElementById('no')!.focus();
  });
}
