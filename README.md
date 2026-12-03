# Spotify Tools

Frontend React + Vite per organizzare le playlist personali Spotify. La prima feature è **Artists Playlists**.

## Funzionalità

1. Accedi con Spotify.
2. Seleziona una o più playlist di tua proprietà.
3. Scegli uno o più artisti presenti nelle playlist selezionate.
4. Seleziona una playlist target di tua proprietà.
5. Genera un'anteprima e aggiungi i brani selezionati alla fine della playlist target.

I brani vengono deduplicati tra le playlist sorgente. Vengono esclusi episodi, elementi locali e tracce non disponibili senza URI Spotify. È sufficiente che un artista selezionato sia tra gli artisti accreditati del brano.

## Stack e autenticazione

- React
- Vite
- Spotify Web API
- OAuth 2.0 Authorization Code con PKCE
- GitHub Pages + GitHub Actions

L'app è una SPA statica: **non deve contenere un Client Secret**. Il Client ID è un identificativo pubblico e viene incorporato nel bundle; PKCE permette di completare il flusso OAuth senza un secret lato server.

## Configurazione locale

1. Crea un'app nel [Spotify Developer Dashboard](https://developer.spotify.com/dashboard).
2. In App Settings, aggiungi come Redirect URI esatto l'URL di callback della tua app. Esempio generico: `https://yourdomain.com/callback`. Per lo sviluppo locale usa `http://127.0.0.1:5173/`.
3. Copia `.env.example` in `.env.local` e imposta:

   ```dotenv
   VITE_SPOTIFY_CLIENT_ID=il_tuo_client_id
   VITE_SPOTIFY_REDIRECT_URI=http://127.0.0.1:5173/
   ```

4. Installa e avvia:

   ```bash
   npm install
   npm run dev
   ```

5. Apri l'URL mostrato da Vite. Deve coincidere con la Redirect URI configurata su Spotify.

## Deploy su GitHub Pages

1. Nel Spotify Developer Dashboard aggiungi la Redirect URI pubblica esatta. Esempio generico: `https://yourdomain.com/callback`.

   Per questo deployment GitHub Pages, usa invece l'URL effettivo dell'app: `https://notbarux.github.io/spotify/`. Il callback deve puntare a un percorso che serve la SPA.

2. Nel repository apri **Settings → Secrets and variables → Actions → Variables** e crea:
   - `VITE_SPOTIFY_CLIENT_ID`: Client ID dell'app Spotify.
   - `VITE_SPOTIFY_REDIRECT_URI`: `https://notbarux.github.io/spotify/`

   Sono GitHub Actions Variables, non Secrets: il Client ID è pubblico e la Redirect URI non è un segreto.

3. In **Settings → Pages**, seleziona **GitHub Actions** come Build and deployment source.
4. Esegui un push su `main` o avvia manualmente il workflow **Deploy to GitHub Pages**.

Il workflow costruisce la SPA con il base path `/spotify/` e genera l'output in `docs/`, che viene pubblicata su GitHub Pages.

## Note Spotify

- Per le app in Development Mode, Spotify attualmente limita l'accesso a un massimo di 5 utenti autorizzati e richiede che il proprietario dell'app abbia Spotify Premium. Verifica le condizioni correnti nel Developer Dashboard.
- Il codice usa gli endpoint playlist aggiornati `GET /playlists/{id}/items` e `POST /playlists/{id}/items`.
- Spotify accetta al massimo 100 URI per richiesta di aggiunta; l'app invia batch da 100.
- Gli scope richiesti sono `playlist-read-private`, `playlist-read-collaborative`, `playlist-modify-private` e `playlist-modify-public`.

## Sviluppo

```bash
npm run dev
npm run build
npm run preview
``