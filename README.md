# Spaccabolla — canale pronostici stile Telegram

Web app per sostituire il canale Telegram, con **aspetto e funzioni da canale di
messaggistica** (tema scuro, lista chat su desktop, bolle messaggio, reazioni,
messaggi fissati, contatore visualizzazioni, ricerca nel canale, foto nei post) ma **senza loghi o marchi
di Telegram**. Per entrare i follower devono **inserire la propria email** e una password:
si **registrano gratis** e vedono il canale con i pronostici **solo dopo l'approvazione di
Spacca**. Spacca (admin) pubblica i pronostici dal composer rapido in fondo al canale o dal
modulo completo, li modifica, li segna vinti/persi/rimborsati, li fissa in alto e approva o
rifiuta gli utenti. Pensata per girare su un sottodominio, es. **app.spaccabolla.it**, senza
toccare il sito principale.

Interfaccia in italiano, con avviso 18+ e gioco responsabile. Nessun link di affiliazione
a bookmaker, nessuna promessa di vincita.

## Stack

- **Node.js ≥ 22.5**, nessuna dipendenza npm da installare.
- **Database** (`db.js`, stesso codice applicativo su entrambi):
  - con `DATABASE_URL` impostata: **Postgres su Neon** (piano gratuito) tramite la sua
    **API HTTP serverless** (`fetch`, nessuna libreria): è la modalità per **Render free**,
    dove il filesystem è effimero e non c'è disco persistente;
  - senza `DATABASE_URL`: **SQLite** integrato in Node (`node:sqlite`) per sviluppo e test
    in locale, un solo file database.
- Pagine renderizzate dal server, CSS leggero, ottimizzato per telefono.
- Password con hash **scrypt**, sessioni con cookie `HttpOnly`, protezione **CSRF** sui form,
  blocco temporaneo dopo 8 login falliti, header di sicurezza.
- Le foto sono salvate nel database (BLOB su SQLite, `BYTEA` su Postgres), quindi su Neon
  sopravvivono a riavvii e redeploy di Render.

## Avvio in locale

```bash
cd spaccabolla-app
cp .env.example .env        # poi modifica .env con email e password admin vere
node server.js              # oppure: npm start
```

Apri http://localhost:3000 — accedi come admin con `ADMIN_EMAIL` / `ADMIN_PASSWORD`,
pubblica il primo pronostico da **+ Nuovo pronostico**, e approva gli utenti da **Utenti**.

Test automatico (database temporaneo, dati di prova eliminati a fine test):

```bash
npm test
```

## Variabili d'ambiente

| Variabile | Significato |
|---|---|
| `PORT` / `HOST` | Porta e interfaccia di ascolto (default `3000` / `0.0.0.0`) |
| `DATABASE_URL` | Connection string Neon Postgres: se impostata, l'app usa Neon (produzione su Render) |
| `DATABASE_PATH` | Percorso del file SQLite locale (default `./data/spaccabolla.db`), ignorato con `DATABASE_URL` |
| `ADMIN_NAME` | Nome mostrato dell'admin (default `Spacca`) |
| `ADMIN_EMAIL` | Email dell'account admin, creato al primo avvio |
| `ADMIN_PASSWORD` | Password admin al primo avvio. **Mai nel codice**, solo nell'ambiente |
| `ADMIN_PASSWORD_RESET` | `1` una sola volta per reimpostare la password admin da `ADMIN_PASSWORD`, poi rimuoverla |
| `COOKIE_SECURE` | `1` quando il sito è dietro HTTPS (obbligatorio in produzione) |
| `TRUST_PROXY` | `1` dietro reverse proxy fidato (Caddy/Nginx/PaaS) |
| `SESSION_DAYS` | Durata sessione in giorni (default 30) |

Dopo il primo avvio puoi rimuovere `ADMIN_PASSWORD` dall'ambiente: l'account resta nel database.

## Come funziona per gli utenti

