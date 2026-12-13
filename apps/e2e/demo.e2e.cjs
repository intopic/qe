// E2E: faqja demo (SDK) mbi një validator lokal (solana-test-validator) me portofol të simuluar.
// Përdorimi: node e2e/demo.e2e.cjs <rpcUrl> <guardId> <demoId>   (pasi `node build.mjs` dhe init-demo)
const { chromium } = require(process.env.PLAYWRIGHT_PATH || 'playwright');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, VersionedTransaction } = require('@solana/web3.js');

const [rpcUrl, guardId, demoId] = process.argv.slice(2);
const conn = new Connection(rpcUrl, 'confirmed');
const DIST = path.resolve(__dirname, '../dist');
const results = [];
const check = (name, ok, extra = '') => {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  — ' + extra : ''}`);
};

function serve() {
  const server = http.createServer((req, res) => {
    const f = path.join(DIST, 'demo', decodeURIComponent(req.url.split('?')[0]).replace(/^\/$/, '/index.html'));
    if (!f.startsWith(path.join(DIST, 'demo')) || !fs.existsSync(f)) return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': f.endsWith('.html') ? 'text/html' : f.endsWith('.js') ? 'text/javascript' : 'application/json' });
    fs.createReadStream(f).pipe(res);
  });
  return new Promise((r) => server.listen(5173, '127.0.0.1', () => r(server)));
}

async function fakeWallet(page, kp) {
  await page.exposeFunction('__e2eSign', (b64) => {
    const tx = VersionedTransaction.deserialize(Buffer.from(b64, 'base64'));
    tx.sign([kp]);
    return Buffer.from(tx.serialize()).toString('base64');
  });
  await page.addInitScript((pk) => {
    const b64 = (u8) => btoa(String.fromCharCode(...u8));
    const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
    const bytes = (tx) => ('version' in tx ? tx.serialize() : tx.serialize({ requireAllSignatures: false, verifySignatures: false }));
    const pubkey = { toBase58: () => pk.b58, toBytes: () => Uint8Array.from(pk.bytes), toString: () => pk.b58 };
    const sign = async (tx) => {
      window.__e2eSignCount = (window.__e2eSignCount || 0) + 1;
      const raw = bytes(tx);
      window.__e2eLastIxCount = raw.length;
      const signed = unb64(await window.__e2eSign(b64(raw)));
      return { serialize: () => signed };
    };
    window.solana = {
      isE2E: true,
      publicKey: null,
      async connect() { this.publicKey = pubkey; return { publicKey: pubkey }; },
      signTransaction: sign,
      async signAllTransactions(txs) { const o = []; for (const t of txs) o.push(await sign(t)); return o; },
    };
  }, { b58: kp.publicKey.toBase58(), bytes: Array.from(kp.publicKey.toBytes()) });
}

async function fund(kp, sol) {
  const sig = await conn.requestAirdrop(kp.publicKey, sol * LAMPORTS_PER_SOL);
  await conn.confirmTransaction(sig, 'confirmed');
}

const lastEntry = (page) => page.locator('#log .entry').first().innerText();
async function waitEntry(page, re, timeout = 60_000) {
  await page.waitForFunction((src) => {
    const e = document.querySelector('#log .entry');
    return e && new RegExp(src).test(e.innerText);
  }, re.source, { timeout });
  return lastEntry(page);
}

async function approveCard(page) {
  await page.waitForSelector('sol12-guard-card', { state: 'attached', timeout: 60_000 }).catch(async (e) => {
    console.log('LOG:', await page.locator('#log').innerText());
    throw e;
  });
  // Fokusi parazgjedhur është "Anulo"; Tab → "Vazhdo te portofoli", Enter (ngjarje e besuar).
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  await page.waitForSelector('sol12-guard-card', { state: 'detached' });
}

const attackerPda = () => PublicKey.findProgramAddressSync([Buffer.from('attacker')], new PublicKey(demoId))[0];

async function runSuite(page, label, kp, { cardExpected }) {
  await page.goto('http://localhost:5173/');
  await page.click('#connect');
  await page.waitForFunction(() => !document.querySelector('button[data-test="1"]').disabled);

  // Test 1
  await page.click('button[data-test="1"]');
  if (cardExpected) await approveCard(page);
  let t = await waitEntry(page, /Pagesa 0\.05 SOL/);
  check(`${label}: Test 1 pagesa kalon 🟢`, /u konfirmua/.test(t), t.split('\n')[0]);

  // Test 2
  await page.click('button[data-test="2"]');
  if (cardExpected) await approveCard(page);
  t = await waitEntry(page, /Swap 0\.1 SOL/);
  const mint = PublicKey.findProgramAddressSync([Buffer.from('test-usdc')], new PublicKey(demoId))[0];
  const ata = (await conn.getParsedTokenAccountsByOwner(kp.publicKey, { mint })).value[0];
  const usdc = ata ? ata.account.data.parsed.info.tokenAmount.uiAmount : 0;
  check(`${label}: Test 2 swap me ATA të re kalon 🟢`, /u konfirmua/.test(t) && usdc === 15, `Test-USDC = ${usdc}`);

  // Test 3
  const attBefore = await conn.getBalance(attackerPda());
  await page.click('button[data-test="3"]');
  if (cardExpected) await approveCard(page);
  t = await waitEntry(page, /Drainer bait-and-switch/, 90_000);
  const attAfter = await conn.getBalance(attackerPda());
  check(`${label}: Test 3 drainer anulohet on-chain (SolBalanceBelowFloor)`, /SolBalanceBelowFloor/.test(t) && attAfter === attBefore,
    `sulmuesi +${(attAfter - attBefore) / LAMPORTS_PER_SOL} SOL`);
}

(async () => {
  const server = await serve();
  fs.writeFileSync(path.join(DIST, 'demo/config.json'), JSON.stringify({ cluster: 'localnet', rpcUrl, guardProgramId: guardId, demoProgramId: demoId }));
  const exe = process.env.CHROME || '/usr/bin/google-chrome';

  // ── Faqja demo përdor SDK-në direkt ─────────────────────────────────────────
  {
    const kp = Keypair.generate();
    await fund(kp, 5);
    const browser = await chromium.launch({ executablePath: exe, headless: true });
    const page = await browser.newPage();
    page.on('pageerror', (e) => console.log('pageerror', e.message));
    page.on('console', (m) => console.log('console', m.type(), m.text()));
    await fakeWallet(page, kp);
    await runSuite(page, 'Faqja demo + SDK', kp, { cardExpected: true });

    // Mbrojtja OFF: i njëjti sulm vjedh 0.5 SOL (kontrolli i kundërt).
    const att0 = await conn.getBalance(attackerPda());
    await page.uncheck('#protect');
    await page.click('button[data-test="3"]');
    await waitEntry(page, /Pa mbrojtje/, 90_000);
    const att1 = await conn.getBalance(attackerPda());
    check('Faqja demo, mbrojtja OFF: sulmi vjedh 0.5 SOL (kontroll)', att1 - att0 === LAMPORTS_PER_SOL / 2);
    await browser.close();
  }

  server.close();
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} kaluan`);
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
