const API_BASE = "https://api.spotify.com/v1";
const AUTH_BASE = "https://accounts.spotify.com";
const AUTH_SCOPES = [
  "playlist-read-private",
  "playlist-read-collaborative",
  "playlist-modify-private",
  "playlist-modify-public",
].join(" ");

let spotifyCallbackPromise = null;

function base64Url(bytes) {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function randomVerifier() {
  return base64Url(crypto.getRandomValues(new Uint8Array(64)));
}

async function createChallenge(verifier) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier)
  );
  return base64Url(new Uint8Array(digest));
}

function clearOAuthParams() {
  const url = new URL(window.location.href);
  ["code", "state", "error", "error_description"].forEach((key) => {
    url.searchParams.delete(key);
  });
  const cleanUrl = url.pathname + url.search + url.hash;
  window.history.replaceState({}, document.title, cleanUrl);
}

export function getSpotifyConfig() {
  return {
    clientId: import.meta.env.VITE_SPOTIFY_CLIENT_ID?.trim() || "",
    // The static build publishes docs/callback/index.html as this route.
    redirectUri:
      import.meta.env.VITE_SPOTIFY_REDIRECT_URI?.trim() ||
      window.location.origin + "/callback/",
  };
}

export async function beginSpotifyLogin() {
  const config = getSpotifyConfig();
  const clientId = config.clientId;
  const redirectUri = config.redirectUri;
  if (!clientId) {
    throw new Error("Configura VITE_SPOTIFY_CLIENT_ID prima di accedere.");
  }

  let callbackUrl;
  try {
    callbackUrl = new URL(redirectUri);
  } catch {
    throw new Error("VITE_SPOTIFY_REDIRECT_URI non è un URL valido.");
  }
  if (callbackUrl.origin !== window.location.origin) {
    throw new Error(
      "La Redirect URI deve usare lo stesso dominio dell'app per completare il flusso PKCE."
    );
  }
  if (
    callbackUrl.protocol !== "https:" &&
    !(callbackUrl.protocol === "http:" &&
      (callbackUrl.hostname === "127.0.0.1" || callbackUrl.hostname === "[::1]"))
  ) {
    throw new Error(
      "La Redirect URI deve usare HTTPS (HTTP è consentito solo per 127.0.0.1 in locale)."
    );
  }

  const verifier = randomVerifier();
  const challenge = await createChallenge(verifier);
  const state = randomVerifier().slice(0, 32);

  sessionStorage.setItem("spotify_pkce_verifier", verifier);
  sessionStorage.setItem("spotify_oauth_state", state);

  const params = new URLSearchParams({
    client_id: clientId,
    response_type: "code",
    redirect_uri: redirectUri,
    code_challenge_method: "S256",
    code_challenge: challenge,
    scope: AUTH_SCOPES,
    state,
  });

  window.location.assign(AUTH_BASE + "/authorize?" + params.toString());
}

async function finishSpotifyLogin() {
  const params = new URLSearchParams(window.location.search);
  const code = params.get("code");
  const oauthError = params.get("error");

  if (!code && !oauthError) return null;

  // Remove the one-time authorization code from the address bar immediately.
  clearOAuthParams();

  if (oauthError) {
    sessionStorage.removeItem("spotify_pkce_verifier");
    sessionStorage.removeItem("spotify_oauth_state");
    const description = params.get("error_description");
    throw new Error(
      oauthError === "access_denied"
        ? "Accesso Spotify annullato."
        : description || "Autorizzazione Spotify non riuscita: " + oauthError
    );
  }

  const state = params.get("state");
  const expectedState = sessionStorage.getItem("spotify_oauth_state");
  if (!state || state !== expectedState) {
    sessionStorage.removeItem("spotify_pkce_verifier");
    sessionStorage.removeItem("spotify_oauth_state");
    throw new Error(
      "Verifica OAuth non riuscita: parametro state non valido. Avvia un nuovo accesso dalla pagina dell'app."
    );
  }

  const verifier = sessionStorage.getItem("spotify_pkce_verifier");
  const config = getSpotifyConfig();
  const clientId = config.clientId;
  const redirectUri = config.redirectUri;

  if (!verifier || !clientId) {
    sessionStorage.removeItem("spotify_pkce_verifier");
    sessionStorage.removeItem("spotify_oauth_state");
    throw new Error(
      "Sessione PKCE incompleta. Assicurati di tornare sullo stesso dominio e riprova ad accedere."
    );
  }

  let response;
  let payload;
  try {
    response = await fetch(AUTH_BASE + "/api/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: clientId,
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        code_verifier: verifier,
      }),
    });
    payload = await response.json();
  } catch (error) {
    sessionStorage.removeItem("spotify_pkce_verifier");
    sessionStorage.removeItem("spotify_oauth_state");
    throw new Error(
      "Impossibile contattare Spotify per completare il login: " + error.message
    );
  }

  sessionStorage.removeItem("spotify_pkce_verifier");
  sessionStorage.removeItem("spotify_oauth_state");

  if (!response.ok) {
    throw new Error(
      payload.error_description ||
      payload.error?.message ||
      "Spotify non ha accettato il token exchange (HTTP " +
        response.status +
        "). Controlla che la Redirect URI sia identica a quella usata nella richiesta di autorizzazione."
    );
  }

  return {
    accessToken: payload.access_token,
    refreshToken: payload.refresh_token,
    expiresAt: Date.now() + payload.expires_in * 1000,
  };
}