1. Il follower si registra **inserendo la sua email** (obbligatoria: è l'identificativo di
   accesso) e una password, con conferma 18+; nome/nickname facoltativo → stato **in attesa**.
2. Finché è in attesa **non vede il canale né nessun pronostico** e non può reagire.
3. Spacca entra in **Utenti**, vede chi si è registrato (email, data e ultimo accesso) e clicca **Approva** o **Rifiuta**.
4. L'utente approvato accede con **email + password** ed entra nel **canale**: header con
   avatar con il **logo Spaccabolla** (usato anche come favicon e icona per la schermata
   Home del telefono; file in `public/logo.jpg`, `public/favicon.ico`,
   `public/apple-touch-icon.png`), nome e numero di iscritti approvati; feed cronologico
   dove ogni pronostico è una
   **bolla messaggio** con orario, **contatore visualizzazioni** (👁, una per iscritto approvato),
   **reazioni emoji** (🔥 ❤️ 👍 👎, si attivano/disattivano con un tocco).
   **Non ci sono commenti**: come in un canale Telegram senza gruppo di discussione,
   gli iscritti possono leggere e reagire, ma non scrivere commenti.
   In alto: **messaggi fissati** e **ricerca nel canale** (partita, pronostico, analisi).
   Nel canale **non vengono mostrate statistiche** (niente conteggi vinti/persi/in attesa,
   percentuale di successo, quota media o bilancio) né filtri per esito.

Spacca pubblica dal **composer rapido** in fondo al canale (partita, pronostico, quota, analisi)
oppure da **Gestione pronostici** con il modulo completo: partita, competizione, data/ora, tipo
(singola, multipla, scalata, marcatore, risultato esatto), pronostico, quota, stake in unità,
analisi, stato, risultato finale e **fissaggio in alto** (📌). Dalla lista può segnare
vinto/perso e fissare/sfissare con un clic.

