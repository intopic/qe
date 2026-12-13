// Bota MAIN: ndërhyn mbi portofolat (window.solana / Phantom / Backpack / Solflare dhe Wallet Standard)
// dhe kalon çdo transaksion përmes guardTransaction() para se të arrijë te portofoli.
import { Connection, PublicKey, Transaction, VersionedTransaction } from '@solana/web3.js';
import { FEE_RECIPIENT, feeLamports, SERVICE_FEE_USD_CENTS } from './fee';
import { guardTransaction, GuardResult } from '../../packages/guard-mvp/src/guard';
import { showGuardCard } from '../shared/card';
import { DEFAULT_SETTINGS, Network, networkFromChain, Settings } from './settings';

type AnyTx = Transaction | VersionedTransaction;
const w = window as unknown as Record<string, any>;
if (!w.__SOL12_GUARD_EXTENSION__) install();

function install() {
  Object.defineProperty(w, '__SOL12_GUARD_EXTENSION__', { value: true });

  // ── Konfigurimi nga content script: port privat + retry derisa vjen ack ──
  let settings: Settings | null = null;
  const waiters: (() => void)[] = [];
  let attempts = 0;
  const handshake = () => {
    if (settings || attempts++ >= 40) return;
    const ch = new MessageChannel();
    ch.port1.onmessage = (e) => {
      settings = e.data as Settings; // edhe përditësimet e mëvonshme vijnë këtu
      waiters.splice(0).forEach((f) => f());
    };
    window.postMessage({ type: 'sol12:port' }, '*', [ch.port2]);
    setTimeout(handshake, 250);
  };
  handshake();
  const getSettings = () =>
    settings ? Promise.resolve(settings) : new Promise<Settings>((res) => {
      const t = setTimeout(() => res(settings ?? DEFAULT_SETTINGS), 3000);
      waiters.push(() => (clearTimeout(t), res(settings!)));
    });

  const connections = new Map<string, Connection>();
  const conn = (url: string) => connections.get(url) ?? connections.set(url, new Connection(url, 'confirmed')).get(url)!;
  const reject = (msg: string) => Object.assign(new Error(msg), { code: 4001 });

  // ── Dedupe: Phantom/Backpack e implementojnë Wallet Standard duke thirrur provider-in e tyre legacy,
  // që është gjithashtu i mbështjellë. Mesazhet që sapo i miratuam kalojnë pa kartë të dytë.
  const approved = new Map<string, number>();
  const messageKey = (tx: AnyTx) => {
    const m = 'version' in tx ? tx.message.serialize() : tx.serializeMessage();
    let s = '';
    for (const b of m) s += String.fromCharCode(b);
    return btoa(s);
  };
  const remember = (tx: AnyTx) => {
    const now = Date.now();
    for (const [k, t] of approved) if (now - t > 60_000) approved.delete(k);
    approved.set(messageKey(tx), now);
  };

  // ── Radhë: një kartë në një kohë, edhe kur dApp-i thërret paralelisht ────
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <R>(fn: () => Promise<R>): Promise<R> => {
    const run = queue.then(fn, fn);
    queue = run.catch(() => undefined);
    return run;
  };

  const serviceFeeFor = (n: Network, s: Settings) => {
    const lamports = feeLamports(SERVICE_FEE_USD_CENTS, s.solPrice);
    return FEE_RECIPIENT[n] && lamports ? { recipient: new PublicKey(FEE_RECIPIENT[n]), lamports } : undefined;
  };

  /** network undefined → `defaultNetwork` lexohet nga cilësimet aktuale në çdo thirrje. */
  function protect(tx: AnyTx, user: PublicKey, network?: Network): Promise<AnyTx> {
    if (approved.has(messageKey(tx))) return Promise.resolve(tx);
    return serial(async () => {
      const s = await getSettings();
      if (!s.enabled) return tx;
      const net = s.networks[network ?? s.defaultNetwork];
      let r: GuardResult<AnyTx>;
      try {
        r = await guardTransaction({
          transaction: tx,
          userPubkey: user,
          connection: conn(net.rpcUrl),
          slippageBps: s.slippageBps,
          guardProgramId: net.guardProgramId ? new PublicKey(net.guardProgramId) : undefined,
          serviceFee: serviceFeeFor(network ?? s.defaultNetwork, s),
        });
      } catch (e) {
        r = {
          status: 'WARN', guardedTx: tx, guardAttached: false, analysisMs: 0,
          txSize: { before: 0, after: 0 }, balanceDiff: { sol: { pre: 0n, post: 0n, delta: 0n }, tokens: [] },
          painsFindings: [{ rule: 'PAINS-4', severity: 'WARN', code: 'ANALYSIS_FAILED',
            message: `SOL-12 nuk mundi ta analizojë këtë transaksion (${(e as Error).message}). Vazhdoni vetëm nëse i besoni kësaj faqeje.` }],
        };
      }
      const go = await showGuardCard(r as never);
      if (!go || !r.guardedTx) {
        throw reject(r.status === 'BLOCKED'
          ? `SOL-12: u bllokua (${r.painsFindings.find((f) => f.severity === 'BLOCK')?.rule})`
          : 'SOL-12: u anulua nga përdoruesi');
      }
      remember(r.guardedTx);
      return r.guardedTx;
    });
  }

  // Objekti i dApp-it mund të vijë nga një kopje tjetër e web3.js: e kalojmë përmes bajtëve.
  function normalize(tx: any): AnyTx {
    if (tx instanceof Uint8Array) return VersionedTransaction.deserialize(tx);
    if ('version' in tx && 'message' in tx) return VersionedTransaction.deserialize(tx.serialize());
    return Transaction.from(tx.serialize({ requireAllSignatures: false, verifySignatures: false }));
  }

  // ── Portofolat legacy (window.solana, window.phantom.solana, ...) ─────────
  const WRAPPED = Symbol.for('sol12.wrapped');
  function wrapLegacy(p: any) {
    if (!p || p[WRAPPED] || typeof p.signTransaction !== 'function') return;
    const user = () => {
      if (!p.publicKey) throw reject('SOL-12: portofoli nuk është i lidhur');
      return new PublicKey(p.publicKey.toBytes ? p.publicKey.toBytes() : p.publicKey);
    };
    // Sinkronisht: asnjë thirrje e dApp-it nuk duhet të kalojë pa mbrojtje ndërkohë që presim cilësimet.
    const patch = (name: string, fn: (orig: (...a: any[]) => any) => (...a: any[]) => any) => {
      const orig = p[name];
      if (typeof orig !== 'function') return;
      try {
        Object.defineProperty(p, name, { value: fn(orig.bind(p)), configurable: true, writable: true });
      } catch (e) {
        console.warn('[SOL-12] s\'u arrit të mbështillet', name, e);
      }
    };
    patch('signTransaction', (orig) => async (tx: any, ...rest: any[]) => orig(await protect(normalize(tx), user()), ...rest));
    patch('signAndSendTransaction', (orig) => async (tx: any, ...rest: any[]) => orig(await protect(normalize(tx), user()), ...rest));
    patch('signAllTransactions', (orig) => async (txs: any[], ...rest: any[]) => {
      const out: AnyTx[] = [];
      for (const tx of txs) out.push(await protect(normalize(tx), user()));
      return orig(out, ...rest);
    });
    try {
      Object.defineProperty(p, WRAPPED, { value: true });
    } catch {
      /* objekt i ngrirë */
    }
  }
  const scanLegacy = () => [w.solana, w.phantom?.solana, w.backpack, w.solflare].forEach(wrapLegacy);
  scanLegacy();
  let scans = 0;
  const timer = setInterval(() => (scanLegacy(), ++scans > 50 && clearInterval(timer)), 200);
  window.addEventListener('load', scanLegacy);

  // ── Wallet Standard ───────────────────────────────────────────────────────
  const featureCache = new WeakMap<object, object>();
  const walletCache = new WeakMap<object, object>();

  async function guardInput(input: any) {
    const user = new PublicKey(input.account.publicKey);
    const tx = await protect(normalize(input.transaction), user, networkFromChain(input.chain));
    const bytes = 'version' in tx ? tx.serialize() : tx.serialize({ requireAllSignatures: false, verifySignatures: false });
    return { ...input, transaction: bytes };
  }
  async function seq(inputs: any[]) {
    const out = [];
    for (const i of inputs) out.push(await guardInput(i));
    return out;
  }

  function patchFeatures(f: any) {
    if (!f || typeof f !== 'object') return f;
    const cached = featureCache.get(f);
    if (cached) return cached;
    const out: any = { ...f };
    const st = f['solana:signTransaction'];
    if (st?.signTransaction) {
      out['solana:signTransaction'] = { ...st, signTransaction: async (...inputs: any[]) => st.signTransaction(...(await seq(inputs))) };
    }
    const ss = f['solana:signAndSendTransaction'];
    if (ss?.signAndSendTransaction) {
      out['solana:signAndSendTransaction'] = { ...ss, signAndSendTransaction: async (...inputs: any[]) => ss.signAndSendTransaction(...(await seq(inputs))) };
    }
    featureCache.set(f, out);
    return out;
  }

  function wrapWallet(wallet: any) {
    if (!wallet || typeof wallet !== 'object') return wallet;
    const cached = walletCache.get(wallet);
    if (cached) return cached;
    const proxy = new Proxy(wallet, {
      get(t, p) {
        const v = Reflect.get(t, p, t);
        if (p === 'features') return patchFeatures(v);
        return typeof v === 'function' ? v.bind(t) : v;
      },
    });
    walletCache.set(wallet, proxy);
    return proxy;
  }
  const wrapApi = (api: any) => ({ ...api, register: (...ws: any[]) => api.register(...ws.map(wrapWallet)) });

  // Të dy rrugët e protokollit kalojnë nga dispatchEvent: portofoli → 'register-wallet', app → 'app-ready'.
  const origDispatch = EventTarget.prototype.dispatchEvent;
  EventTarget.prototype.dispatchEvent = function (this: EventTarget, ev: Event) {
    if (this === window && ev instanceof CustomEvent) {
      if (ev.type === 'wallet-standard:register-wallet' && typeof ev.detail === 'function') {
        const cb = ev.detail;
        ev = new CustomEvent(ev.type, { bubbles: ev.bubbles, cancelable: ev.cancelable, composed: ev.composed, detail: (api: any) => cb(wrapApi(api)) });
      } else if (ev.type === 'wallet-standard:app-ready' && ev.detail && typeof ev.detail.register === 'function') {
        ev = new CustomEvent(ev.type, { bubbles: ev.bubbles, cancelable: ev.cancelable, composed: ev.composed, detail: wrapApi(ev.detail) });
      }
    }
    return origDispatch.call(this, ev);
  };
}
