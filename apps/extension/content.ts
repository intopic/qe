// Bota e izoluar: lexon cilësimet dhe ia kalon skriptit inpage (bota MAIN) përmes MessagePort-eve.
//
// Rendi i dy content script-eve në document_start nuk është i garantuar, ndaj inpage.js e dërgon portin
// përsëri derisa merr cilësimet (ack). Këtu i përgjigjemi çdo porti: cilësimet nuk janë sekrete, dhe
// inpage.js dëgjon VETËM portin e vet, kështu që faqja s'mund t'i falsifikojë ato.
import { mergeSettings, Settings } from './settings';

declare const chrome: any;
const ports = new Set<MessagePort>();

async function load(): Promise<Settings> {
  const { settings } = await chrome.storage.local.get('settings');
  return mergeSettings(settings);
}

window.addEventListener('message', async (e: MessageEvent) => {
  if (e.source !== window || e.data?.type !== 'sol12:port' || !e.ports[0]) return;
  const port = e.ports[0];
  if (ports.size > 32) return; // mbrojtje ndaj spam-it nga faqja
  ports.add(port);
  port.postMessage(await load());
});

chrome.storage.onChanged.addListener(async (_changes: unknown, area: string) => {
  if (area !== 'local' || !ports.size) return;
  const s = await load();
  ports.forEach((p) => p.postMessage(s));
});
