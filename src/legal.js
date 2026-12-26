// The legal documents: three HTML fragments and a version in one folder.
// While the folder is missing nothing about them shows up in the app.
const fs = require('fs');
const path = require('path');

const DOCS = {
  privacy: 'Informativa sulla privacy',
  condizioni: "Condizioni d'uso",
  'trattamento-dati': 'Accordo sul trattamento dei dati',
};

function loadLegal(dir) {
  if (!dir || !fs.existsSync(dir)) return null;
  const read = (name) => {
    try { return fs.readFileSync(path.join(dir, name), 'utf8').trim(); } catch { throw new Error(`Documenti legali: manca il file ${name} in ${dir}.`); }
  };
  // Half-finished documents must not go online: stop at startup instead.
  const version = read('versione.txt');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(version)) throw new Error('Documenti legali: versione.txt deve contenere una data, per esempio 2027-01-15.');
  const docs = {};
  for (const [slug, title] of Object.entries(DOCS)) {
    const html = read(`${slug}.html`);
    const blank = /\[[^\]]*\]/.exec(html);
    if (!html || blank) throw new Error(`Documenti legali: ${slug}.html ${blank ? `ha un campo da compilare: ${blank[0]}` : 'è vuoto'}.`);
    docs[slug] = { title, html };
  }
  return { version, docs };
}

module.exports = { loadLegal };
