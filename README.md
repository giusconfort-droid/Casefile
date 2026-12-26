# Casefile

Gestionale per piccoli studi legali: clienti, pratiche, scadenze, registrazione
delle ore, verifica conflitti, utenti dello studio e piani in abbonamento. Ogni
studio che si registra è separato dagli altri e vede solo i propri dati.
L'interfaccia è in italiano.

## Avvio

Serve Node 22.5 o successivo (usa `node:sqlite`, già incluso in Node).

```bash
npm install
```

```bash
npm start
```

Poi apri http://localhost:3000 e crea uno studio.

```bash
npm test
```

## Configurazione

| Variabile | Predefinito | A cosa serve |
| --- | --- | --- |
| `PORT` | `3000` | Porta di ascolto |
| `DATABASE_PATH` | `data/casefile.db` | File SQLite |
| `CURRENCY` | `EUR` | Codice ISO della valuta per tariffe e importi |
| `NODE_ENV` | | Con `production` i cookie sono `Secure` e si considera un proxy davanti all'app |
| `APP_URL` | host della richiesta | Indirizzo pubblico, usato nei link di ritorno da Stripe |
| `STRIPE_SECRET_KEY` | | Chiave segreta Stripe (`sk_test_...` o `sk_live_...`) |
| `STRIPE_WEBHOOK_SECRET` | | Segreto di firma del webhook (`whsec_...`) |
| `STRIPE_PRICE_PRACTICE` | | ID del prezzo Stripe per il piano Team |
| `STRIPE_PRICE_FIRM` | | ID del prezzo Stripe per il piano Studio |

## Pagamenti (Stripe)

I pagamenti sono attivi solo se tutte e quattro le variabili `STRIPE_*` sono
impostate. Altrimenti l'app funziona in modalità dimostrativa: il cambio di
piano è immediato e gratuito, e la pagina dell'abbonamento lo dice.

Nella dashboard di Stripe, prima in modalità di test:

1. Crea due prodotti, Team e Studio, ciascuno con un prezzo ricorrente mensile
   per unità (un'unità è un utente). Copia i due ID dei prezzi. Gli importi
   mostrati dall'app vengono da `src/plans.js`: tienili allineati.
2. Aggiungi un endpoint webhook su `<APP_URL>/webhooks/stripe` per
   `checkout.session.completed`, `customer.subscription.created`,
   `customer.subscription.updated` e `customer.subscription.deleted`. Copia il
   segreto di firma.
3. Nelle impostazioni del portale clienti, consenti il passaggio tra i due
   prezzi e la disdetta.

Come si comporta:

- Uno studio sul piano Solo si abbona con Stripe Checkout. Il piano cambia
  quando Stripe conferma il pagamento, al ritorno dal checkout o via webhook.
- Con un abbonamento attivo, "Gestisci abbonamento" apre il portale di Stripe
  per cambiare piano, aggiornare la carta, scaricare le fatture o disdire.
- La quantità dell'abbonamento segue il numero di utenti attivi.
- Un pagamento fallito mostra un avviso; quando Stripe rinuncia o
  l'abbonamento viene disdetto, lo studio torna al piano Solo. I dati
  esistenti restano, ma i limiti di Solo valgono per tutto ciò che è nuovo.

## Struttura

- `server.js` avvia l'app; `src/app.js` contiene tutte le rotte.
- `src/db.js` è lo schema, `src/plans.js` limiti e prezzi dei piani,
  `src/stripe.js` le chiamate a Stripe e il controllo della firma dei webhook.
- `views/` sono i modelli EJS, `public/style.css` l'unico foglio di stile. Non
  c'è JavaScript nel browser.
- I valori salvati nel database (stati `open`/`pending`/`closed`, ruoli
  `owner`/`member`, piani `solo`/`practice`/`firm`) restano in inglese; in
  pagina compaiono tradotti.

## Marketing

`marketing/instagram/campagna.md` è il piano della campagna Instagram di lancio;
le immagini sono in `marketing/instagram/immagini/` e si rigenerano con
`node marketing/instagram/build.js` (serve Playwright con Chromium). I reel sono in
`marketing/instagram/video/` e si rigenerano con `node marketing/instagram/reel.js`
(serve anche ffmpeg).

## Non ancora fatto

- **Email.** Niente recupero password, inviti o promemoria delle scadenze. Il
  titolare imposta a mano la password iniziale di un collaboratore.
- **Documenti, fatture e calendario.** Le ore da fatturare si esportano solo in CSV.
- **Scalabilità.** Un solo processo e un solo file SQLite; il limite ai
  tentativi di accesso è in memoria.
- Le date usano UTC: "in ritardo" scatta alla mezzanotte UTC.
- I pagamenti sono verificati solo con un sostituto di Stripe nei test, non
  ancora con il servizio reale.
