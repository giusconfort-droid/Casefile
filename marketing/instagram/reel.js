// Monta i tre reel (1080x1920, senza audio) dalle schermate vere dell'app, con dati inventati.
// Uso: node marketing/instagram/reel.js   (richiede Playwright con Chromium e ffmpeg con libx264)
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { chromium } = require('playwright');
const { createApp } = require('../../src/app');

const css = `*{box-sizing:border-box;margin:0}body{width:1080px;height:1920px;overflow:hidden;font-family:Inter,system-ui,"Segoe UI",Roboto,Arial,sans-serif}
.f{width:1080px;height:1920px;display:flex;flex-direction:column;align-items:center;padding:230px 80px 0;background:#17202e;color:#fff}
.f.end{background:#7b2d26}.f.text{justify-content:center;align-items:flex-start;padding:0 110px 160px}
h1{font-family:Georgia,serif;font-weight:700;font-size:72px;line-height:1.12;text-align:center;text-wrap:balance;min-height:162px}
.text h1{font-size:124px;line-height:1.05;text-align:left}.text p{font-size:46px;line-height:1.35;margin-top:44px;opacity:.88}
.phone{margin-top:56px;width:740px;height:1290px;border:14px solid #05080d;border-bottom:0;border-radius:64px 64px 0 0;overflow:hidden;background:#f5f2ea}
.phone img{width:100%;display:block}.brand{font-family:Georgia,serif;font-size:52px;font-weight:700;margin-bottom:56px}.brand i{font-style:normal;color:#e0a39a}`;

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'reel-'));
  const out = path.join(__dirname, 'video');
  fs.mkdirSync(out, { recursive: true });
  const server = await new Promise((r) => { const s = createApp({}).listen(0, () => r(s)); });
  const B = `http://localhost:${server.address().port}`;
  const browser = await chromium.launch({ args: ['--lang=it-IT'], env: { ...process.env, LANGUAGE: 'it', LANG: 'it_IT.UTF-8' } });
  const ctx = await browser.newContext({ viewport: { width: 390, height: 680 }, deviceScaleFactor: 2, locale: 'it-IT' });
  const p = await ctx.newPage();
  const day = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
  const shots = {};
  // Porta l'elemento in alto nello schermo e fotografa.
  const snap = async (name, sel) => {
    await p.evaluate((s) => { document.activeElement?.blur(); const e = s && document.querySelector(s); window.scrollTo(0, e ? e.getBoundingClientRect().top + scrollY - 20 : 0); }, sel);
    shots[name] = `data:image/png;base64,${(await p.screenshot()).toString('base64')}`;
  };
  const addClient = async (n) => { await p.goto(`${B}/app/clients`); await p.fill('.inline-form [name=name]', n); };
  const fillMatter = async (c, t, opp, rate) => {
    await p.goto(`${B}/app/matters/new`); await p.selectOption('[name=client_id]', { label: c });
    await p.fill('[name=title]', t); await p.fill('[name=opposing_party]', opp); await p.fill('[name=hourly_rate]', rate);
  };
  const submitMatter = () => p.click('form[action="/app/matters"] button');
  const deadline = async (t, d) => { await p.fill('#deadlines [name=title]', t); await p.fill('#deadlines [name=due_on]', d); };
  const time = async (h, t) => { await p.fill('#time [name=hours]', h); await p.fill('#time [name=description]', t); await p.click('#time .inline-form button'); };

  await p.goto(`${B}/signup`);
  await p.fill('[name=firm]', 'Studio di prova'); await p.fill('[name=name]', 'Elena Moretti');
  await p.fill('[name=email]', 'elena@example.com'); await p.fill('[name=password]', 'una password lunga');
  await p.click('button[type=submit]');

  await addClient('Trasporti Adriatica Srl'); await snap('cliente', '.page-head'); await p.click('.inline-form button');
  await fillMatter('Trasporti Adriatica Srl', 'Trasporti Adriatica c. Castellan', 'Castellan Shipping SpA', '220');
  await snap('pratica', '.page-head'); await submitMatter();
  await deadline('Prima udienza', day(6)); await snap('scadenza', '#deadlines'); await p.click('#deadlines .inline-form button');
  await deadline('Deposito comparsa di risposta', day(-2)); await p.click('#deadlines .inline-form button');
  await snap('scadenze', '#deadlines');
  const matter = p.url().split('#')[0];
  await time('2,5', 'Esame del contratto'); await time('1,25', 'Telefonata con il cliente');
  await snap('ore', '#time');
  await addClient('Nora Bianchi'); await p.click('.inline-form button');
  await fillMatter('Nora Bianchi', 'Successione Bianchi', '', '160'); await submitMatter();
  await time('3', 'Inventario dei beni');
  await p.goto(`${B}/app`); await snap('riepilogo', '.stats');
  await p.goto(`${B}/app/time`); await snap('fatturare', '.page-head');
  await p.goto(`${B}/app/conflicts?q=castellan`); await snap('conflitti', '.page-head');
  await p.goto(matter); await p.click(`form[action$="/bill"] button`); await snap('fatturate', '#time');
  server.close();

  const reels = {
    'reel-1-apri-una-pratica': [
      ['text', 'Come si apre una pratica.', 'Dal cliente alla prima scadenza.', 2.5],
      ['cliente', 'Aggiungi il cliente', 3.5], ['pratica', 'Apri la pratica', 4], ['scadenza', 'Segna la scadenza', 4],
      ['scadenze', 'I ritardi sono in rosso', 4], ['riepilogo', 'E li ritrovi nel riepilogo', 4],
      ['end', 'Gratis per chi lavora da solo.', 'Link&nbsp;in&nbsp;bio.', 3]],
    'reel-2-lunedi-mattina': [
      ['text', 'Tre cose da guardare ogni lunedì.', 'Prima di aprire le email.', 3],
      ['riepilogo', '1. Cosa scade', 5], ['fatturare', '2. Cosa resta da fatturare', 5], ['conflitti', '3. Chi compare già nelle pratiche', 5],
      ['end', 'Provalo con la tua prossima pratica.', 'Link&nbsp;in&nbsp;bio.', 3]],
    'reel-3-fine-mese': [
      ['text', 'Fine mese. Cosa fatturo?', 'Senza cercare tra i fogli.', 3],
      ['fatturare', 'Il totale, pratica per pratica', 5], ['ore', 'Apri la pratica ed esporta le ore', 5], ['fatturate', 'Poi segnale come fatturate', 4.5],
      ['end', 'Il mese è chiuso.', 'Gratis per chi lavora da solo. Link&nbsp;in&nbsp;bio.', 3]],
  };
  const page = await browser.newPage({ viewport: { width: 1080, height: 1920 } });
  const FADE = 0.4;
  for (const [name, scenes] of Object.entries(reels)) {
    const args = []; const filters = []; let offset = 0; let prev = '[0:v]';
    for (const [i, sc] of scenes.entries()) {
      const secs = sc.at(-1);
      const plain = sc[0] === 'text' || sc[0] === 'end';
      await page.setContent(`<style>${css}</style>` + (plain
        ? `<div class="f text ${sc[0]}"><div class="brand"><i>§</i> Casefile</div><h1>${sc[1]}</h1><p>${sc[2]}</p></div>`
        : `<div class="f"><h1>${sc[1]}</h1><div class="phone"><img src="${shots[sc[0]]}"></div></div>`));
      const file = path.join(tmp, `${name}-${i}.png`);
      await page.screenshot({ path: file });
      args.push('-loop', '1', '-framerate', '30', '-t', String(secs + FADE), '-i', file);
      if (i) { filters.push(`${prev}[${i}:v]xfade=transition=fade:duration=${FADE}:offset=${offset.toFixed(2)}[v${i}]`); prev = `[v${i}]`; }
      offset += secs;
    }
    filters.push(`${prev}format=yuv420p[out]`);
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', ...args, '-filter_complex', filters.join(';'), '-map', '[out]', '-c:v', 'libx264', '-crf', '20', '-movflags', '+faststart', path.join(out, `${name}.mp4`)], { stdio: 'inherit' });
    await page.setContent(''); console.log(`${name}.mp4 ${offset}s`);
  }
  await browser.close();
  fs.rmSync(tmp, { recursive: true, force: true });
})().catch((e) => { console.error(e); process.exit(1); });
