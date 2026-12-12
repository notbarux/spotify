import type {
  SpotifyArtist,
  SpotifyPlaylist,
  SpotifyPlaylistItem,
  SpotifySession,
  SpotifyTrack,
  SpotifyUser,
  SpotifyConfig,
} from "./types";

const API_BASE = "https://api.spotify.com/v1";
const AUTH_BASE = "https://accounts.spotify.com";
const AUTH_SCOPES = [
  "playlist-read-private",
  "playlist-read-collaborative",
  "playlist-modify-private",
  "playlist-modify-public",
].join(" ");

interface SpotifyTokenPayload {
  access_token: string;
  refresh_token?: string;
  expires_in: number;
  error_description?: string;
  error?: { message?: string };
}

interface SpotifyApiError {
  error?: { message?: string };
  error_description?: string;
}

let spotifyCallbackPromise: Promise<SpotifySession | null> | null = null;

function base64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function randomVerifier(): string {
  return base64Url(crypto.getRandomValues(new Uint8Array(64)));
}

async function createChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier)
  );
  return base64Url(new Uint8Array(digest));
}

function clearOAuthParams(): void {
  const url = new URL(window.location.href);
  ["code", "state", "error", "error_description"].forEach((key) => {
    url.searchParams.delete(key);
  });
  const cleanUrl = url.pathname + url.search + url.hash;
  window.history.replaceState({}, document.title, cleanUrl);
}

export function getSpotifyConfig(): SpotifyConfig {
  return {
    clientId: import.meta.env.VITE_SPOTIFY_CLIENT_ID?.trim() || "",
    // OAuth returns to the app root without a trailing slash; no callback route is needed.
    redirectUri: window.location.origin,
  };
}

