// Service worker: merr çmimin SOL/USD (për tarifën $0.05) dhe e ruan te storage. Content script-i e
// kalon te inpage bashkë me cilësimet. Burime: Jupiter Price API, me Coinbase si rezervë.
declare const chrome: any;

const SOL_MINT = 'So11111111111111111111111111111111111111112';
const REFRESH_MS = 5 * 60_000;

async function fetchSolUsd(): Promise<number | null> {
  try {
    const r = await fetch(`https://lite-api.jup.ag/price/v3?ids=${SOL_MINT}`);
    const j = await r.json();
    const v = Number(j?.[SOL_MINT]?.usdPrice ?? j?.data?.[SOL_MINT]?.price);
    if (v > 1) return v;
  } catch {}
  try {
    const r = await fetch('https://api.coinbase.com/v2/prices/SOL-USD/spot');
    const v = Number((await r.json())?.data?.amount);
    if (v > 1) return v;
  } catch {}
  return null;
}

let inflight: Promise<void> | null = null;
async function refresh() {
  const { solPrice } = await chrome.storage.local.get('solPrice');
  if (solPrice && Date.now() - solPrice.ts < REFRESH_MS) return;
  const usd = await fetchSolUsd();
  if (usd) await chrome.storage.local.set({ solPrice: { usd, ts: Date.now() } });
}

chrome.runtime.onMessage.addListener((msg: any) => {
  if (msg?.type === 'sol12:price') inflight ??= refresh().finally(() => (inflight = null));
});
chrome.runtime.onStartup?.addListener(() => void refresh());
chrome.runtime.onInstalled?.addListener(() => void refresh());