**Foto nei post (come su Telegram):** dal composer (**📷 Allega foto**) o dal modulo completo
Spacca può allegare una foto dal telefono a ogni pronostico. Appena scelta la foto si apre il
**ritaglio stile Telegram**: trascina per spostare, pizzica con due dita o usa lo slider per
lo **zoom**, scegli il formato (**Libero** — riquadro ridimensionabile dall'angolo —, **1:1**,
**4:5**, **16:9**) e conferma con **✓ Ritaglia**; in alternativa **Usa originale**. La foto
ritagliata (convertita in JPG, lato lungo max 1920 px) è quella che viene caricata e mostrata
in cima alla bolla messaggio, sopra il testo, con **anteprima** prima di pubblicare e pulsanti
**✂️ Ritaglia** / **🗑 Rimuovi foto** per rifarla. Il ritaglio avviene nel browser (canvas,
nessuna libreria esterna, orientamento EXIF del telefono rispettato); le GIF non si ritagliano
e vengono pubblicate com'è. Formati accettati **JPG, PNG, WebP, GIF**, massimo **5 MB** per la
foto caricata; il tipo viene verificato dai byte reali del file (non dall'estensione). La foto
è salvata nel database (backup insieme al resto) e la vedono **solo gli iscritti approvati**.
In modifica può sostituirla o rimuoverla.

> Nota v1: non c'è ancora l'invio email (niente "password dimenticata" automatica né notifica
> di approvazione). Se un follower perde la password, per ora va gestito a mano.
> L'aggiunta email (SMTP/Resend) è il primo miglioramento consigliato.

## Metterla online gratis: Render free + Neon free (consigliata)

Sul piano gratuito di Render il filesystem è **effimero** (si azzera a ogni deploy/riavvio)
e **non c'è disco persistente**: un database SQLite lì dentro perderebbe utenti e pronostici.
Per questo i dati stanno su **Neon Postgres gratuito**, fuori da Render: l'app ci parla via
HTTPS con l'API HTTP di Neon, senza librerie. Utenti, pronostici, foto, reazioni e sessioni
restano salvati anche quando Render si riavvia.

**Avvertenza piano gratuito Render:** il servizio si **addormenta dopo ~15 minuti** senza
visite e la prima apertura successiva può richiedere **circa un minuto** per ripartire
(750 ore gratuite al mese). È il compromesso accettato per partire a costo zero; con un
piano a pagamento il servizio resta sempre sveglio.

### 1. Database gratuito su Neon

1. Crea un account su [neon.tech](https://neon.tech) (piano Free) e un nuovo progetto,
   scegliendo una regione europea (es. Frankfurt / `eu-central-1`) per stare vicino a Render.
2. Nella dashboard del progetto clicca **Connect** e copia la **connection string**
   (`postgresql://utente:password@ep-....aws.neon.tech/neondb?sslmode=require`).
   Va bene anche quella con `-pooler` nell'host: l'app la gestisce.
3. Non serve creare tabelle a mano: al primo avvio l'app crea schema e indici da sola.

### 2. Web Service gratuito su Render

Il repository contiene già **`render.yaml`** (blueprint: servizio `spaccabolla`, piano free,
regione Frankfurt, health check `/salute`, `COOKIE_SECURE=1`, `TRUST_PROXY=1`).

1. Su [render.com](https://render.com) → **New → Blueprint**, collega il repository Git
   di questa cartella: Render legge `render.yaml` e propone il servizio `spaccabolla`.
   In alternativa **New → Web Service** manuale: runtime Node, build `node --version`,
   start `npm start`, piano **Free**.
2. Quando Render chiede le variabili con `sync: false`, inserisci nella dashboard
   (mai nel codice o nel repository):
   - `DATABASE_URL` = connection string Neon copiata sopra;
   - `ADMIN_EMAIL` = la tua email da amministratore;
   - `ADMIN_PASSWORD` = una password lunga e unica (serve solo al primo avvio).
3. Deploy: l'app si lega a `0.0.0.0:$PORT` (la porta la assegna Render) e risponde su
   `https://spaccabolla.onrender.com` (o il nome disponibile). Accedi con
   `ADMIN_EMAIL` / `ADMIN_PASSWORD`, pubblica il primo pronostico e approva gli utenti.
4. Dopo il primo accesso puoi rimuovere `ADMIN_PASSWORD` dalle variabili su Render:
   l'account admin resta nel database Neon.

### 3. Dominio personale (facoltativo, dopo)

Quando vuoi il link bello: su Render → servizio → **Settings → Custom Domains** aggiungi
`app.spaccabolla.it`, poi chi gestisce il DNS di `spaccabolla.it` crea il record **CNAME**
che Render indica. Il sito principale non viene toccato e HTTPS è gestito da Render.

### Alternative

- **Piccolo VPS**: copia la cartella, `.env` con `COOKIE_SECURE=1`, `TRUST_PROXY=1` e
  `DATABASE_URL` Neon (oppure SQLite locale con `DATABASE_PATH` su disco + backup del file),
  avvio con systemd e Caddy come reverse proxy HTTPS verso `127.0.0.1:3000`.
- **Docker**: c'è il `Dockerfile` incluso; passa `DATABASE_URL` e le variabili admin
  nell'ambiente del container.

### Checklist prima di aprire ai follower

- [ ] HTTPS attivo e `COOKIE_SECURE=1`
- [ ] Password admin lunga e unica; `ADMIN_PASSWORD` rimossa dopo il primo avvio
- [ ] Database su Neon (Render free non ha disco persistente) e backup/export Neon verificato
- [ ] Privacy policy e termini sul sito (raccogli email: serve informativa GDPR e base giuridica)
- [ ] Avviso 18+ e gioco responsabile presenti (già nel footer)
- [ ] Ricorda la normativa italiana sulla pubblicità del gioco (Decreto Dignità):
      niente promesse di vincita, niente inviti a scommettere; prima di promuovere
      pubblicamente conviene un parere legale.
