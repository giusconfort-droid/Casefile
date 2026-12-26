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
| `NODE_ENV` | | Con `production` i cookie sono `Secure`, si considera un proxy davanti all'app e la modalità dimostrativa è disattivata |
| `APP_URL` | host della richiesta | Indirizzo pubblico, usato nei link di ritorno da Stripe |
| `STRIPE_SECRET_KEY` | | Chiave segreta Stripe (`sk_test_...` o `sk_live_...`) |
| `STRIPE_WEBHOOK_SECRET` | | Segreto di firma del webhook (`whsec_...`) |
| `STRIPE_PRICE_PRACTICE` | | ID del prezzo Stripe per il piano Team |
| `STRIPE_PRICE_FIRM` | | ID del prezzo Stripe per il piano Studio |
| `STRIPE_CONNECT_PRICE_ID` | | ID del prezzo ricorrente dell'abbonamento Incassi |
| `STRIPE_CONNECT_WEBHOOK_SECRET` | | Segreto di firma della destinazione *thin* (account collegati) |
| `STRIPE_CONNECT_BILLING_WEBHOOK_SECRET` | | Segreto di firma del webhook dell'abbonamento Incassi |
| `STRIPE_CONNECT_COUNTRY` | `us` | Paese degli account collegati. **Per studi italiani imposta `it`**: non si cambia dopo la creazione |
| `STRIPE_CONNECT_FEE_PERCENT` | `2` | Percentuale di ogni vendita trattenuta da Casefile (valore di esempio) |

## Messa online

`render.yaml` descrive il servizio per [Render](https://render.com): Node 22,
Francoforte, 1 GB di disco per il database. Servono un piano a pagamento per il
servizio e per il disco; il costo è mostrato prima della conferma.

1. In Render scegli New > Blueprint, collega GitHub e seleziona questo
   repository, ramo `main`. Conferma.
2. Quando il servizio è attivo, apri il suo indirizzo `https://....onrender.com`
   e crea uno studio di prova.
3. Aggiungi le variabili `STRIPE_*` nella pagina Environment del servizio,
   prima con chiavi di test, e i webhook con l'indirizzo pubblico. Senza Stripe
   i piani a pagamento e gli incassi risultano "non ancora disponibili".
4. Per un dominio tuo: aggiungilo in Settings > Custom Domains, poi imposta
   `APP_URL` (per esempio `https://app.tuodominio.it`) e aggiorna i webhook.

Da sapere:

- Ogni modifica su `main` viene pubblicata da sola, con una breve interruzione.
- Una sola istanza: SQLite sta su un disco che non si condivide.
- Prima di inserire dati reali di clienti servono informativa privacy,
  condizioni d'uso e accordo sul trattamento dei dati, e un ripristino dei
  backup provato almeno una volta.

## Documenti legali

Informativa, condizioni e accordo sul trattamento dei dati compaiono solo quando
esiste la cartella `legal/`, con quattro file: `versione.txt` (una data, per
esempio `2027-01-15`), `privacy.html`, `condizioni.html` e
`trattamento-dati.html` (solo il contenuto, senza `<html>` né titolo principale).

- Da quel momento i documenti sono nel piè di pagina, chi si registra deve
  accettarli e l'app salva utente, versione e data in `legal_acceptances`.
- Cambiando `versione.txt`, ogni titolare deve accettare la nuova versione al
  primo accesso.
- Se manca un file o resta un campo tra parentesi quadre, l'app non parte: su
  Render resta online la versione precedente.

## Pagamenti (Stripe)

I pagamenti sono attivi solo se tutte e quattro le variabili `STRIPE_*` sono
impostate. Altrimenti l'app funziona in modalità dimostrativa: il cambio di
piano è immediato e gratuito, e la pagina dell'abbonamento lo dice. Con
`NODE_ENV=production` la modalità dimostrativa è disattivata.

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

## Incassi degli studi (Stripe Connect)

Dalla pagina Incassi uno studio crea il proprio account collegato, si registra
su Stripe, aggiunge servizi a prezzo fisso e li vende su una vetrina pubblica
(`/store/<account>`). Il codice, commentato passo per passo, è in
`src/connect.js` e usa l'SDK ufficiale. Se manca una variabile, la pagina dice
quale.

Per configurarlo, prima in modalità di test:

1. Attiva Connect nella dashboard di Stripe e imposta `STRIPE_SECRET_KEY`.
2. Crea un prezzo ricorrente sull'account della piattaforma e mettilo in
   `STRIPE_CONNECT_PRICE_ID`.
3. In Developers > Webhooks aggiungi una destinazione verso
   `<APP_URL>/webhooks/connect/accounts`: eventi da **Your account** (non
   "Connected accounts": da lì non arriva nulla), payload **Thin**, tipi
   `v2.core.account[requirements].updated` e
   `v2.core.account[configuration.<tipo>].capability_status_updated` per
   `merchant` e `customer`.
4. Aggiungi una seconda destinazione verso `<APP_URL>/webhooks/connect/billing`:
   eventi del tuo account, payload normale, tipi `customer.subscription.created`,
   `.updated` e `.deleted`, `invoice.paid`, `payment_method.attached` e
   `.detached`, `customer.updated`, `customer.tax_id.*`, `billing_portal.*`.
5. Attiva il portale clienti nelle impostazioni di Billing.

In locale, con la Stripe CLI, un terminale per ciascun webhook (ognuno stampa
il proprio segreto `whsec_...`):

```bash
stripe listen --events 'v2.core.account[requirements].updated,v2.core.account[configuration.merchant].capability_status_updated,v2.core.account[configuration.customer].capability_status_updated' --forward-to localhost:3000/webhooks/connect/accounts
```

```bash
stripe listen --forward-to localhost:3000/webhooks/connect/billing
```

Come si comporta:

- Lo stato della registrazione è sempre letto da Stripe, mai salvato. Nel
  database ci sono solo l'ID dell'account e lo stato dell'abbonamento.
- La vetrina vende solo quando i pagamenti con carta sono attivi. Il prezzo è
  riletto da Stripe a ogni acquisto.
- Le vendite sono addebiti diretti: il venditore è lo studio.
- L'abbonamento Incassi è registrato ma per ora non sblocca nessuna funzione.
- Le vendite non vengono salvate in Casefile: si vedono nella dashboard Stripe
  dello studio.

## Struttura

- `server.js` avvia l'app; `src/app.js` contiene tutte le rotte.
- `src/db.js` è lo schema, `src/plans.js` limiti e prezzi dei piani,
  `src/stripe.js` le chiamate a Stripe per i piani e il controllo della firma dei
  webhook, `src/connect.js` gli incassi degli studi.
- `src/firmdata.js` esporta ed elimina i dati di uno studio: una nuova tabella con
  `firm_id` va aggiunta lì (un test lo controlla). `src/legal.js` legge i
  documenti legali.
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
- **Documenti, fatture e calendario.** I dati si esportano in CSV e JSON, non si importano.
- **Scalabilità.** Un solo processo e un solo file SQLite; il limite ai
  tentativi di accesso è in memoria.
- Le date usano UTC: "in ritardo" scatta alla mezzanotte UTC.
- I pagamenti sono provati sul servizio reale solo in modalità di test. Non sono
  ancora provati una registrazione completata su Stripe, un pagamento portato a
  termine e i webhook consegnati direttamente da Stripe.