export function completeSpotifyLogin() {
  // React StrictMode re-runs effects in development. Share one token exchange
  // so Spotify's single-use authorization code is never redeemed twice.
  if (!spotifyCallbackPromise) {
    spotifyCallbackPromise = finishSpotifyLogin().finally(() => {
      spotifyCallbackPromise = null;
    });
  }
  return spotifyCallbackPromise;
}

export async function refreshSpotifyToken(refreshToken) {
  const config = getSpotifyConfig();
  const response = await fetch(AUTH_BASE + "/api/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: config.clientId,
      grant_type: "refresh_token",
      refresh_token: refreshToken,
    }),
  });
  const payload = await response.json();

  if (!response.ok) {
    throw new Error(
      payload.error_description || "Sessione Spotify scaduta. Accedi di nuovo."
    );
  }

  return {
    accessToken: payload.access_token,
    refreshToken: payload.refresh_token || refreshToken,
    expiresAt: Date.now() + payload.expires_in * 1000,
  };
}

export class SpotifyApi {
  constructor(getAccessToken) {
    this.getAccessToken = getAccessToken;
  }

  async request(path, options = {}) {
    const accessToken = await this.getAccessToken();
    const url = path.startsWith("http") ? path : API_BASE + path;
    const response = await fetch(url, {
      ...options,
      headers: {
        Authorization: "Bearer " + accessToken,
        "Content-Type": "application/json",
        ...options.headers,
      },
    });

    if (response.status === 204) return null;

    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      const message =
        payload.error?.message ||
        payload.error_description ||
        "Spotify API: richiesta non riuscita (" + response.status + ").";
      throw new Error(message);
    }
    return payload;
  }

  async getAll(path) {
    let nextUrl = path.startsWith("http") ? path : API_BASE + path;
    const items = [];

    while (nextUrl) {
      const page = await this.request(nextUrl);
      items.push(...(page.items || []));
      nextUrl = page.next;
    }
    return items;
  }

  getMe() {
    return this.request("/me");
  }

  getPlaylists() {
    return this.getAll("/me/playlists?limit=50");
  }

  getPlaylistItems(playlistId) {
    return this.getAll(
      "/playlists/" + encodeURIComponent(playlistId) +
      "/items?limit=50&additional_types=track"
    );
  }

  async addItemsToPlaylist(playlistId, uris) {
    for (let index = 0; index < uris.length; index += 100) {
      await this.request(
        "/playlists/" + encodeURIComponent(playlistId) + "/items",
        {
          method: "POST",
          body: JSON.stringify({ uris: uris.slice(index, index + 100) }),
        }
      );
    }
  }
}

export function getTrackFromPlaylistItem(playlistItem) {
  const track = playlistItem?.item ?? playlistItem?.track;
  if (
    !track ||
    track.type !== "track" ||
    !track.id ||
    !track.uri ||
    playlistItem?.is_local
  ) {
    return null;
  }
  return track;
}

export function getArtistsFromPlaylistItem(playlistItem) {
  return getTrackFromPlaylistItem(playlistItem)?.artists || [];
}
