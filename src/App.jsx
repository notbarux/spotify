import packageJson from "../package.json";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ArrowDown,
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronDown,
  CircleAlert,
  Disc3,
  ExternalLink,
  Headphones,
  LoaderCircle,
  LogOut,
  Music2,
  Plus,
  Search,
  ShieldCheck,
  Sparkles,
  X,
} from "lucide-react";
import {
  beginSpotifyLogin,
  completeSpotifyLogin,
  getSpotifyConfig,
  getTrackFromPlaylistItem,
  getArtistsFromPlaylistItem,
  refreshSpotifyToken,
  SpotifyApi,
} from "./spotify.js";

const SESSION_KEY = "spotify-tools-session";

function getStoredSession() {
  try {
    const value = JSON.parse(sessionStorage.getItem(SESSION_KEY) || "null");
    return value?.expiresAt > Date.now() ? value : null;
  } catch {
    return null;
  }
}

const ARTIST_CACHE_PREFIX = "spotify-tools-artists-cache:v1:";
const ARTIST_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const pendingArtistRequests = new Map();

function normalizeArtists(artists) {
  const artistsById = new Map();

  (Array.isArray(artists) ? artists : []).forEach((artist) => {
    if (
      typeof artist?.id !== "string" ||
      !artist.id ||
      typeof artist?.name !== "string" ||
      !artist.name.trim() ||
      artistsById.has(artist.id)
    ) {
      return;
    }

    // Store only stable metadata; Spotify image URLs may expire.
    artistsById.set(artist.id, { id: artist.id, name: artist.name });
  });

  return [...artistsById.values()].sort((a, b) =>
    a.name.localeCompare(b.name, "it")
  );
}

function readCachedPlaylistArtists(userId, playlist) {
  if (!userId || !playlist?.id || !playlist.snapshot_id) return null;

  try {
    const storageKey = ARTIST_CACHE_PREFIX + userId;
    const cache = JSON.parse(localStorage.getItem(storageKey) || "{}");
    const entry = cache?.[playlist.id];
    const isFresh =
      Number.isFinite(entry?.cachedAt) &&
      Date.now() - entry.cachedAt < ARTIST_CACHE_TTL_MS;
    const sameSnapshot = entry?.snapshotId === playlist.snapshot_id;

    if (isFresh && sameSnapshot && Array.isArray(entry.artists)) {
      return normalizeArtists(entry.artists);
    }

    if (entry) {
      delete cache[playlist.id];
      localStorage.setItem(storageKey, JSON.stringify(cache));
    }
  } catch {
    // Storage may be unavailable or full; fall back to Spotify.
  }

  return null;
}

function writeCachedPlaylistArtists(userId, playlist, artists) {
  if (!userId || !playlist?.id || !playlist.snapshot_id) return;

  try {
    const storageKey = ARTIST_CACHE_PREFIX + userId;
    const cache = JSON.parse(localStorage.getItem(storageKey) || "{}");
    const now = Date.now();

    Object.keys(cache).forEach((playlistId) => {
      const entry = cache[playlistId];
      if (
        !Number.isFinite(entry?.cachedAt) ||
        now - entry.cachedAt >= ARTIST_CACHE_TTL_MS
      ) {
        delete cache[playlistId];
      }
    });

    cache[playlist.id] = {
      snapshotId: playlist.snapshot_id,
      cachedAt: now,
      artists: normalizeArtists(artists),
    };
    localStorage.setItem(storageKey, JSON.stringify(cache));
  } catch {
    // A failed cache write must never block the playlist workflow.
  }
}

