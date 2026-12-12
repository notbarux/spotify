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
  error?: { message?: string; reason?: string };
  error_description?: string;
}

export interface SpotifyRequestMetrics {
  totalRequests: number;
  searchRequests: number;
  rateLimitResponses: number;
  quotaExceededResponses: number;
  retries: number;
}

export interface SpotifyTrackSearchResult {
  tracks: SpotifyTrack[];
  pages: number;
  truncated: boolean;
  bestMatchIncluded: boolean;
}

export class SpotifyApiRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly reason?: string,
    readonly retryAfterSeconds?: number
  ) {
    super(message);
    this.name = "SpotifyApiRequestError";
  }

  get isQuotaExceeded(): boolean {
    return this.reason === "QUOTA_EXCEEDED";
  }

  get isRateLimited(): boolean {
    return this.status === 429;
  }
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
  private requestMetrics: SpotifyRequestMetrics = {
    totalRequests: 0,
    searchRequests: 0,
    rateLimitResponses: 0,
    quotaExceededResponses: 0,
    retries: 0,
  };
  private nextSearchRequestAt = 0;
  private searchRequestIntervalMs = 180;

  constructor(private readonly getAccessToken: () => Promise<string>) {}

  getRequestMetrics(): SpotifyRequestMetrics {
    return { ...this.requestMetrics };
  }

  resetRequestMetrics(): void {
    this.requestMetrics = {
      totalRequests: 0,
      searchRequests: 0,
      rateLimitResponses: 0,
      quotaExceededResponses: 0,
      retries: 0,
    };
  }

  setSearchRequestIntervalMs(milliseconds: number): void {
    this.searchRequestIntervalMs = Number.isFinite(milliseconds)
      ? Math.min(2000, Math.max(0, Math.round(milliseconds)))
      : 180;
  }

  private async paceSearchRequest(url: string, method: string): Promise<void> {
    if (method !== "GET" || !url.includes("/search")) return;
    const now = Date.now();
    const startAt = Math.max(now, this.nextSearchRequestAt);
    this.nextSearchRequestAt = startAt + this.searchRequestIntervalMs;
    if (startAt > now) {
      await new Promise((resolve) => window.setTimeout(resolve, startAt - now));
    }
  }

  async request<T = unknown>(path: string, options: RequestInit = {}): Promise<T> {
    const accessToken = await this.getAccessToken();
    const url = path.startsWith("http") ? path : API_BASE + path;
    const method = (options.method || "GET").toUpperCase();
    const isSearchRequest = method === "GET" && url.includes("/search");
    let response: Response;
    let payload: SpotifyApiError = {};

    for (let attempt = 0; ; attempt += 1) {
      await this.paceSearchRequest(url, method);
      this.requestMetrics.totalRequests += 1;
      if (isSearchRequest) this.requestMetrics.searchRequests += 1;

      response = await fetch(url, {
        ...options,
        headers: {
          Authorization: "Bearer " + accessToken,
          "Content-Type": "application/json",
          ...options.headers,
        },
      });

      if (response.status !== 429) break;

      this.requestMetrics.rateLimitResponses += 1;
      payload = await response.json().catch(() => ({})) as SpotifyApiError;
      const reason = payload.error?.reason;
      const retryAfterHeader = response.headers.get("Retry-After");
      const parsedRetryAfter = retryAfterHeader === null
        ? Number.NaN
        : Number(retryAfterHeader);
      const retryAfterSeconds =
        Number.isFinite(parsedRetryAfter) && parsedRetryAfter >= 0
          ? parsedRetryAfter
          : undefined;
      const message =
        payload.error?.message ||
        payload.error_description ||
        "Spotify ha applicato un limite alle richieste (HTTP 429).";

      if (reason === "QUOTA_EXCEEDED") {
        this.requestMetrics.quotaExceededResponses += 1;
        throw new SpotifyApiRequestError(
          "Quota Personal Spotify esaurita (QUOTA_EXCEEDED). L'operazione è stata fermata senza ulteriori tentativi. Attendi il ripristino indicato da Spotify e riprendi: i brani già analizzati restano salvati nel checkpoint locale.",
          429,
          reason,
          retryAfterSeconds
        );
      }

      // Never replay mutations automatically: a timed-out write must not be duplicated.
      if (method !== "GET" || attempt >= 2) {
        throw new SpotifyApiRequestError(
          message + (retryAfterSeconds !== undefined
            ? " Retry-After: " + retryAfterSeconds + " secondi."
            : ""),
          429,
          reason,
          retryAfterSeconds
        );
      }

      const delaySeconds =
        retryAfterSeconds !== undefined && retryAfterSeconds > 0
          ? retryAfterSeconds
          : Math.pow(2, attempt);

      // Do not keep a browser tab blocked for a long server cooldown.
      // The persisted analysis checkpoint allows the user to resume later.
      if (delaySeconds > 60) {
        throw new SpotifyApiRequestError(
          message + " Riprova tra " + delaySeconds + " secondi; l'analisi può essere ripresa dal checkpoint.",
          429,
          reason,
          retryAfterSeconds
        );
      }

      this.requestMetrics.retries += 1;
      await new Promise((resolve) =>
        window.setTimeout(resolve, delaySeconds * 1000)
      );
    }

    if (response.status === 204) return null as T;

    if (response.status !== 429) {
      payload = await response.json().catch(() => ({})) as SpotifyApiError;
    }
    if (!response.ok) {
      const message =
        payload.error?.message ||
        payload.error_description ||
        "Spotify API: richiesta non riuscita (" + response.status + ").";
      throw new SpotifyApiRequestError(message, response.status, payload.error?.reason);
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
      "/items?limit=100&additional_types=track"
    );
  }

  getPlaylistDetails(playlistId: string): Promise<SpotifyPlaylist> {
    return this.request<SpotifyPlaylist>(
      "/playlists/" + encodeURIComponent(playlistId)
    );
  }

  async searchTracks(
    query: string,
    maxPages = 2
  ): Promise<SpotifyTrackSearchResult> {
    const pageLimit = Math.min(100, Math.max(1, Math.floor(maxPages) || 1));
    const params = new URLSearchParams({
      q: query,
      type: "track",
      limit: "10",
      best_match: "true",
    });
    let nextUrl: string | null = API_BASE + "/search?" + params.toString();
    const tracksById = new Map<string, SpotifyTrack>();
    let pages = 0;
    let bestMatchIncluded = false;
    let offsetLimitReached = false;

    const addBestMatch = (value: unknown): boolean => {
      if (!value || typeof value !== "object") return false;
      const record = value as Record<string, unknown>;
      const values = Array.isArray(record.items)
        ? record.items
        : [record.data || record.item || record.track || value];
      let included = false;

      values.forEach((candidate) => {
        if (!candidate || typeof candidate !== "object") return;
        const nestedRecord = candidate as Record<string, unknown>;
        const nested = (nestedRecord.data || nestedRecord.item || nestedRecord.track || candidate) as
          | Record<string, unknown>;
        if (
          nested &&
          typeof nested === "object" &&
          typeof nested.id === "string" &&
          typeof nested.uri === "string" &&
          (nested.type === undefined || nested.type === "track")
        ) {
          const track = nested as unknown as SpotifyTrack;
          tracksById.set(track.id, track);
          included = true;
        }
      });

      return included;
    };

    while (nextUrl && pages < pageLimit) {
      const offset = Number(new URL(nextUrl).searchParams.get("offset") || "0");
      if (!Number.isFinite(offset) || offset < 0 || offset + 10 > 1000) {
        offsetLimitReached = Boolean(nextUrl);
        break;
      }

      const result = await this.request<{
        tracks?: { items?: SpotifyTrack[]; next?: string | null };
        best_match?: unknown;
      }>(nextUrl);
      pages += 1;

      for (const track of result.tracks?.items || []) {
        if (track?.id) tracksById.set(track.id, track);
      }

      const pageHasBestMatch = addBestMatch(result.best_match);
      bestMatchIncluded = bestMatchIncluded || pageHasBestMatch;

      const candidateNext = result.tracks?.next || null;
      if (candidateNext) {
        const nextOffset = Number(new URL(candidateNext).searchParams.get("offset") || "0");
        if (Number.isFinite(nextOffset) && nextOffset >= 0 && nextOffset + 10 <= 1000) {
          nextUrl = candidateNext;
        } else {
          nextUrl = null;
          offsetLimitReached = true;
        }
      } else {
        nextUrl = null;
      }
    }

    return {
      tracks: [...tracksById.values()],
      pages,
      truncated: Boolean(nextUrl) || offsetLimitReached,
      bestMatchIncluded,
    };
  }

  async addItemsAtPosition(
    playlistId: string,
    uris: string[],
    position: number
  ): Promise<{ snapshot_id: string }> {
    if (!uris.length || uris.length > 100) {
      throw new Error("Spotify consente di inserire da 1 a 100 elementi per richiesta.");
    }
    if (!Number.isInteger(position) || position < 0) {
      throw new Error("La posizione di inserimento non è valida.");
    }
    return this.request<{ snapshot_id: string }>(
      "/playlists/" + encodeURIComponent(playlistId) + "/items",
      {
        method: "POST",
        body: JSON.stringify({ uris, position }),
      }
    );
  }

  async addItemAtPosition(
    playlistId: string,
    uri: string,
    position: number
  ): Promise<{ snapshot_id: string }> {
    return this.addItemsAtPosition(playlistId, [uri], position);
  }

  async removePlaylistItems(
    playlistId: string,
    uris: string[],
    snapshotId: string
  ): Promise<{ snapshot_id: string }> {
    if (!snapshotId) throw new Error("Snapshot ID mancante: rimozione bloccata.");
    const uniqueUris = [...new Set(uris)];
    let currentSnapshotId = snapshotId;

    for (let index = 0; index < uniqueUris.length; index += 100) {
      const chunk = uniqueUris.slice(index, index + 100);
      const response = await this.request<{ snapshot_id: string }>(
        "/playlists/" + encodeURIComponent(playlistId) + "/items",
        {
          method: "DELETE",
          body: JSON.stringify({
            items: chunk.map((uri) => ({ uri })),
            snapshot_id: currentSnapshotId,
          }),
        }
      );
      currentSnapshotId = response.snapshot_id;
    }

    return { snapshot_id: currentSnapshotId };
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
