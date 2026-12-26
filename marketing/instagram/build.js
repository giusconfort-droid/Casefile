// Genera le immagini della campagna Instagram in marketing/instagram/immagini.
// Uso: node marketing/instagram/build.js   (richiede Playwright con Chromium)
const path = require('path');
const { chromium } = require('playwright');

const css = `
*{box-sizing:border-box;margin:0}
body{font-family:Inter,system-ui,-apple-system,"Segoe UI",Roboto,Arial,sans-serif;-webkit-font-smoothing:antialiased}
.c{width:1080px;display:flex;flex-direction:column;padding:96px 88px 80px;position:relative;overflow:hidden}
.post{height:1350px}.story{height:1920px;padding:300px 88px 300px}
.paper{background:#f5f2ea;color:#1b2330}.navy{background:#17202e;color:#e3e7ee}.red{background:#7b2d26;color:#f8e9e6}
h1{font-family:"Iowan Old Style",Palatino,Georgia,serif;font-weight:700;font-size:112px;line-height:1.04;letter-spacing:-1px}
.navy h1,.red h1{color:#fff}
.eyebrow{font-size:30px;font-weight:700;letter-spacing:5px;text-transform:uppercase;margin-bottom:36px;color:#7b2d26}
.navy .eyebrow{color:#e0a39a}.red .eyebrow{color:#f3c9c3}
.sub{font-size:44px;line-height:1.3;margin-top:40px;opacity:.86;max-width:820px}
.grow{display:none}
.c>:first-child{margin-top:auto}
.foot{display:flex;justify-content:space-between;align-items:baseline;font-size:30px;border-top:3px solid currentColor;padding-top:28px;margin-top:auto}
.foot b{font-family:Georgia,serif;font-size:44px}.foot b i{font-style:normal;color:#7b2d26}
.navy .foot b i,.red .foot b i{color:#e0a39a}.navy .foot,.red .foot{border-color:rgba(255,255,255,.35)}
.strike p{font-family:Georgia,serif;font-weight:700;font-size:84px;line-height:1.25;color:#8b8676;text-decoration:line-through;text-decoration-thickness:6px;text-decoration-color:#7b2d26}
.strike .keep{color:#7b2d26;text-decoration:none;margin-top:56px;font-size:104px}
.card{background:#fffdf8;border:2px solid #ddd6c6;border-radius:20px;padding:20px 44px;margin-top:64px;color:#1b2330;box-shadow:0 30px 60px -30px rgba(23,32,46,.45)}
.row{display:flex;align-items:center;gap:32px;padding:30px 0;border-bottom:2px solid #ddd6c6;font-size:40px}
.row:last-child{border-bottom:0}.row em{font-style:normal;flex:0 0 150px;font-variant-numeric:tabular-nums}
.row span{flex:1}.late{color:#a3261d;font-weight:700}
.tag{font-style:normal;font-size:28px;font-weight:700;background:#f6d9d5;color:#8c1f17;padding:6px 22px;border-radius:999px}
.tag.ok{background:#dcebe2;color:#1f5237}
.big{font-family:Georgia,serif;font-weight:700;font-size:230px;line-height:1;color:#fff;margin-top:72px;white-space:nowrap}
.cap{font-size:44px;margin-top:20px}.fine{font-size:26px;opacity:.7;margin-top:20px}
.search{display:flex;align-items:center;gap:24px;background:#fff;color:#1b2330;border-radius:16px;padding:30px 36px;font-size:42px;margin-top:64px}
.search svg{width:48px;height:48px;fill:none;stroke:#7b2d26;stroke-width:2.4;stroke-linecap:round}
.hit{background:#232f42;border-left:8px solid #e0a39a;border-radius:0 16px 16px 0;padding:30px 36px;margin-top:24px;font-size:36px;line-height:1.35}
.hit b{display:block;color:#fff;font-size:40px}
.plans{display:grid;grid-template-columns:repeat(3,1fr);gap:20px;margin-top:64px}
.plan{background:#fffdf8;border:2px solid #ddd6c6;border-radius:18px;padding:36px 24px;font-size:28px;line-height:1.35}
.plan.on{border:5px solid #1b2330}.plan b{display:block;font-family:Georgia,serif;font-size:40px}
.plan strong{display:block;font-family:Georgia,serif;font-size:64px;margin:12px 0 16px;white-space:nowrap}
.pill{display:inline-block;background:#fff;color:#17202e;font-weight:700;font-size:48px;padding:30px 60px;border-radius:14px;margin-top:64px;align-self:flex-start}
.space{flex:1;min-height:420px}
.list{margin-top:56px;font-size:44px;line-height:1.3}
.list p{display:flex;gap:32px;padding:26px 0;border-top:2px solid rgba(120,110,90,.35)}
.list b{font-family:Georgia,serif;font-size:56px;line-height:1;flex:0 0 52px;color:#7b2d26}
.navy .list b,.red .list b{color:#e0a39a}
.qa{margin-top:44px;font-size:38px;line-height:1.35}.qa b{display:block;font-size:42px;margin-top:36px}
.num{font-family:Georgia,serif;font-weight:700;font-size:200px;line-height:1;color:#7b2d26;margin-bottom:28px}
.navy .num,.red .num{color:#e0a39a}
`;
const foot = '<div class="foot"><b><i>§</i> Casefile</b><span>Il gestionale per i piccoli studi legali</span></div>';
const wrap = (kind, tone, inner) => `<div class="c ${kind} ${tone}">${inner}${kind === 'post' ? foot : ''}</div>`;
const lens = '<svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="6"/><path d="M20 20l-4.5-4.5"/></svg>';