async function getPlaylistArtists(api, userId, playlist) {
  const cachedArtists = readCachedPlaylistArtists(userId, playlist);
  if (cachedArtists) return cachedArtists;

  const requestKey = [
    userId,
    playlist.id,
    playlist.snapshot_id || "no-snapshot",
  ].join(":");
  const pendingRequest = pendingArtistRequests.get(requestKey);
  if (pendingRequest) return pendingRequest;

  const request = (async () => {
    const playlistItems = await api.getPlaylistItems(playlist.id);
    const artistsById = new Map();

    playlistItems.forEach((playlistItem) => {
      getArtistsFromPlaylistItem(playlistItem).forEach((artist) => {
        if (artist?.id && !artistsById.has(artist.id)) {
          artistsById.set(artist.id, artist);
        }
      });
    });

    const artists = normalizeArtists([...artistsById.values()]);
    writeCachedPlaylistArtists(userId, playlist, artists);
    return artists;
  })();

  pendingArtistRequests.set(requestKey, request);
  try {
    return await request;
  } finally {
    if (pendingArtistRequests.get(requestKey) === request) {
      pendingArtistRequests.delete(requestKey);
    }
  }
}

function Cover({ images, label, small = false }) {
  const image = images?.[0]?.url;
  return (
    <div className={small ? "cover cover-small" : "cover"}>
      {image ? <img src={image} alt={label || ""} /> : <Disc3 size={small ? 17 : 23} />}
    </div>
  );
}

