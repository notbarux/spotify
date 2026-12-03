# Spotify Tools

Frontend React + Vite per organizzare le playlist personali Spotify. La prima feature è **Artists Playlists**.

## Funzionalità

1. Accedi con Spotify.
2. Seleziona una o più playlist di tua proprietà.
3. Scegli uno o più artisti presenti nei brani delle playlist selezionate.
4. Seleziona una playlist target di tua proprietà.
5. Genera un'anteprima e aggiungi i brani selezionati alla fine della playlist target.

I brani vengono deduplicati tra le playlist sorgente e rispetto a quelli già presenti nella destinazione. Vengono esclusi episodi, elementi locali e tracce non disponibili senza URI Spotify.

## Stack e autenticazione

- React
- Vite
- Spotify Web API
- OAuth 2.0 Authorization Code con PKCE
- GitHub Pages da `main/docs`

L'app è una SPA statica: **non deve contenere un Client Secret**. Il Client ID è un identificativo pubblico e viene incorporato nel bundle; PKCE permette di completare il flusso OAuth senza un secret lato server.

## Configurazione Spotify

1. Crea un'app nel [Spotify Developer Dashboard](https://developer.spotify.com/dashboard).
2. In App Settings, aggiungi la Redirect URI esatta. Per questo progetto usa `https://spotify.barux.dev/callback/`; come esempio generico il formato è `https://yourdomain.com/callback/`. In locale usa `http://127.0.0.1:5173/callback/`.
3. Copia `.env.example` in `.env.local` e configura il Client ID e la Redirect URI che userai nell'ambiente corrente:

   ```dotenv
   VITE_SPOTIFY_CLIENT_ID=il_tuo_client_id
   VITE_SPOTIFY_REDIRECT_URI=http://127.0.0.1:5173/callback/
   ```

4. Avvia il server locale:

   ```bash
   npm install
   npm run dev
   ```

La build genera anche `docs/callback/index.html`, che rende disponibile la route statica `/callback/` su GitHub Pages. La Redirect URI configurata su Spotify deve coincidere esattamente con `VITE_SPOTIFY_REDIRECT_URI`, inclusi slash e maiuscole.

## Build e pubblicazione manuale

Il comando `npm run build` esegue l'intero processo:

1. Verifica che il branch corrente sia `main`, che il working tree sia pulito e che esista il remote `origin`.
2. Scarta eventuali modifiche locali o staged a `docs/CNAME`, ripristinandolo alla versione committata su `main`.
3. Incrementa automaticamente **solo la patch** della versione in `package.json` (esempio: `0.1.0` → `0.1.1`).
4. Esegue la build Vite dentro `docs/`.
5. Crea il commit `chore: new build for v<versione>`, includendo la versione e gli asset generati ma non `docs/CNAME`.
6. Esegue `git push origin main`.

Esempio di esecuzione:

```bash
npm run build
```

Il comando fa commit e push automaticamente: eseguilo solo quando vuoi pubblicare una nuova build. Richiede Git configurato con credenziali e permessi di push su `main`; eseguilo dalla root del repository. Tutte le modifiche locali diverse da `docs/CNAME` e dall'eventuale `package-lock.json` devono essere committate o messe in stash prima della build.

La cartella `docs/` è l'output pubblicabile. In **Settings → Pages**, configura **Deploy from a branch**, branch `main`, directory `/docs`. La build è manuale; GitHub Pages pubblicherà i contenuti della directory configurata quando il branch viene aggiornato.

## CNAME

`docs/CNAME` resta un file versionato nella repository e contiene il dominio personalizzato `spotify.barux.dev`. Vite svuota `docs/` durante la build, quindi lo script ripristina il contenuto di `docs/CNAME` dalla versione presente in `HEAD`.

Il file resta versionato e viene ripristinato dalla versione presente su `main` dopo ogni build.

La build usa `base: "/"`, perché il sito viene servito dalla root del dominio personalizzato.

## Note Spotify

- Per le app in Development Mode, verifica nel Developer Dashboard il limite corrente di utenti autorizzati e i requisiti dell'account proprietario.
- Il codice usa gli endpoint playlist `GET /playlists/{id}/items` e `POST /playlists/{id}/items`.
- Spotify accetta al massimo 100 URI per richiesta di aggiunta; l'app invia batch da 100.
- Gli scope richiesti sono `playlist-read-private`, `playlist-read-collaborative`, `playlist-modify-private` e `playlist-modify-public`.

## Sviluppo

```bash
npm run dev
npm run build
npm run preview
```
