import packageJson from "../package.json";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ArrowDown,
  ArrowRight,
  Download,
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
  Upload,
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
  const [assignments, setAssignments] = useState([]);
  const [step, setStep] = useState(1);
  const [bulkPreview, setBulkPreview] = useState(null);
  const [loadingAccount, setLoadingAccount] = useState(false);
  const [loadingArtists, setLoadingArtists] = useState(false);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [importingConfig, setImportingConfig] = useState(false);

  useEffect(() => {
    if (!notice) return undefined;
    const timeoutId = window.setTimeout(() => setNotice(""), 5000);
    return () => window.clearTimeout(timeoutId);
  }, [notice]);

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
  const sortedOwnedPlaylists = useMemo(
    () =>
      [...ownedPlaylists].sort((a, b) => {
        const selectedOrder =
          Number(sourceIds.includes(b.id)) - Number(sourceIds.includes(a.id));
        return selectedOrder || a.name.localeCompare(b.name, "it", { sensitivity: "base" });
      }),
    [ownedPlaylists, sourceIds]
  );
  const alphabeticalOwnedPlaylists = useMemo(
    () =>
      [...ownedPlaylists].sort((a, b) =>
        a.name.localeCompare(b.name, "it", { sensitivity: "base" })
      ),
    [ownedPlaylists]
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

  const duplicateAssignmentIds = useMemo(() => {
    const seen = new Set();
    const duplicates = new Set();
    assignments.forEach((assignment) => {
      if (!assignment.artistId || !assignment.targetId) return;
      const key = assignment.artistId + "::" + assignment.targetId;
      if (seen.has(key)) duplicates.add(assignment.id);
      else seen.add(key);
    });
    return duplicates;
  }, [assignments]);

  const assignmentsReady =
    assignments.length > 0 &&
    assignments.every(
      (assignment) =>
        artists.some((artist) => artist.id === assignment.artistId) &&
        ownedPlaylists.some((playlist) => playlist.id === assignment.targetId)
    ) &&
    duplicateAssignmentIds.size === 0;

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
      setBulkPreview(null);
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
    setBulkPreview(null);
    setAssignments([]);
  }

  function toggleArtist(id) {
    setArtistIds((current) =>
      current.includes(id)
        ? current.filter((value) => value !== id)
        : [...current, id]
    );
    setBulkPreview(null);
  }

  function toggleAllArtists() {
    setArtistIds((current) =>
      current.length === artists.length ? [] : artists.map((artist) => artist.id)
    );
    setBulkPreview(null);
  }

  function openAssignments() {
    const defaultTargetId =
      ownedPlaylists.some((playlist) => playlist.id === targetId)
        ? targetId
        : alphabeticalOwnedPlaylists[0]?.id || "";
    const nextAssignments = selectedArtists.map((artist, index) => ({
      id: artist.id + "-" + index,
      artistId: artist.id,
      targetId: defaultTargetId,
    }));
    setAssignments(nextAssignments);
    setBulkPreview(null);
    setStep(3);
  }

  function addAssignment() {
    setAssignments((current) => [
      ...current,
      {
        id: "assignment-" + Date.now() + "-" + current.length,
        artistId: "",
        targetId: ownedPlaylists.some((playlist) => playlist.id === targetId)
          ? targetId
          : alphabeticalOwnedPlaylists[0]?.id || "",
      },
    ]);
    setBulkPreview(null);
  }

  function updateAssignment(assignmentId, field, value) {
    setAssignments((current) =>
      current.map((assignment) =>
        assignment.id === assignmentId
          ? { ...assignment, [field]: value }
          : assignment
      )
    );
    setBulkPreview(null);
  }

  function removeAssignment(assignmentId) {
    setAssignments((current) =>
      current.filter((assignment) => assignment.id !== assignmentId)
    );
    setBulkPreview(null);
  }

  async function createBulkPreview() {
    if (!api || !sourceIds.length || !assignmentsReady || loadingArtists) return;

    setLoadingArtists(true);
    setError("");
    setBulkPreview(null);

    try {
      const preparedAssignments = assignments.map((assignment) => {
        const artist = artists.find((item) => item.id === assignment.artistId);
        const target = ownedPlaylists.find((item) => item.id === assignment.targetId);
        if (!artist || !target) {
          throw new Error("Completa tutti gli abbinamenti artista e playlist.");
        }
        return { ...assignment, artist, target };
      });

      const uniqueTargetIds = [...new Set(preparedAssignments.map((item) => item.targetId))];
      const [sourcePages, targetPages] = await Promise.all([
        Promise.all(sourceIds.map((id) => api.getPlaylistItems(id))),
        Promise.all(uniqueTargetIds.map((id) => api.getPlaylistItems(id))),
      ]);

      const sourceTracksByUri = new Map();
      let skippedItems = 0;
      sourcePages.flat().forEach((playlistItem) => {
        const track = getTrackFromPlaylistItem(playlistItem);
        if (!track) {
          skippedItems += 1;
          return;
        }
        if (!sourceTracksByUri.has(track.uri)) {
          sourceTracksByUri.set(track.uri, track);
        }
      });
      const sourceTracks = [...sourceTracksByUri.values()];

      const targetItemsById = new Map();
      uniqueTargetIds.forEach((id, index) => {
        targetItemsById.set(id, targetPages[index] || []);
      });

      const existingUrisByTarget = new Map();
      const reservedUrisByTarget = new Map();
      uniqueTargetIds.forEach((id) => {
        const existingUris = new Set(
          (targetItemsById.get(id) || [])
            .map(getTrackFromPlaylistItem)
            .filter(Boolean)
            .map((track) => track.uri)
        );
        existingUrisByTarget.set(id, existingUris);
        reservedUrisByTarget.set(id, new Set(existingUris));
      });

      const assignmentPreviews = preparedAssignments.map((assignment) => {
        const existingUris = existingUrisByTarget.get(assignment.targetId);
        const reservedUris = reservedUrisByTarget.get(assignment.targetId);
        const tracks = [];
        let alreadyInTarget = 0;
        let coveredByAnotherAssignment = 0;

        sourceTracks.forEach((track) => {
          const matchesArtist = (track.artists || []).some(
            (artist) => artist.id === assignment.artistId
          );
          if (!matchesArtist) return;

          if (reservedUris.has(track.uri)) {
            if (existingUris.has(track.uri)) alreadyInTarget += 1;
            else coveredByAnotherAssignment += 1;
            return;
          }

          reservedUris.add(track.uri);
          tracks.push(track);
        });

        return {
          id: assignment.id,
          artist: assignment.artist,
          target: assignment.target,
          artistId: assignment.artistId,
          targetId: assignment.targetId,
          tracks,
          alreadyInTarget,
          coveredByAnotherAssignment,
        };
      });

      const tracksByTarget = new Map();
      assignmentPreviews.forEach((assignment) => {
        if (!tracksByTarget.has(assignment.targetId)) {
          tracksByTarget.set(assignment.targetId, new Map());
        }
        const targetTracks = tracksByTarget.get(assignment.targetId);
        assignment.tracks.forEach((track) => {
          if (!targetTracks.has(track.uri)) targetTracks.set(track.uri, track);
        });
      });

      const targetPreviews = uniqueTargetIds.map((id) => ({
        targetId: id,
        target: ownedPlaylists.find((playlist) => playlist.id === id),
        tracks: [...(tracksByTarget.get(id)?.values() || [])],
        added: false,
      }));

      setBulkPreview({
        assignments: assignmentPreviews,
        targets: targetPreviews,
        skippedItems,
      });
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setLoadingArtists(false);
    }
  }

  async function addBulkTracks() {
    if (!api || !bulkPreview || adding) return;

    setAdding(true);
    setError("");
    let addedTrackCount = 0;
    let completedPlaylistCount = 0;

    try {
      for (const targetPreview of bulkPreview.targets) {
        if (targetPreview.added || targetPreview.tracks.length === 0) continue;

        // Re-read the destination before writing so retries remain duplicate-safe,
        // including when a previous attempt stopped partway through a 100-track batch.
        const currentItems = await api.getPlaylistItems(targetPreview.targetId);
        const existingUris = new Set(
          currentItems
            .map(getTrackFromPlaylistItem)
            .filter(Boolean)
            .map((track) => track.uri)
        );
        const newUris = targetPreview.tracks
          .filter((track) => !existingUris.has(track.uri))
          .map((track) => track.uri);

        if (newUris.length) {
          await api.addItemsToPlaylist(targetPreview.targetId, newUris);
        }

        addedTrackCount += newUris.length;
        completedPlaylistCount += 1;
        setBulkPreview((current) =>
          current
            ? {
                ...current,
                targets: current.targets.map((target) =>
                  target.targetId === targetPreview.targetId
                    ? { ...target, added: true }
                    : target
                ),
              }
            : current
        );
      }

      const updatedPlaylists = await api.getPlaylists();
      setPlaylists(updatedPlaylists);
      setNotice(
        addedTrackCount > 0
          ? addedTrackCount + " brani aggiunti in " + completedPlaylistCount + " playlist."
          : "Le playlist erano già aggiornate: nessun nuovo brano da aggiungere."
      );
      setSourceIds([]);
      setArtistIds([]);
      setArtists([]);
      setAssignments([]);
      setBulkPreview(null);
      setStep(1);
    } catch (requestError) {
      setError(
        "Operazione interrotta: le playlist già completate sono state mantenute. Puoi riprovare senza creare doppioni. " +
          requestError.message
      );
    } finally {
      setAdding(false);
    }
  }

  function exportConfiguration() {
    if (!user?.id || !sourcePlaylists.length || !assignmentsReady) {
      setError("Completa almeno un abbinamento valido prima di esportare la configurazione.");
      return;
    }

    const configuration = {
      format: "spotify-tools-config",
      schemaVersion: 2,
      exportedAt: new Date().toISOString(),
      spotifyUserId: user.id,
      sourcePlaylists: sourcePlaylists.map((playlist) => ({
        id: playlist.id,
        name: playlist.name,
      })),
      assignments: assignments.map((assignment) => {
        const artist = artists.find((item) => item.id === assignment.artistId);
        const target = ownedPlaylists.find((item) => item.id === assignment.targetId);
        return {
          sourcePlaylists: sourcePlaylists.map((playlist) => ({
            id: playlist.id,
            name: playlist.name,
          })),
          artist: { id: artist.id, name: artist.name },
          targetPlaylist: { id: target.id, name: target.name },
        };
      }),
    };

    const blob = new Blob(
      [JSON.stringify(configuration, null, 2) + "\n"],
      { type: "application/json" }
    );
    const objectUrl = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = objectUrl;
    link.download =
      "spotify-tools-config-" + new Date().toISOString().slice(0, 10) + ".json";
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
    setNotice(
      "Configurazione esportata: " +
        sourcePlaylists.length +
        " playlist sorgenti e " +
        assignments.length +
        " abbinamenti."
    );
    setError("");
  }

  async function importConfiguration(event) {
    const file = event.target.files?.[0];
    if (!file) return;

    setImportingConfig(true);
    setError("");
    setNotice("");

    try {
      if (!api || !user?.id) {
        throw new Error("Accedi a Spotify prima di importare una configurazione.");
      }
      if (file.size > 2 * 1024 * 1024) {
        throw new Error("Il file supera il limite consentito di 2 MB.");
      }

      const configuration = JSON.parse(await file.text());
      if (
        configuration?.format !== "spotify-tools-config" ||
        ![1, 2].includes(configuration?.schemaVersion) ||
        !Array.isArray(configuration.assignments) ||
        (!Array.isArray(configuration.sourcePlaylists) &&
          !configuration.assignments.some((entry) => Array.isArray(entry?.sourcePlaylists)))
      ) {
        throw new Error("Formato non riconosciuto o versione della configurazione non supportata.");
      }
      if (
        configuration.sourcePlaylists.length > 500 ||
        configuration.assignments.length > 1000
      ) {
        throw new Error("La configurazione contiene un numero eccessivo di elementi.");
      }

      const configuredSources = [
        ...(Array.isArray(configuration.sourcePlaylists)
          ? configuration.sourcePlaylists
          : []),
        ...configuration.assignments.flatMap((entry) =>
          Array.isArray(entry?.sourcePlaylists) ? entry.sourcePlaylists : []
        ),
      ];
      const sourceIdsFromFile = [
        ...new Set(
          configuredSources
            .map((playlist) => playlist?.id)
            .filter((id) => typeof id === "string" && id.length > 0)
        ),
      ];
      const availableSources = sourceIdsFromFile
        .map((id) => ownedPlaylists.find((playlist) => playlist.id === id))
        .filter(Boolean);
      const missingSources = sourceIdsFromFile.length - availableSources.length;

      if (!availableSources.length) {
        throw new Error(
          "Nessuna playlist sorgente del file è disponibile tra le playlist di tua proprietà in questo account."
        );
      }

      setLoadingArtists(true);
      const playlistArtists = await Promise.all(
        availableSources.map((playlist) =>
          getPlaylistArtists(api, user.id, playlist)
        )
      );
      const nextArtists = normalizeArtists(playlistArtists.flat());
      const artistById = new Map(nextArtists.map((artist) => [artist.id, artist]));
      const playlistById = new Map(
        ownedPlaylists.map((playlist) => [playlist.id, playlist])
      );
      const importedAssignments = [];
      const seenPairs = new Set();
      let missingArtists = 0;
      let missingTargets = 0;
      let duplicatePairs = 0;

      configuration.assignments.forEach((entry) => {
        const artistId = entry?.artist?.id;
        const targetId = entry?.targetPlaylist?.id;
        if (typeof artistId !== "string" || !artistId || !artistById.has(artistId)) {
          missingArtists += 1;
          return;
        }
        if (typeof targetId !== "string" || !targetId || !playlistById.has(targetId)) {
          missingTargets += 1;
          return;
        }

        const pairKey = artistId + "::" + targetId;
        if (seenPairs.has(pairKey)) {
          duplicatePairs += 1;
          return;
        }
        seenPairs.add(pairKey);
        importedAssignments.push({
          id: "import-" + importedAssignments.length + "-" + artistId + "-" + targetId,
          artistId,
          targetId,
        });
      });

      setSourceIds(availableSources.map((playlist) => playlist.id));
      setArtists(nextArtists);
      setArtistIds([...new Set(importedAssignments.map((item) => item.artistId))]);
      setAssignments(importedAssignments);
      setTargetId(
        importedAssignments[0]?.targetId ||
          alphabeticalOwnedPlaylists[0]?.id ||
          targetId
      );
      setBulkPreview(null);
      setArtistSearch("");
      setStep(importedAssignments.length ? 3 : 2);

      const warnings = [];
      if (missingSources) warnings.push(missingSources + " playlist sorgenti non disponibili");
      if (missingArtists) warnings.push(missingArtists + " associazioni con artista non trovato");
      if (missingTargets) warnings.push(missingTargets + " associazioni con playlist destinazione non trovata");
      if (duplicatePairs) warnings.push(duplicatePairs + " associazioni duplicate ignorate");
      if (
        configuration.spotifyUserId &&
        configuration.spotifyUserId !== user.id
      ) {
        warnings.push("file creato con un altro account Spotify");
      }

      setNotice(
        "Configurazione importata: " +
          availableSources.length +
          " playlist sorgenti e " +
          importedAssignments.length +
          " abbinamenti." +
          (warnings.length ? " Attenzione: " + warnings.join("; ") + "." : "")
      );
    } catch (importError) {
      setError("Importazione non riuscita: " + importError.message);
    } finally {
      setLoadingArtists(false);
      setImportingConfig(false);
      event.target.value = "";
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
    setAssignments([]);
    setBulkPreview(null);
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
          <span>spotify{" "}<span className="brand-muted">tools</span></span>
        </a>
        <div className="topbar-right">
          <div className="topbar-meta">
            <span className="app-version">CREATED FOR YOUR LIBRARY · v{packageJson.version}</span>
            <a
              className="api-reference"
              href="https://developer.spotify.com/documentation/web-api"
              target="_blank"
              rel="noreferrer"
            >
              Spotify Web API <ExternalLink size={12} />
            </a>
          </div>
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
                      if (index === 2 && assignments.length) setStep(3);
                    }}
                  >
                    {index === 2 ? (
                      <span className="step-index">
                        {step > index + 1 ? <Check size={14} /> : number}
                      </span>
                    ) : (
                      <span className="step-count-pill">
                        {index === 0
                          ? `${sourceIds.length} selezionate`
                          : `${artistIds.length} selezionati`}
                      </span>
                    )}
                    <span className="step-label">{label}</span>
                  </button>
                )
              )}
            </nav>

            <div className="configuration-toolbar">
              <div className="configuration-copy">
                <strong>Configurazioni</strong>
                <span>Salva e riutilizza playlist sorgenti e abbinamenti artista/playlist</span>
              </div>
              <div className="configuration-actions">
                <label
                  className={
                    "secondary-button configuration-import" +
                    ((!api || loadingAccount || importingConfig) ? " configuration-disabled" : "")
                  }
                >
                  {importingConfig ? <LoaderCircle className="spin" size={15} /> : <Upload size={15} />}
                  Importa
                  <input
                    className="configuration-file-input"
                    type="file"
                    accept=".json,application/json"
                    disabled={!api || loadingAccount || importingConfig}
                    onChange={importConfiguration}
                    aria-label="Importa configurazione Spotify Tools"
                  />
                </label>
                <button
                  className="secondary-button"
                  disabled={!assignmentsReady || importingConfig || loadingArtists}
                  onClick={exportConfiguration}
                >
                  <Download size={15} /> Esporta
                </button>
              </div>
            </div>

            {notice && (
              <div className="notice toast-notice" role="status" aria-live="polite">
                <CheckCircle2 size={18} />
                <span>{notice}</span>
                <button onClick={() => setNotice("")} aria-label="Chiudi notifica">
                  <X size={16} />
                </button>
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
                <div className="panel-top-actions">
                  <button
                    className="primary-button"
                    disabled={!sourceIds.length || loadingAccount}
                    onClick={() => setStep(2)}
                  >
                    Scegli gli artisti <ArrowRight size={16} />
                  </button>
                </div>

                {loadingAccount ? (
                  <div className="loading-state"><LoaderCircle className="spin" /> Caricamento libreria…</div>
                ) : ownedPlaylists.length === 0 ? (
                  <div className="empty-state">Non sono state trovate playlist di tua proprietà.</div>
                ) : (
                  <>
                    <div className="playlist-grid">
                      {sortedOwnedPlaylists.map((playlist) => (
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
                <div className="panel-top-actions">
                  <button
                    className="primary-button"
                    disabled={!artistIds.length || loadingArtists}
                    onClick={openAssignments}
                  >
                    Configura abbinamenti <ArrowRight size={16} />
                  </button>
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
                        onClick={openAssignments}
                      >
                        Configura abbinamenti <ArrowRight size={16} />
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
                    <h2>Abbina artisti e playlist</h2>
                    <p>Crea un abbinamento per ogni artista e playlist di destinazione. Puoi gestirne anche 10 o 20 insieme.</p>
                  </div>
                  <span className="count-pill">{assignments.length} abbinamenti</span>
                </div>
                <div className="panel-top-actions">
                  <div className="bulk-actions">
                    <button
                      className="primary-button"
                      disabled={!assignmentsReady || loadingArtists || adding}
                      onClick={createBulkPreview}
                    >
                      {loadingArtists ? <LoaderCircle className="spin" size={16} /> : "Genera tutte le anteprime"}
                    </button>
                    {bulkPreview && (
                      <button
                        className="primary-button spotify-button"
                        disabled={
                          adding ||
                          bulkPreview.targets.every(
                            (target) => target.added || target.tracks.length === 0
                          )
                        }
                        onClick={addBulkTracks}
                      >
                        {adding ? <LoaderCircle className="spin" size={16} /> : <Plus size={16} />}
                        Aggiungi tutto
                      </button>
                    )}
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
                    <span>ARTISTI DISPONIBILI</span>
                    <strong>{artists.length}</strong>
                    <small>{artistIds.length} selezionati nel passaggio precedente</small>
                  </div>
                </div>

                <div className="bulk-toolbar">
                  <div>
                    <strong>Abbinamenti</strong>
                    <p>La stessa traccia verrà inserita una sola volta nella stessa playlist, anche se corrisponde a più artisti.</p>
                  </div>
                  <button className="secondary-button" onClick={addAssignment}>
                    <Plus size={15} /> Aggiungi abbinamento
                  </button>
                </div>

                <div className="assignment-list">
                  {assignments.map((assignment, index) => {
                    const assignmentPreview = bulkPreview?.assignments.find(
                      (item) => item.id === assignment.id
                    );
                    const isDuplicate = duplicateAssignmentIds.has(assignment.id);
                    return (
                      <article
                        className={"assignment-row" + (isDuplicate ? " assignment-row-invalid" : "")}
                        key={assignment.id}
                      >
                        <div className="assignment-index">{String(index + 1).padStart(2, "0")}</div>
                        <div className="assignment-fields">
                          <div>
                            <label className="field-label" htmlFor={"artist-" + assignment.id}>ARTISTA</label>
                            <div className="target-select-wrap">
                              <select
                                id={"artist-" + assignment.id}
                                value={assignment.artistId}
                                onChange={(event) =>
                                  updateAssignment(assignment.id, "artistId", event.target.value)
                                }
                              >
                                <option value="">Seleziona un artista</option>
                                {artists.map((artist) => (
                                  <option key={artist.id} value={artist.id}>{artist.name}</option>
                                ))}
                              </select>
                              <ChevronDown size={17} />
                            </div>
                          </div>
                          <div>
                            <label className="field-label" htmlFor={"playlist-" + assignment.id}>PLAYLIST DESTINAZIONE</label>
                            <div className="target-select-wrap">
                              <select
                                id={"playlist-" + assignment.id}
                                value={assignment.targetId}
                                onChange={(event) =>
                                  updateAssignment(assignment.id, "targetId", event.target.value)
                                }
                              >
                                <option value="">Seleziona una playlist</option>
                                {alphabeticalOwnedPlaylists.map((playlist) => (
                                  <option key={playlist.id} value={playlist.id}>{playlist.name}</option>
                                ))}
                              </select>
                              <ChevronDown size={17} />
                            </div>
                          </div>
                        </div>
                        <button
                          className="assignment-remove"
                          type="button"
                          title="Rimuovi abbinamento"
                          aria-label={"Rimuovi abbinamento " + (index + 1)}
                          onClick={() => removeAssignment(assignment.id)}
                        >
                          <X size={16} />
                        </button>

                        {isDuplicate && (
                          <p className="assignment-warning">
                            Questo abbinamento artista/playlist è già presente.
                          </p>
                        )}
                        {assignmentPreview && (
                          <div className="assignment-preview">
                            <div>
                              <strong>{assignmentPreview.tracks.length} brani nuovi</strong>
                              <span>
                                {assignmentPreview.alreadyInTarget} già presenti
                                {assignmentPreview.coveredByAnotherAssignment > 0
                                  ? " · " + assignmentPreview.coveredByAnotherAssignment + " già coperti da un altro abbinamento"
                                  : ""}
                              </span>
                            </div>
                            {assignmentPreview.tracks.length > 0 && (
                              <p>
                                {assignmentPreview.tracks.slice(0, 4).map((track) => track.name).join(" · ")}
                                {assignmentPreview.tracks.length > 4
                                  ? " · +" + (assignmentPreview.tracks.length - 4) + " altri"
                                  : ""}
                              </p>
                            )}
                          </div>
                        )}
                      </article>
                    );
                  })}
                </div>

                {bulkPreview && (
                  <div className="preview-box bulk-preview-summary">
                    <div className="preview-header">
                      <div>
                        <span className="section-kicker">ANTEPRIMA BULK</span>
                        <h3>
                          {bulkPreview.assignments.length} abbinamenti ·{" "}
                          {bulkPreview.targets.reduce((total, target) => total + target.tracks.length, 0)} brani unici
                        </h3>
                      </div>
                    </div>
                    <div className="bulk-target-list">
                      {bulkPreview.targets.map((target) => (
                        <div className="bulk-target-row" key={target.targetId}>
                          <span>{target.target?.name || "Playlist"}</span>
                          <strong>{target.tracks.length} brani</strong>
                          {target.added && <span className="bulk-added">Completata</span>}
                          {!target.added && target.tracks.length === 0 && <span>Già aggiornata</span>}
                        </div>
                      ))}
                    </div>
                    <p className="preview-footnote">
                      I duplicati tra sorgenti, quelli già presenti nelle destinazioni e quelli coperti da un altro abbinamento sono esclusi.
                      {bulkPreview.skippedItems > 0
                        ? " " + bulkPreview.skippedItems + " elementi locali, non musicali o non disponibili esclusi."
                        : ""}
                    </p>
                  </div>
                )}

                <div className="panel-footer bulk-panel-footer">
                  <button
                    className="secondary-button"
                    onClick={() => {
                      setBulkPreview(null);
                      setStep(2);
                    }}
                  >
                    Indietro
                  </button>
                  <div className="bulk-actions">
                    <button
                      className="primary-button"
                      disabled={!assignmentsReady || loadingArtists || adding}
                      onClick={createBulkPreview}
                    >
                      {loadingArtists ? <LoaderCircle className="spin" size={16} /> : "Genera tutte le anteprime"}
                    </button>
                    {bulkPreview && (
                      <button
                        className="primary-button spotify-button"
                        disabled={
                          adding ||
                          bulkPreview.targets.every(
                            (target) => target.added || target.tracks.length === 0
                          )
                        }
                        onClick={addBulkTracks}
                      >
                        {adding ? <LoaderCircle className="spin" size={16} /> : <Plus size={16} />}
                        Aggiungi tutto
                      </button>
                    )}
                  </div>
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

    </div>
  );
}