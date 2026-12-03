const API_BASE = "https://api.spotify.com/v1";
const AUTH_BASE = "https://accounts.spotify.com";
const AUTH_SCOPES = [
  "playlist-read-private",
  "playlist-read-collaborative",
  "playlist-modify-private",
  "playlist-modify-public",
].join(" ");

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

export function getSpotifyConfig() {
  return {
    clientId: import.meta.env.VITE_SPOTIFY_CLIENT_ID?.trim() || "",
    redirectUri:
      import.meta.env.VITE_SPOTIFY_REDIRECT_URI?.trim() ||
      `${window.location.origin}${window.location.pathname}`,
  };
}

export async function beginSpotifyLogin() {
  const { clientId, redirectUri } = getSpotifyConfig();
  if (!clientId) {
    throw new Error("Configura VITE_SPOTIFY_CLIENT_ID prima di accedere.");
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

  window.location.assign(`${AUTH_BASE}/authorize?${params.toString()}`);
}

export async function completeSpotifyLogin() {
  const params = new URLSearchParams(window.location.search);
  const code = params.get("code");
  const oauthError = params.get("error");

  if (oauthError) {
    window.history.replaceState({}, document.title, window.location.pathname);
    throw new Error(
      oauthError === "access_denied"
        ? "Accesso Spotify annullato."
        : `Autorizzazione Spotify non riuscita: ${oauthError}`
    );
  }
  if (!code) return null;

  const state = params.get("state");
  const expectedState = sessionStorage.getItem("spotify_oauth_state");
  if (!state || state !== expectedState) {
    throw new Error("Verifica OAuth non riuscita: parametro state non valido.");
  }

  const verifier = sessionStorage.getItem("spotify_pkce_verifier");
  const { clientId, redirectUri } = getSpotifyConfig();
  if (!verifier || !clientId) {
    throw new Error("Sessione OAuth incompleta. Riprova ad accedere.");
  }

  const response = await fetch(`${AUTH_BASE}/api/token`, {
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
  const payload = await response.json();

  sessionStorage.removeItem("spotify_pkce_verifier");
  sessionStorage.removeItem("spotify_oauth_state");
  window.history.replaceState({}, document.title, window.location.pathname);

  if (!response.ok) {
    throw new Error(
      payload.error_description || "Impossibile completare l'accesso Spotify."
    );
  }

  return {
    accessToken: payload.access_token,
    refreshToken: payload.refresh_token,
    expiresAt: Date.now() + payload.expires_in * 1000,
  };
}

export async function refreshSpotifyToken(refreshToken) {
  const { clientId } = getSpotifyConfig();
  const response = await fetch(`${AUTH_BASE}/api/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: clientId,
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
    const url = path.startsWith("http") ? path : `${API_BASE}${path}`;
    const response = await fetch(url, {
      ...options,
      headers: {
        Authorization: `Bearer ${accessToken}`,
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
        `Spotify API: richiesta non riuscita (${response.status}).`;
      throw new Error(message);
    }
    return payload;
  }

  async getAll(path) {
    let nextUrl = path.startsWith("http") ? path : `${API_BASE}${path}`;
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

  // Spotify's February 2026 API uses /items and item.item instead of /tracks.
  getPlaylistItems(playlistId) {
    return this.getAll(
      `/playlists/${encodeURIComponent(playlistId)}/items?limit=50&additional_types=track`
    );
  }

  async addItemsToPlaylist(playlistId, uris) {
    for (let index = 0; index < uris.length; index += 100) {
      await this.request(
        `/playlists/${encodeURIComponent(playlistId)}/items`,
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