export async function beginSpotifyLogin(): Promise<void> {
  const config = getSpotifyConfig();
  const clientId = config.clientId;
  const redirectUri = config.redirectUri;
  if (!clientId) {
    throw new Error("Configura VITE_SPOTIFY_CLIENT_ID prima di accedere.");
  }

  let callbackUrl: URL;
  try {
    callbackUrl = new URL(redirectUri);
  } catch {
    throw new Error("La Redirect URI root dell'app non è un URL valido.");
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

async function finishSpotifyLogin(): Promise<SpotifySession | null> {
  const params = new URLSearchParams(window.location.search);
  const code = params.get("code");
  const oauthError = params.get("error");

  if (!code && !oauthError) return null;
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

  let response: Response;
  let payload: SpotifyTokenPayload;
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
    payload = await response.json() as SpotifyTokenPayload;
  } catch (error) {
    sessionStorage.removeItem("spotify_pkce_verifier");
    sessionStorage.removeItem("spotify_oauth_state");
    const message = error.message;
    throw new Error(
      "Impossibile contattare Spotify per completare il login: " + message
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

export function completeSpotifyLogin(): Promise<SpotifySession | null> {
  if (!spotifyCallbackPromise) {
    spotifyCallbackPromise = finishSpotifyLogin().finally(() => {
      spotifyCallbackPromise = null;
    });
  }
  return spotifyCallbackPromise;
}

export async function refreshSpotifyToken(refreshToken: string): Promise<SpotifySession> {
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
  const payload = await response.json() as SpotifyTokenPayload;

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
  constructor(private readonly getAccessToken: () => Promise<string>) {}

  async request<T = unknown>(path: string, options: RequestInit = {}): Promise<T> {
    const accessToken = await this.getAccessToken();
    const url = path.startsWith("http") ? path : API_BASE + path;
    let response: Response;
    for (let attempt = 0; ; attempt += 1) {
      response = await fetch(url, {
        ...options,
        headers: {
          Authorization: "Bearer " + accessToken,
          "Content-Type": "application/json",
          ...options.headers,
        },
      });
      if (response.status !== 429 || attempt >= 2) break;

      const retryAfter = Number(response.headers.get("Retry-After"));
      const delaySeconds =
        Number.isFinite(retryAfter) && retryAfter > 0
          ? retryAfter
          : Math.pow(2, attempt);
      await new Promise((resolve) =>
        window.setTimeout(resolve, Math.min(delaySeconds, 3600) * 1000)
      );
    }

    if (response.status === 204) return null as T;

    const payload = await response.json().catch(() => ({})) as SpotifyApiError;
    if (!response.ok) {
      const message =
        payload.error?.message ||
        payload.error_description ||
        "Spotify API: richiesta non riuscita (" + response.status + ").";
      throw new Error(message);
    }
    return payload as T;
  }

  async getAll<T>(path: string): Promise<T[]> {
    let nextUrl: string | null = path.startsWith("http") ? path : API_BASE + path;
    const items: T[] = [];

    while (nextUrl) {
      const page = await this.request<{ items?: T[]; next: string | null }>(nextUrl);
      items.push(...(page.items || []));
      nextUrl = page.next;
    }
    return items;
  }

  getMe(): Promise<SpotifyUser> {
    return this.request<SpotifyUser>("/me");
  }

  getPlaylists(): Promise<SpotifyPlaylist[]> {
    return this.getAll<SpotifyPlaylist>("/me/playlists?limit=50");
  }

  getPlaylistItems(playlistId: string): Promise<SpotifyPlaylistItem[]> {
    return this.getAll<SpotifyPlaylistItem>(
      "/playlists/" + encodeURIComponent(playlistId) +
      "/items?limit=50&additional_types=track"
    );
  }

  getPlaylistDetails(playlistId: string): Promise<SpotifyPlaylist> {
    return this.request<SpotifyPlaylist>(
      "/playlists/" + encodeURIComponent(playlistId)
    );
  }

  async searchTracks(query: string): Promise<SpotifyTrack[]> {
    const params = new URLSearchParams({
      q: query,
      type: "track",
      limit: "10",
    });
    let nextUrl: string | null = API_BASE + "/search?" + params.toString();
    const tracks: SpotifyTrack[] = [];

    while (nextUrl) {
      const result = await this.request<{
        tracks?: { items?: SpotifyTrack[]; next?: string | null };
      }>(nextUrl);
      tracks.push(...(result.tracks?.items || []));
      nextUrl = result.tracks?.next || null;
    }

    return tracks;
  }

  async addItemAtPosition(
    playlistId: string,
    uri: string,
    position: number
  ): Promise<{ snapshot_id: string }> {
    return this.request<{ snapshot_id: string }>(
      "/playlists/" + encodeURIComponent(playlistId) + "/items",
      {
        method: "POST",
        body: JSON.stringify({ uris: [uri], position }),
      }
    );
  }

  removePlaylistItems(
    playlistId: string,
    uris: string[],
    snapshotId: string
  ): Promise<{ snapshot_id: string }> {
    return this.request<{ snapshot_id: string }>(
      "/playlists/" + encodeURIComponent(playlistId) + "/items",
      {
        method: "DELETE",
        body: JSON.stringify({
          items: [...new Set(uris)].map((uri) => ({ uri })),
          snapshot_id: snapshotId,
        }),
      }
    );
  }

  async addItemsToPlaylist(playlistId: string, uris: string[]): Promise<void> {
    for (let index = 0; index < uris.length; index += 100) {
      await this.request<null>(
        "/playlists/" + encodeURIComponent(playlistId) + "/items",
        {
          method: "POST",
          body: JSON.stringify({ uris: uris.slice(index, index + 100) }),
        }
      );
    }
  }
}

export function getTrackFromPlaylistItem(
  playlistItem: SpotifyPlaylistItem | null | undefined
): SpotifyTrack | null {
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

export function getArtistsFromPlaylistItem(
  playlistItem: SpotifyPlaylistItem
): SpotifyArtist[] {
  return getTrackFromPlaylistItem(playlistItem)?.artists || [];
}