export default function App() {
  const [session, setSession] = useState(getStoredSession);
  const [user, setUser] = useState(null);
  const [playlists, setPlaylists] = useState([]);
  const [sourceIds, setSourceIds] = useState([]);
  const [targetId, setTargetId] = useState("");
  const [artists, setArtists] = useState([]);
  const [artistIds, setArtistIds] = useState([]);
  const [artistSearch, setArtistSearch] = useState("");
  const [step, setStep] = useState(1);
  const [preview, setPreview] = useState(null);
  const [loadingAccount, setLoadingAccount] = useState(false);
  const [loadingArtists, setLoadingArtists] = useState(false);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const api = useMemo(() => {
    if (!session) return null;
    return new SpotifyApi(async () => {
      let activeSession = session;
      if (activeSession.expiresAt - Date.now() < 60_000) {
        if (!activeSession.refreshToken) {
          throw new Error("Sessione Spotify scaduta. Disconnetti e accedi di nuovo.");
        }
        activeSession = await refreshSpotifyToken(activeSession.refreshToken);
        sessionStorage.setItem(SESSION_KEY, JSON.stringify(activeSession));
        setSession(activeSession);
      }
      return activeSession.accessToken;
    });
  }, [session]);

  const ownedPlaylists = useMemo(
    () => playlists.filter((playlist) => playlist.owner?.id === user?.id),
    [playlists, user]
  );
  const sourcePlaylists = useMemo(
    () => ownedPlaylists.filter((playlist) => sourceIds.includes(playlist.id)),
    [ownedPlaylists, sourceIds]
  );
  const selectedArtists = useMemo(
    () => artists.filter((artist) => artistIds.includes(artist.id)),
    [artists, artistIds]
  );
  const visibleArtists = useMemo(
    () =>
      artists.filter((artist) =>
        artist.name.toLowerCase().includes(artistSearch.trim().toLowerCase())
      ),
    [artists, artistSearch]
  );

  const loadAccount = useCallback(async (spotifyApi) => {
    setLoadingAccount(true);
    setError("");
    try {
      const [profile, userPlaylists] = await Promise.all([
        spotifyApi.getMe(),
        spotifyApi.getPlaylists(),
      ]);
      setUser(profile);
      setPlaylists(userPlaylists);
      const owned = userPlaylists.filter(
        (playlist) => playlist.owner?.id === profile.id
      );
      setTargetId(owned[0]?.id || "");
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setLoadingAccount(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const oauthSession = await completeSpotifyLogin();
        if (!cancelled && oauthSession) {
          sessionStorage.setItem(SESSION_KEY, JSON.stringify(oauthSession));
          setSession(oauthSession);
        }
      } catch (oauthError) {
        if (!cancelled) setError(oauthError.message);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (api) loadAccount(api);
  }, [api, loadAccount]);

  useEffect(() => {
    if (!api || !user?.id || sourceIds.length === 0) {
      setArtists([]);
      setArtistIds([]);
      setPreview(null);
      return;
    }

    let cancelled = false;
    setLoadingArtists(true);
    setError("");

    (async () => {
      try {
        const selectedPlaylists = sourceIds
          .map((id) => ownedPlaylists.find((playlist) => playlist.id === id))
          .filter(Boolean);

        const playlistArtists = await Promise.all(
          selectedPlaylists.map((playlist) =>
            getPlaylistArtists(api, user.id, playlist)
          )
        );
        const nextArtists = normalizeArtists(playlistArtists.flat());

        if (!cancelled) {
          setArtists(nextArtists);
          setArtistIds((current) =>
            current.filter((id) => nextArtists.some((artist) => artist.id === id))
          );
        }
      } catch (requestError) {
        if (!cancelled) setError(requestError.message);
      } finally {
        if (!cancelled) setLoadingArtists(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [api, sourceIds, ownedPlaylists, user?.id]);

  function toggleSource(id) {
    setSourceIds((current) =>
      current.includes(id)
        ? current.filter((value) => value !== id)
        : [...current, id]
    );
    setPreview(null);
  }

  function toggleArtist(id) {
    setArtistIds((current) =>
      current.includes(id)
        ? current.filter((value) => value !== id)
        : [...current, id]
    );
    setPreview(null);
  }

  function toggleAllArtists() {
    setArtistIds((current) =>
      current.length === artists.length ? [] : artists.map((artist) => artist.id)
    );
    setPreview(null);
  }

  async function createPreview() {
    if (!api || !sourceIds.length || !artistIds.length || !targetId) return;

    setLoadingArtists(true);
    setError("");
    try {
      const [sourcePages, targetItems] = await Promise.all([
        Promise.all(sourceIds.map((id) => api.getPlaylistItems(id))),
        api.getPlaylistItems(targetId),
      ]);
      const selectedArtistIds = new Set(artistIds);
      const targetUris = new Set(
        targetItems
          .map(getTrackFromPlaylistItem)
          .filter(Boolean)
          .map((track) => track.uri)
      );
      const seen = new Set(targetUris);
      const alreadyInTargetUris = new Set();
      const tracks = [];
      let skippedItems = 0;

      sourcePages.flat().forEach((playlistItem) => {
        const track = getTrackFromPlaylistItem(playlistItem);
        if (!track) {
          skippedItems += 1;
          return;
        }

        const matchesArtist = (track.artists || []).some((artist) =>
          selectedArtistIds.has(artist.id)
        );
        if (!matchesArtist) return;

        if (seen.has(track.uri)) {
          if (targetUris.has(track.uri)) alreadyInTargetUris.add(track.uri);
          return;
        }

        seen.add(track.uri);
        tracks.push(track);
      });

      const target = ownedPlaylists.find((playlist) => playlist.id === targetId);
      setPreview({
        tracks,
        target,
        skippedItems,
        alreadyInTarget: alreadyInTargetUris.size,
      });
      setStep(3);
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setLoadingArtists(false);
    }
  }

  async function addTracks() {
    if (!api || !preview?.tracks.length || adding) return;
    setAdding(true);
    setError("");
    try {
      await api.addItemsToPlaylist(
        targetId,
        preview.tracks.map((track) => track.uri)
      );
      setNotice(
        `${preview.tracks.length} brani aggiunti a “${preview.target?.name}”.`
      );
      setSourceIds([]);
      setArtistIds([]);
      setArtists([]);
      setPreview(null);
      setStep(1);
      const updatedPlaylists = await api.getPlaylists();
      setPlaylists(updatedPlaylists);
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setAdding(false);
    }
  }

  function logout() {
    sessionStorage.removeItem(SESSION_KEY);
    setSession(null);
    setUser(null);
    setPlaylists([]);
    setSourceIds([]);
    setArtistIds([]);
    setArtists([]);
    setPreview(null);
    setStep(1);
    setNotice("");
    setError("");
  }

  async function login() {
    setError("");
    try {
      await beginSpotifyLogin();
    } catch (loginError) {
      setError(loginError.message);
    }
  }

  const config = getSpotifyConfig();

  return (
    <div className="app-shell">
      <header className="topbar">
        <a
          className="brand"
          href="#home"
          onClick={(event) => {
            event.preventDefault();
            setStep(1);
          }}
        >
          <span className="brand-mark"><Music2 size={19} /></span>
          <span>spotify<span className="brand-muted">tools</span></span>
        </a>
        <div className="topbar-right">
          <span className="status-dot" />
          <span className="topbar-caption">Uno spazio per le tue playlist</span>
          {user && (
            <div className="account-chip">
              {user.images?.[0]?.url ? (
                <img src={user.images[0].url} alt="" />
              ) : (
                <span className="avatar-fallback">{user.display_name?.[0] || "S"}</span>
              )}
              <span>{user.display_name || user.id}</span>
              <button className="icon-button" title="Disconnetti" onClick={logout}>
                <LogOut size={15} />
              </button>
            </div>
          )}
        </div>
      </header>

      <main>
        {!session ? (
          <section className="welcome">
            <div className="eyebrow"><span className="eyebrow-line" /> SPOTIFY WORKSPACE</div>
            <h1>La tua musica.<br /><span>Le tue regole.</span></h1>
            <p className="welcome-copy">
              Uno spazio essenziale per organizzare la tua libreria Spotify.
              Iniziamo dagli artisti.
            </p>
            <div className="feature-preview">
              <div className="feature-icon"><Sparkles size={21} /></div>
              <div>
                <strong>Artists Playlists</strong>
                <p>
                  Raccogli in una sola playlist i brani dei tuoi artisti preferiti,
                  partendo dalle playlist che già possiedi.
                </p>
              </div>
              <span className="feature-index">01</span>
            </div>
            <button className="spotify-button login-button" onClick={login}>
              <span className="spotify-glyph">●</span>
              Accedi con Spotify
              <ArrowRight size={17} />
            </button>
            <div className="privacy-note">
              <ShieldCheck size={15} />
              Accesso diretto con Spotify. Nessuna password viene memorizzata.
            </div>
            {!config.clientId && (
              <p className="setup-hint">
                Configura <code>VITE_SPOTIFY_CLIENT_ID</code> e la Redirect URI
                per abilitare l'accesso.
              </p>
            )}
            {error && <div className="error-banner"><CircleAlert size={18} />{error}</div>}
          </section>
        ) : (
          <>
            <section className="page-heading">
              <div>
                <div className="eyebrow"><span className="eyebrow-line" /> LA TUA LIBRERIA</div>
                <h1>Artists <span>Playlists</span></h1>
                <p>Seleziona le playlist, scegli gli artisti e crea la tua raccolta.</p>
              </div>
              <div className="heading-art">
                <Headphones size={38} strokeWidth={1.2} />
                <span>CURATED BY YOU</span>
              </div>
            </section>

            <nav className="steps" aria-label="Passaggi">
              {[["01", "Sorgenti"], ["02", "Artisti"], ["03", "Riepilogo"]].map(
                ([number, label], index) => (
                  <button
                    key={number}
                    className={`step ${step === index + 1 ? "active" : ""} ${step > index + 1 ? "done" : ""}`}
                    onClick={() => {
                      if (index === 0) setStep(1);
                      if (index === 1 && sourceIds.length) setStep(2);
                      if (index === 2 && preview) setStep(3);
                    }}
                  >
                    <span>{step > index + 1 ? <Check size={14} /> : number}</span>
                    {label}
                  </button>
                )
              )}
            </nav>

            {notice && (
              <div className="notice">
                <CheckCircle2 size={18} />
                <span>{notice}</span>
                <button onClick={() => setNotice("")}><X size={16} /></button>
              </div>
            )}
            {error && (
              <div className="error-banner">
                <CircleAlert size={18} />
                <span>{error}</span>
                <button onClick={() => setError("")}><X size={16} /></button>
              </div>
            )}

            {step === 1 && (
              <section className="workflow-panel">
                <div className="panel-heading">
                  <div>
                    <span className="section-kicker">PASSAGGIO 01</span>
                    <h2>Scegli le playlist sorgente</h2>
                    <p>Seleziona una o più playlist di tua proprietà da cui leggere i brani.</p>
                  </div>
                  <span className="count-pill">{sourceIds.length} selezionate</span>
                </div>

                {loadingAccount ? (
                  <div className="loading-state"><LoaderCircle className="spin" /> Caricamento libreria…</div>
                ) : ownedPlaylists.length === 0 ? (
                  <div className="empty-state">Non sono state trovate playlist di tua proprietà.</div>
                ) : (
                  <>
                    <div className="playlist-grid">
                      {ownedPlaylists.map((playlist) => (
                        <button
                          key={playlist.id}
                          className={`playlist-card ${sourceIds.includes(playlist.id) ? "selected" : ""}`}
                          onClick={() => toggleSource(playlist.id)}
                        >
                          <Cover images={playlist.images} label={playlist.name} />
                          <div className="playlist-meta">
                            <strong>{playlist.name}</strong>
                            <span>{playlist.items?.total ?? playlist.tracks?.total ?? "—"} elementi</span>
                          </div>
                          <span className="select-check">
                            {sourceIds.includes(playlist.id) && <Check size={13} />}
                          </span>
                        </button>
                      ))}
                    </div>
                    <div className="panel-footer">
                      <span>{ownedPlaylists.length} playlist disponibili</span>
                      <button
                        className="primary-button"
                        disabled={!sourceIds.length}
                        onClick={() => setStep(2)}
                      >
                        Scegli gli artisti <ArrowRight size={16} />
                      </button>
                    </div>
                  </>
                )}
              </section>
            )}

            {step === 2 && (
              <section className="workflow-panel">
                <div className="panel-heading">
                  <div>
                    <span className="section-kicker">PASSAGGIO 02</span>
                    <h2>Quali artisti vuoi ascoltare?</h2>
                    <p>Gli artisti vengono raccolti dai brani delle playlist selezionate.</p>
                  </div>
                  <span className="count-pill">{artistIds.length} selezionati</span>
                </div>

                {loadingArtists ? (
                  <div className="loading-state"><LoaderCircle className="spin" /> Analisi dei brani e degli artisti…</div>
                ) : (
                  <>
                    <div className="artist-toolbar">
                      <div className="search-field">
                        <Search size={16} />
                        <input
                          value={artistSearch}
                          onChange={(event) => setArtistSearch(event.target.value)}
                          placeholder="Cerca un artista…"
                        />
                      </div>
                      <button className="text-button" onClick={toggleAllArtists}>
                        {artistIds.length === artists.length ? "Deseleziona tutti" : "Seleziona tutti"}
                      </button>
                    </div>

                    {visibleArtists.length ? (
                      <div className="artist-grid">
                        {visibleArtists.map((artist) => (
                          <button
                            key={artist.id}
                            onClick={() => toggleArtist(artist.id)}
                            className={`artist-card ${artistIds.includes(artist.id) ? "selected" : ""}`}
                          >
                            <div className="artist-image">
                              {artist.images?.[0]?.url
                                ? <img src={artist.images[0].url} alt="" />
                                : <Disc3 size={22} />}
                            </div>
                            <span>{artist.name}</span>
                            <span className="artist-check">
                              {artistIds.includes(artist.id) && <Check size={12} />}
                            </span>
                          </button>
                        ))}
                      </div>
                    ) : (
                      <div className="empty-state">
                        Nessun artista trovato nelle playlist selezionate.
                      </div>
                    )}

                    <div className="panel-footer">
                      <button className="secondary-button" onClick={() => setStep(1)}>Indietro</button>
                      <button
                        className="primary-button"
                        disabled={!artistIds.length}
                        onClick={() => setStep(3)}
                      >
                        Scegli destinazione <ArrowRight size={16} />
                      </button>
                    </div>
                  </>
                )}
              </section>
            )}

            {step === 3 && (
              <section className="workflow-panel">
                <div className="panel-heading">
                  <div>
                    <span className="section-kicker">PASSAGGIO 03</span>
                    <h2>Completa la raccolta</h2>
                    <p>Scegli la playlist di destinazione e controlla i brani prima di aggiungerli.</p>
                  </div>
                </div>

                <div className="selection-summary">
                  <div className="summary-block">
                    <span>PLAYLIST SORGENTE</span>
                    <strong>{sourceIds.length}</strong>
                    <small>{sourcePlaylists.map((playlist) => playlist.name).join(" · ")}</small>
                  </div>
                  <ArrowDown size={18} className="summary-arrow" />
                  <div className="summary-block">
                    <span>ARTISTI SELEZIONATI</span>
                    <strong>{artistIds.length}</strong>
                    <small>
                      {selectedArtists.slice(0, 5).map((artist) => artist.name).join(" · ")}
                      {selectedArtists.length > 5 ? " …" : ""}
                    </small>
                  </div>
                </div>

                <label className="field-label" htmlFor="target-playlist">PLAYLIST TARGET</label>
                <div className="target-select-wrap">
                  <select
                    id="target-playlist"
                    value={targetId}
                    onChange={(event) => {
                      setTargetId(event.target.value);
                      setPreview(null);
                    }}
                  >
                    <option value="">Seleziona una playlist di tua proprietà</option>
                    {ownedPlaylists.map((playlist) => (
                      <option key={playlist.id} value={playlist.id}>{playlist.name}</option>
                    ))}
                  </select>
                  <ChevronDown size={17} />
                </div>
                <div className="target-note">
                  <ShieldCheck size={15} />
                  La destinazione è limitata alle playlist di tua proprietà.
                </div>

                {preview && (
                  <div className="preview-box">
                    <div className="preview-header">
                      <div>
                        <span className="section-kicker">ANTEPRIMA</span>
                        <h3>{preview.tracks.length} brani da aggiungere</h3>
                      </div>
                      <button className="text-button" onClick={() => setPreview(null)}>
                        Aggiorna anteprima
                      </button>
                    </div>
                    {preview.tracks.length ? (
                      <div className="track-list">
                        {preview.tracks.slice(0, 6).map((track) => (
                          <div className="track-row" key={track.id}>
                            <Cover images={track.album?.images} label={track.name} small />
                            <div>
                              <strong>{track.name}</strong>
                              <span>{track.artists?.map((artist) => artist.name).join(", ")}</span>
                            </div>
                          </div>
                        ))}
                        {preview.tracks.length > 6 && (
                          <p className="more-tracks">e altri {preview.tracks.length - 6} brani…</p>
                        )}
                      </div>
                    ) : (
                      <p className="empty-inline">
                        Nessun nuovo brano da aggiungere: le corrispondenze sono già nella playlist target.
                      </p>
                    )}
                    <p className="preview-footnote">
                      I duplicati tra sorgenti e quelli già presenti nella destinazione vengono esclusi.
                      {preview.skippedItems > 0
                        ? ` ${preview.skippedItems} elementi locali, non musicali o non disponibili esclusi.`
                        : ""}
                      {preview.alreadyInTarget > 0
                        ? ` ${preview.alreadyInTarget} brani erano già presenti nella destinazione.`
                        : ""}
                    </p>
                  </div>
                )}

                <div className="panel-footer">
                  <button
                    className="secondary-button"
                    onClick={() => {
                      setPreview(null);
                      setStep(2);
                    }}
                  >
                    Indietro
                  </button>
                  {!preview ? (
                    <button
                      className="primary-button"
                      disabled={!targetId || loadingArtists}
                      onClick={createPreview}
                    >
                      {loadingArtists ? <LoaderCircle className="spin" size={16} /> : "Genera anteprima"}
                      <ArrowRight size={16} />
                    </button>
                  ) : (
                    <button
                      className="primary-button spotify-button"
                      disabled={!preview.tracks.length || adding}
                      onClick={addTracks}
                    >
                      {adding ? <LoaderCircle className="spin" size={16} /> : <Plus size={16} />}
                      Aggiungi alla playlist
                    </button>
                  )}
                </div>
              </section>
            )}

            <div className="page-footnote">
              <span>SPOTIFY TOOLS <span>·</span> ARTISTS PLAYLISTS</span>
              <span>I brani vengono aggiunti alla fine della playlist target.</span>
            </div>
          </>
        )}
      </main>

      <footer className="site-footer">
        <span>CREATED FOR YOUR LIBRARY · v{packageJson.version}</span>
        <a href="https://developer.spotify.com/documentation/web-api" target="_blank" rel="noreferrer">
          Spotify Web API <ExternalLink size={12} />
        </a>
      </footer>
    </div>
  );
}