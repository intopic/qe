// E2E: faqja demo + Chrome Extension mbi një validator lokal (solana-test-validator) me portofol të simuluar.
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
  // Me extension, signAllTransactions kalon edhe tx-in "arm" përmes rojës: një kartë e dytë.
  if (label === 'Extension') await approveCard(page);
  t = await waitEntry(page, /Drainer bait-and-switch/, 90_000);
  const attAfter = await conn.getBalance(attackerPda());
  check(`${label}: Test 3 drainer anulohet on-chain (SolBalanceBelowFloor)`, /SolBalanceBelowFloor/.test(t) && attAfter === attBefore,
    `sulmuesi +${(attAfter - attBefore) / LAMPORTS_PER_SOL} SOL`);
}

(async () => {
  const server = await serve();
  fs.writeFileSync(path.join(DIST, 'demo/config.json'), JSON.stringify({ cluster: 'localnet', rpcUrl, guardProgramId: guardId, demoProgramId: demoId }));
  const exe = process.env.CHROME || '/usr/bin/google-chrome';

  // ── A: faqja demo përdor vetë SDK-në (pa extension) ────────────────────────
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

  // ── B: Chrome Extension ndërhyn mbi window.solana ─────────────────────────
  {
    const kp = Keypair.generate();
    await fund(kp, 5);
    const extDir = path.join(DIST, 'extension');
    const userData = fs.mkdtempSync('/tmp/sol12-chrome-');
    const ctx = await chromium.launchPersistentContext(userData, {
      executablePath: exe,
      headless: true,
      args: [`--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`],
    });
    // ID e extension-it të pa-paketuar = sha256(path) → a..p
    const id = [...crypto.createHash('sha256').update(extDir).digest('hex').slice(0, 32)]
      .map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('');
    const opt = await ctx.newPage();
    await opt.goto(`chrome-extension://${id}/options.html`);
    await opt.evaluate(([rpc, g]) => chrome.storage.local.set({ settings: {
      enabled: true, slippageBps: 50, defaultNetwork: 'localnet',
      networks: { localnet: { rpcUrl: rpc, guardProgramId: g } },
    } }), [rpcUrl, guardId]);
    await opt.close();
    const page = await ctx.newPage();
    page.on('pageerror', (e) => console.log('pageerror', e.message));
    await fakeWallet(page, kp);
    const { SystemProgram, TransactionMessage } = require('@solana/web3.js');
    await page.exposeFunction('__e2eAssign', async (user) => {
      const { blockhash } = await conn.getLatestBlockhash();
      const owner = new PublicKey(user);
      const msg = new TransactionMessage({ payerKey: owner, recentBlockhash: blockhash,
        instructions: [SystemProgram.assign({ accountPubkey: owner, programId: Keypair.generate().publicKey })] }).compileToV0Message();
      return Buffer.from(new VersionedTransaction(msg).serialize()).toString('base64');
    });
    await page.goto('http://localhost:5173/');
    const active = await page.evaluate(() => !!window.__SOL12_GUARD_EXTENSION__);
    check('Extension: injektohet në faqe (MAIN world)', active);
    await runSuite(page, 'Extension', kp, { cardExpected: true });

    // PAINS 🔴 përmes extension-it: Assign mbi llogarinë e përdoruesit nuk arrin kurrë te portofoli.
    const before = await page.evaluate(() => window.__e2eSignCount || 0);
    const pending = page.evaluate(async () => {
      const { publicKey } = await window.solana.connect();
      // Ndërtojmë një tx v0 me bajtë të papërpunuar (faqja s'ka web3): SystemProgram::Assign(user → program i rremë).
      return window.__e2eAssign(publicKey.toBase58()).then((b64) => {
        const raw = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
        return window.solana.signTransaction({ version: 0, message: {}, serialize: () => raw }).then(() => 'signed', (e) => e.message);
      });
    }).catch((e) => e.message);
    await page.waitForSelector('sol12-guard-card', { state: 'attached', timeout: 60_000 });
    await page.keyboard.press('Enter'); // e vetmja zgjedhje te 🔴 është "Mbyll"
    const outcome = await pending;
    const after = await page.evaluate(() => window.__e2eSignCount || 0);
    check('Extension: Assign 🔴 bllokohet para portofolit', /u bllokua \(PAINS-1\)/.test(outcome) && after === before, outcome);

    // Enter pa Tab = "Anulo" (fokusi parazgjedhur): një transferim i sigurt refuzohet, portofoli s'thirret.
    await page.exposeFunction('__e2eTransfer', async (user) => {
      const { blockhash } = await conn.getLatestBlockhash();
      const owner = new PublicKey(user);
      const msg = new TransactionMessage({ payerKey: owner, recentBlockhash: blockhash,
        instructions: [SystemProgram.transfer({ fromPubkey: owner, toPubkey: Keypair.generate().publicKey, lamports: 1_000_000 })] }).compileToV0Message();
      return Buffer.from(new VersionedTransaction(msg).serialize()).toString('base64');
    });
    await page.evaluate(() => {
      window.__cards = 0;
      new MutationObserver((ms) => ms.forEach((m) => m.addedNodes.forEach((n) => n.nodeName === 'SOL12-GUARD-CARD' && window.__cards++)))
        .observe(document.documentElement, { childList: true });
    });
    const sign0 = await page.evaluate(() => window.__e2eSignCount || 0);
    const cancelP = page.evaluate(async () => {
      const raw = Uint8Array.from(atob(await window.__e2eTransfer(window.solana.publicKey.toBase58())), (c) => c.charCodeAt(0));
      return window.solana.signTransaction({ version: 0, message: {}, serialize: () => raw }).then(() => 'signed', (e) => e.message);
    });
    await page.waitForSelector('sol12-guard-card', { state: 'attached', timeout: 60_000 });
    await page.keyboard.press('Enter');
    const cancelOut = await cancelP;
    check('Extension: Enter parazgjedhur = Anulo', /anulua/.test(cancelOut) && (await page.evaluate(() => window.__e2eSignCount || 0)) === sign0, cancelOut);

    // Dy thirrje paralele → kartat dalin një nga një (radhë), jo njëkohësisht.
    const par = page.evaluate(async () => {
      const mk = async () => {
        const raw = Uint8Array.from(atob(await window.__e2eTransfer(window.solana.publicKey.toBase58())), (c) => c.charCodeAt(0));
        return window.solana.signTransaction({ version: 0, message: {}, serialize: () => raw });
      };
      return Promise.all([mk(), mk()]).then(() => 'ok', (e) => e.message);
    });
    let maxConcurrent = 0;
    for (let i = 0; i < 2; i++) {
      await page.waitForSelector('sol12-guard-card', { state: 'attached', timeout: 60_000 });
      maxConcurrent = Math.max(maxConcurrent, await page.locator('sol12-guard-card').count());
      await approveCard(page);
    }
    check('Extension: thirrjet paralele radhiten (1 kartë në një kohë)', (await par) === 'ok' && maxConcurrent === 1, `maks. ${maxConcurrent} kartë`);

    // Wallet Standard si Phantom: signTransaction i standardit thërret brenda window.solana → vetëm 1 kartë.
    const cards0 = await page.evaluate(() => window.__cards);
    const sign1 = await page.evaluate(() => window.__e2eSignCount || 0);
    const ws = page.evaluate(async () => {
      const pkBytes = window.solana.publicKey.toBytes();
      const wallet = {
        version: '1.0.0', name: 'E2E Wallet', icon: 'data:image/svg+xml,', chains: ['solana:localnet'], accounts: [],
        features: {
          'solana:signTransaction': {
            version: '1.0.0',
            async signTransaction(...inputs) {
              const out = [];
              for (const i of inputs) {
                const signed = await window.solana.signTransaction({ version: 0, message: {}, serialize: () => i.transaction });
                out.push({ signedTransaction: signed.serialize() });
              }
              return out;
            },
          },
        },
      };
      const seen = [];
      window.addEventListener('wallet-standard:register-wallet', (e) => e.detail({ register: (...w) => seen.push(...w) }));
      window.dispatchEvent(new CustomEvent('wallet-standard:register-wallet', { detail: ({ register }) => register(wallet) }));
      const w = seen[0];
      const raw = Uint8Array.from(atob(await window.__e2eTransfer(window.solana.publicKey.toBase58())), (c) => c.charCodeAt(0));
      const [res] = await w.features['solana:signTransaction'].signTransaction({ account: { publicKey: pkBytes }, transaction: raw, chain: 'solana:localnet' });
      return res.signedTransaction.length;
    });
    await approveCard(page);
    const wsLen = await ws.catch((e) => e.message);
    const cards1 = await page.evaluate(() => window.__cards);
    const sign2 = await page.evaluate(() => window.__e2eSignCount || 0);
    check('Extension: Wallet Standard → window.solana tregon vetëm 1 kartë (dedupe)', typeof wsLen === 'number' && cards1 - cards0 === 1 && sign2 - sign1 === 1,
      `karta: ${cards1 - cards0}, nënshkrime: ${sign2 - sign1}`);
    await ctx.close();
  }

  server.close();
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} kaluan`);
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
