import { PublicKey } from '@solana/web3.js';
import { mergeSettings, Network, Settings, validateRpcUrl } from './settings';

declare const chrome: any;
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const NETS: Network[] = ['mainnet', 'devnet', 'localnet'];

/** Ndërton fushat me DOM (pa innerHTML): vlerat e përdoruesit vendosen vetëm përmes `.value`. */
function field(label: string, id: string, value: string, placeholder = '') {
  const l = document.createElement('label');
  l.htmlFor = id;
  l.textContent = label;
  const i = document.createElement('input');
  i.type = 'text';
  i.id = id;
  i.value = value;
  i.placeholder = placeholder;
  i.spellcheck = false;
  return [l, i];
}

function validGuardId(v: string): string | null {
  if (!v) return null;
  try {
    new PublicKey(v);
    return null;
  } catch {
    return 'Program ID i pavlefshëm (duhet adresë base58 e Solanës)';
  }
}

async function main() {
  const { settings: raw } = await chrome.storage.local.get('settings');
  const s = mergeSettings(raw);
  $<HTMLInputElement>('enabled').checked = s.enabled;
  $<HTMLInputElement>('slippageBps').value = String(s.slippageBps);
  $<HTMLSelectElement>('defaultNetwork').value = s.defaultNetwork;
  const nets = $('nets');
  for (const n of NETS) {
    const fs = document.createElement('fieldset');
    const lg = document.createElement('legend');
    lg.textContent = n;
    fs.append(lg, ...field('RPC URL', `${n}-rpc`, s.networks[n].rpcUrl), ...field('Program ID i blink-state-guard', `${n}-guard`, s.networks[n].guardProgramId, 'bosh = vetëm PAINS + simulim'));
    nets.append(fs);
  }

  $('save').addEventListener('click', async () => {
    const errors: string[] = [];
    const networks = {} as Settings['networks'];
    for (const n of NETS) {
      const rpcUrl = $<HTMLInputElement>(`${n}-rpc`).value.trim();
      const guardProgramId = $<HTMLInputElement>(`${n}-guard`).value.trim();
      const e1 = validateRpcUrl(rpcUrl);
      const e2 = validGuardId(guardProgramId);
      if (e1) errors.push(`${n}: ${e1}`);
      if (e2) errors.push(`${n}: ${e2}`);
      networks[n] = { rpcUrl, guardProgramId };
    }
    const err = $('error');
    err.textContent = errors.join('\n');
    err.hidden = errors.length === 0;
    if (errors.length) return;
    const next: Settings = {
      enabled: $<HTMLInputElement>('enabled').checked,
      slippageBps: Math.max(0, Math.min(1000, Number($<HTMLInputElement>('slippageBps').value) || 50)),
      defaultNetwork: $<HTMLSelectElement>('defaultNetwork').value as Network,
      networks,
    };
    await chrome.storage.local.set({ settings: next });
    $('saved').hidden = false;
    setTimeout(() => ($('saved').hidden = true), 1500);
  });
}
main();