const pieces = {
  'post-1-lancio': wrap('post', 'navy', `<p class="eyebrow">Novità</p><h1>Pratiche, scadenze e ore. In un unico posto.</h1><p class="sub">Il gestionale per avvocati e piccoli studi. Gratis per chi lavora da solo.</p><div class="grow"></div>`),
  'post-2-problema': wrap('post', 'paper', `<div class="strike"><p>Excel per le pratiche.</p><p>L'agenda per le udienze.</p><p>I post-it per le ore.</p><p class="keep">Oppure un posto solo.</p></div><div class="grow"></div>`),
  'post-3-scadenze': wrap('post', 'paper', `<p class="eyebrow">Scadenze</p><h1>Cosa scade questa settimana?</h1><div class="card"><div class="row"><em class="late">24 dic</em><span>Deposito comparsa di risposta</span><i class="tag">In ritardo</i></div><div class="row"><em>9 gen</em><span>Termine per le memorie</span></div><div class="row"><em>14 gen</em><span>Prima udienza</span></div></div><div class="grow"></div>`),
  'post-4-ore': wrap('post', 'red', `<p class="eyebrow">Ore</p><h1>Sai quanto hai ancora da fatturare?</h1><p class="big">2.480 €</p><p class="cap">di ore lavorate e non ancora fatturate.</p><p class="fine">Cifra di esempio. Casefile ti mostra la tua, pratica per pratica.</p><div class="grow"></div>`),
  'post-5-conflitti': wrap('post', 'navy', `<p class="eyebrow">Verifica conflitti</p><h1>Prima di accettare un incarico, cerca il nome.</h1><div class="search">${lens}<span>Castellan Shipping</span></div><div class="hit"><b>Controparte in 2026-0001</b>Trasporti Adriatica c. Castellan Shipping</div><div class="grow"></div>`),
  'post-6-prezzi': wrap('post', 'paper', `<p class="eyebrow">Prezzi</p><h1>Gratis per chi lavora da solo.</h1><div class="plans"><div class="plan"><b>Solo</b><strong>Gratis</strong>1 utente<br>5 pratiche aperte</div><div class="plan on"><b>Team</b><strong>29 €</strong>a utente al mese<br>fino a 10 utenti</div><div class="plan"><b>Studio</b><strong>59 €</strong>a utente al mese<br>utenti illimitati</div></div><div class="grow"></div>`),
  'post-7-come-funziona-1': wrap('post', 'navy', `<p class="eyebrow">Come funziona</p><h1>Dal primo cliente alle ore da fatturare, in tre passi.</h1><p class="sub">Scorri →</p>`),
  'post-7-come-funziona-2': wrap('post', 'paper', `<p class="num">1</p><h1>Crea lo studio.</h1><p class="sub">Nome dello studio, email e password. Si usa dal browser, senza installare nulla.</p>`),
  'post-7-come-funziona-3': wrap('post', 'paper', `<p class="num">2</p><h1>Apri le pratiche.</h1><p class="sub">Cliente, controparte, tariffa oraria. Poi le scadenze, con il nome di chi se ne occupa.</p>`),
  'post-7-come-funziona-4': wrap('post', 'paper', `<p class="num">3</p><h1>Registra le ore.</h1><p class="sub">Le segni mentre lavori. A fine mese esporti quelle da fatturare, pratica per pratica.</p>`),
  'post-7-come-funziona-5': wrap('post', 'red', `<p class="eyebrow">Tocca a te</p><h1>Provalo con la tua prossima pratica.</h1><p class="sub">Gratis per chi lavora da solo. Link&nbsp;in&nbsp;bio.</p>`),
  'post-8-fine-mese': wrap('post', 'paper', `<p class="eyebrow">Consiglio</p><h1>Chiudere il mese senza rincorrere le ore.</h1><div class="list"><p><b>1</b><span>Segna le ore il giorno stesso, non a memoria a fine mese.</span></p><p><b>2</b><span>Scrivi cosa hai fatto, non solo quanto.</span></p><p><b>3</b><span>Rivedi una pratica per volta, poi fattura.</span></p></div>`),
  'post-9-domande': wrap('post', 'navy', `<p class="eyebrow">Domande e risposte</p><h1>Ce lo chiederete.</h1><div class="qa"><b>Il piano Solo è davvero gratis?</b>Sì, senza carta e senza scadenza.<b>Devo installare qualcosa?</b>No, si apre dal browser.<b>Se disdico perdo i dati?</b>No. Lo studio torna al piano Solo.</div>`),
  'post-10-tre-cose': wrap('post', 'paper', `<p class="eyebrow">In breve</p><h1>Tre cose che sai appena entri.</h1><div class="list"><p><b>1</b><span>Cosa scade e cosa è in ritardo.</span></p><p><b>2</b><span>Quanto hai lavorato e non ancora fatturato.</span></p><p><b>3</b><span>Se un nome compare già nelle tue pratiche.</span></p></div>`),
  'post-11-dicci': wrap('post', 'navy', `<p class="eyebrow">Dietro le quinte</p><h1>Cosa manca al tuo gestionale?</h1><p class="sub">Stiamo decidendo cosa costruire dopo. Scrivilo nei commenti: li leggiamo tutti.</p>`),
  'post-12-invito': wrap('post', 'red', `<p class="eyebrow">Gratis per chi lavora da solo</p><h1>Il prossimo incarico, aprilo qui.</h1><p class="sub">Un utente, cinque pratiche aperte, nessuna carta. Link&nbsp;in&nbsp;bio.</p>`),
  'storia-1-lancio': wrap('story', 'navy', `<p class="eyebrow">Novità</p><h1>Il tuo studio, in ordine.</h1><p class="sub">Pratiche, scadenze e ore da fatturare in un unico posto.</p><div class="grow"></div>${foot}`),
  'storia-2-sondaggio': wrap('story', 'paper', `<p class="eyebrow">Domanda per colleghi</p><h1>Dove tieni le scadenze dello studio?</h1><div class="space"></div>${foot}`),
  'storia-3-invito': wrap('story', 'red', `<p class="eyebrow">Gratis per chi lavora da solo</p><h1>Provalo con la tua prossima pratica.</h1><span class="pill">Link in bio</span><div class="grow"></div>${foot}`),
};

(async () => {
  const out = path.join(__dirname, 'immagini');
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1080, height: 1920 } });
  for (const [name, html] of Object.entries(pieces)) {
    await page.setContent(`<style>${css}</style>${html}`);
    const el = page.locator('.c');
    const box = await el.boundingBox();
    const overflow = await el.evaluate((n) => n.scrollHeight > n.clientHeight + 1 || n.scrollWidth > n.clientWidth + 1);
    await el.screenshot({ path: path.join(out, `${name}.png`) });
    console.log(`${name}.png ${box.width}x${box.height}${overflow ? '  ATTENZIONE: il testo esce dal riquadro' : ''}`);
  }
  await browser.close();
})();
