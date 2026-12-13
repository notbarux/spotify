import packageJson from "../package.json";
import PlaylistOptimizer from "./PlaylistOptimizer";
import { formatDate } from "./date";
import { useCallback, useEffect, useMemo, useState, type ChangeEvent } from "react";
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
  LoaderCircle,
  LogOut,
  Plus,
  Search,
  ShieldCheck,
  Upload,
  X,
} from "lucide-react";
import {
  beginSpotifyLogin,
  completeSpotifyLogin,
  getTrackFromPlaylistItem,
  getArtistsFromPlaylistItem,
  refreshSpotifyToken,
  SpotifyApi,
} from "./spotify";
import type {
  Assignment,
  AssignmentPreview,
  BulkPreview,
  SpotifyArtist,
  SpotifyImage,
  SpotifyPlaylist,
  SpotifySession,
  SpotifyTrack,
  SpotifyUser,
  TargetPreview,
} from "./types";

interface ImportedPlaylistReference {
  id?: unknown;
  name?: unknown;
}

interface ImportedConfigurationAssignment {
  sourcePlaylists?: Array<ImportedPlaylistReference | null>;
  artist?: { id?: unknown; name?: unknown } | null;
  targetPlaylist?: { id?: unknown; name?: unknown } | null;
}

interface ImportedConfiguration {
  format?: unknown;
  schemaVersion?: unknown;
  sourcePlaylists?: Array<ImportedPlaylistReference | null>;
  assignments: Array<ImportedConfigurationAssignment | null>;
  spotifyUserId?: unknown;
}

const SESSION_KEY = "spotify-tools-session";

function getStoredSession(): SpotifySession | null {
  try {
    const value = JSON.parse(sessionStorage.getItem(SESSION_KEY) || "null") as SpotifySession | null;
    return value?.expiresAt > Date.now() ? value : null;
  } catch {
    return null;
  }
}

const ARTIST_CACHE_PREFIX = "spotify-tools-artists-cache:v1:";
const ARTIST_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
interface ArtistCacheEntry {
  snapshotId: string;
  cachedAt: number;
  artists: SpotifyArtist[];
}

const pendingArtistRequests = new Map<string, Promise<SpotifyArtist[]>>();

function normalizeArtists(artists: SpotifyArtist[] | null | undefined): SpotifyArtist[] {
  const artistsById = new Map<string, SpotifyArtist>();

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

function readCachedPlaylistArtists(userId: string, playlist: SpotifyPlaylist): SpotifyArtist[] | null {
  if (!userId || !playlist?.id || !playlist.snapshot_id) return null;

  try {
    const storageKey = ARTIST_CACHE_PREFIX + userId;
    const cache = JSON.parse(localStorage.getItem(storageKey) || "{}") as Record<string, ArtistCacheEntry>;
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

function writeCachedPlaylistArtists(userId: string, playlist: SpotifyPlaylist, artists: SpotifyArtist[]): void {
  if (!userId || !playlist?.id || !playlist.snapshot_id) return;

  try {
    const storageKey = ARTIST_CACHE_PREFIX + userId;
    const cache = JSON.parse(localStorage.getItem(storageKey) || "{}") as Record<string, ArtistCacheEntry>;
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

async function getPlaylistArtists(api: SpotifyApi, userId: string, playlist: SpotifyPlaylist): Promise<SpotifyArtist[]> {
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
    const artistsById = new Map<string, SpotifyArtist>();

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

function Cover({ images, label, small = false }: { images?: SpotifyImage[]; label?: string; small?: boolean }) {
  const image = images?.[0]?.url;
  return (
    <div className={small ? "cover cover-small" : "cover"}>
      {image ? <img src={image} alt={label || ""} /> : <Disc3 size={small ? 17 : 23} />}
    </div>
  );
}

function formatTrackDuration(durationMs?: number): string {
  if (typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs < 0) {
    return "";
  }

  const totalSeconds = Math.floor(durationMs / 1000);
  const seconds = String(totalSeconds % 60).padStart(2, "0");
  const totalMinutes = Math.floor(totalSeconds / 60);
  if (totalMinutes >= 60) {
    const hours = Math.floor(totalMinutes / 60);
    const minutes = String(totalMinutes % 60).padStart(2, "0");
    return hours + ":" + minutes + ":" + seconds;
  }
  return totalMinutes + ":" + seconds;
}

function escapeCsvCell(value: string | number | null | undefined): string {
  return '"' + String(value ?? "").replace(/"/g, '""') + '"';
}

export default function App() {
  const [session, setSession] = useState<SpotifySession | null>(getStoredSession);
  const [user, setUser] = useState<SpotifyUser | null>(null);
  const [playlists, setPlaylists] = useState<SpotifyPlaylist[]>([]);
  const [sourceIds, setSourceIds] = useState<string[]>([]);
  const [targetId, setTargetId] = useState<string>("");
  const [artists, setArtists] = useState<SpotifyArtist[]>([]);
  const [artistIds, setArtistIds] = useState<string[]>([]);
  const [artistSearch, setArtistSearch] = useState<string>("");
  const [assignments, setAssignments] = useState<Assignment[]>([]);
  const [step, setStep] = useState<number>(1);
  const [bulkPreview, setBulkPreview] = useState<BulkPreview | null>(null);
  const [loadingAccount, setLoadingAccount] = useState(false);
  const [loadingArtists, setLoadingArtists] = useState(false);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [importingConfig, setImportingConfig] = useState(false);
  const [exportingPlaylistId, setExportingPlaylistId] = useState<string | null>(null);
  const [duplicatePlaylistId, setDuplicatePlaylistId] = useState("");
  const [duplicateResults, setDuplicateResults] = useState<Array<{ type: "isrc" | "metadata"; key: string; tracks: SpotifyTrack[] }>>([]);
  const [scanningDuplicates, setScanningDuplicates] = useState(false);
  const [activeFeature, setActiveFeature] = useState<"artists" | "export" | "duplicates" | "optimizer">("artists");

  useEffect(() => {
    if (!notice) return undefined;
    const timeoutId = window.setTimeout(() => setNotice(""), 5000);
    return () => window.clearTimeout(timeoutId);
  }, [notice]);

  useEffect(() => {
    document.title =
      activeFeature === "artists"
        ? "Spotify Tools — Artists Playlists"
        : activeFeature === "export"
          ? "Spotify Tools — Playlist Export"
          : activeFeature === "duplicates"
            ? "Spotify Tools — Duplicate Finder"
            : "Spotify Tools — Playlist Optimizer";
  }, [activeFeature]);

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
    const seen = new Set<string>();
    const duplicates = new Set<string>();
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

  const loadAccount = useCallback(async (spotifyApi: SpotifyApi) => {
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

  function toggleSource(id: string): void {
    setSourceIds((current) =>
      current.includes(id)
        ? current.filter((value) => value !== id)
        : [...current, id]
    );
    setBulkPreview(null);
    setAssignments([]);
  }

  async function exportPlaylistCsv(playlist: SpotifyPlaylist): Promise<void> {
    if (!api || exportingPlaylistId) return;

    setExportingPlaylistId(playlist.id);
    setError("");
    setNotice("");

    try {
      const playlistItems = await api.getPlaylistItems(playlist.id);
      const csvRows: string[][] = [[
        "Titolo",
        "Spotify ID",
        "ISRC",
        "Artista",
        "Album",
        "Durata",
        "Data di uscita",
      ]];
      let skippedItems = 0;

      playlistItems.forEach((playlistItem) => {
        const track = getTrackFromPlaylistItem(playlistItem);
        if (!track) {
          skippedItems += 1;
          return;
        }

        csvRows.push([
          track.name || "",
          track.id || "",
          track.external_ids?.isrc || "",
          (track.artists || []).map((artist) => artist.name).join(", "),
          track.album?.name || "",
          formatTrackDuration(track.duration_ms),
          formatDate(track.album?.release_date, ""),
        ]);
      });

      const csvContent =
        "\uFEFF" +
        csvRows
          .map((row) => row.map(escapeCsvCell).join(","))
          .join("\r\n");
      const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8" });
      const objectUrl = URL.createObjectURL(blob);
      const link = document.createElement("a");
      const safePlaylistName =
        playlist.name.replace(/[<>:"/\\|?*\u0000-\u001F]/g, "-").trim() || "playlist";
      link.href = objectUrl;
      link.download = safePlaylistName + ".csv";
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);

      const exportedTracks = csvRows.length - 1;
      setNotice(
        exportedTracks +
          " brani esportati da “" +
          playlist.name +
          "” in CSV." +
          (skippedItems
            ? " " + skippedItems + " elementi locali, non musicali o non disponibili esclusi."
            : "")
      );
    } catch (exportError) {
      setError("Esportazione CSV non riuscita: " + exportError.message);
    } finally {
      setExportingPlaylistId(null);
    }
  }

  function toggleArtist(id: string): void {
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

  function updateAssignment(assignmentId: string, field: "artistId" | "targetId", value: string): void {
    setAssignments((current) =>
      current.map((assignment) =>
        assignment.id === assignmentId
          ? { ...assignment, [field]: value }
          : assignment
      )
    );
    setBulkPreview(null);
  }

  function removeAssignment(assignmentId: string): void {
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

      const sourceTracksByUri = new Map<string, SpotifyTrack>();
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

      const targetItemsById = new Map<string, import("./types").SpotifyPlaylistItem[]>();
      uniqueTargetIds.forEach((id, index) => {
        targetItemsById.set(id, targetPages[index] || []);
      });

      const existingUrisByTarget = new Map<string, Set<string>>();
      const reservedUrisByTarget = new Map<string, Set<string>>();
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

      const assignmentPreviews: AssignmentPreview[] = preparedAssignments.map((assignment) => {
        const existingUris = existingUrisByTarget.get(assignment.targetId);
        const reservedUris = reservedUrisByTarget.get(assignment.targetId);
        const tracks: SpotifyTrack[] = [];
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

      const tracksByTarget = new Map<string, Map<string, SpotifyTrack>>();
      assignmentPreviews.forEach((assignment) => {
        if (!tracksByTarget.has(assignment.targetId)) {
          tracksByTarget.set(assignment.targetId, new Map<string, SpotifyTrack>());
        }
        const targetTracks = tracksByTarget.get(assignment.targetId);
        assignment.tracks.forEach((track) => {
          if (!targetTracks.has(track.uri)) targetTracks.set(track.uri, track);
        });
      });

      const targetPreviews: TargetPreview[] = uniqueTargetIds.map((id) => ({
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

  async function importConfiguration(event: ChangeEvent<HTMLInputElement>): Promise<void> {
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

      const configuration = JSON.parse(await file.text()) as ImportedConfiguration;
      if (
        configuration?.format !== "spotify-tools-config" ||
        (configuration?.schemaVersion !== 1 && configuration?.schemaVersion !== 2) ||
        !Array.isArray(configuration.assignments) ||
        (!Array.isArray(configuration.sourcePlaylists) &&
          !configuration.assignments.some((entry) => Array.isArray(entry?.sourcePlaylists)))
      ) {
        throw new Error("Formato non riconosciuto o versione della configurazione non supportata.");
      }
      if (
        (configuration.sourcePlaylists?.length ?? 0) > 500 ||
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
      const artistById = new Map<string, SpotifyArtist>(
        nextArtists.map((artist): [string, SpotifyArtist] => [artist.id, artist])
      );
      const playlistById = new Map<string, SpotifyPlaylist>(
        ownedPlaylists.map((playlist): [string, SpotifyPlaylist] => [playlist.id, playlist])
      );
      const importedAssignments: Assignment[] = [];
      const seenPairs = new Set<string>();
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


  async function findPlaylistDuplicates(playlist: SpotifyPlaylist): Promise<void> {
    if (!api || scanningDuplicates) return;
    setDuplicatePlaylistId(playlist.id);
    setDuplicateResults([]);
    setScanningDuplicates(true);
    setError("");
    setNotice("");
    try {
      const items = await api.getPlaylistItems(playlist.id);
      const tracks = items.map(getTrackFromPlaylistItem).filter((track): track is SpotifyTrack => Boolean(track));
      const byIsrc = new Map<string, SpotifyTrack[]>();
      const byMetadata = new Map<string, SpotifyTrack[]>();
      const normalize = (value: string) => value.normalize("NFKC").trim().toLocaleLowerCase("it").replace(/\\s+/g, " ");
      tracks.forEach((track) => {
        const isrc = track.external_ids?.isrc?.trim().toUpperCase();
        if (isrc) byIsrc.set(isrc, [...(byIsrc.get(isrc) || []), track]);
        const title = normalize(track.name || "");
        const artist = (track.artists || []).map((item) => normalize(item.name || "")).filter(Boolean).sort().join("|");
        if (title && artist) {
          const key = title + "::" + artist;
          byMetadata.set(key, [...(byMetadata.get(key) || []), track]);
        }
      });
      const groups: Array<{ type: "isrc" | "metadata"; key: string; tracks: SpotifyTrack[] }> = [];
      const addGroups = (source: Map<string, SpotifyTrack[]>, type: "isrc" | "metadata") => {
        source.forEach((matches, key) => {
          const distinct = [...new Map(matches.map((track) => [track.id, track])).values()];
          if (distinct.length > 1) groups.push({ type, key, tracks: distinct });
        });
      };
      addGroups(byIsrc, "isrc");
      addGroups(byMetadata, "metadata");
      groups.sort((a, b) => a.type.localeCompare(b.type) || a.key.localeCompare(b.key));
      setDuplicateResults(groups);
      setNotice(
        groups.length
          ? "Analisi completata: " + groups.length + " gruppi di possibili duplicati trovati."
          : "Analisi completata: nessun duplicato trovato."
      );
    } catch (scanError) {
      setError("Analisi duplicati non riuscita: " + scanError.message);
    } finally {
      setScanningDuplicates(false);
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
          <span className="brand-wordmark"><span>spotify</span><span className="brand-muted">tools</span></span>
        </a>
        {session && (
          <nav className="feature-navigation-navbar" aria-label="Funzionalità">
            <button type="button" className={activeFeature === "artists" ? "active" : ""} aria-pressed={activeFeature === "artists"} onClick={() => setActiveFeature("artists")}>Artists Playlists</button>
            <button type="button" className={activeFeature === "export" ? "active" : ""} aria-pressed={activeFeature === "export"} onClick={() => setActiveFeature("export")}>Playlist Export</button>
            <button type="button" className={activeFeature === "duplicates" ? "active" : ""} aria-pressed={activeFeature === "duplicates"} onClick={() => setActiveFeature("duplicates")}>Duplicate Finder</button>
            <button type="button" className={activeFeature === "optimizer" ? "active" : ""} aria-pressed={activeFeature === "optimizer"} onClick={() => setActiveFeature("optimizer")}>Playlist Optimizer</button>
          </nav>
        )}
        <div className="topbar-right">
          <div className="topbar-meta">
            <span className="app-version">v{packageJson.version}</span>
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
              <button className="logout-button" title="Disconnetti" onClick={logout}>
                <LogOut size={15} />
                <span>Logout</span>
              </button>
            </div>
          )}
        </div>
      </header>

      <main className={!session ? "login-main" : undefined}>
        {!session ? (
          <section className="welcome">
            <button className="spotify-button login-button" onClick={login}>
              <span className="spotify-glyph">●</span>
              Accedi con Spotify
              <ArrowRight size={17} />
            </button>
            <div className="privacy-note">
              <ShieldCheck size={15} />
              Accesso diretto con Spotify. Nessuna password viene memorizzata.
            </div>
            {error && <div className="error-banner"><CircleAlert size={18} />{error}</div>}
          </section>
        ) : (
          <>
            <nav className="feature-navigation feature-navigation-mobile" aria-label="Funzionalità">
              <button
                type="button"
                className={`feature-navigation-item ${activeFeature === "artists" ? "active" : ""}`}
                aria-pressed={activeFeature === "artists"}
                onClick={() => setActiveFeature("artists")}
              >
                <span className="feature-navigation-copy">
                  <strong>Artists Playlists</strong>
                  <small>Organizza i brani per artista</small>
                </span>
              </button>
              <button
                type="button"
                className={`feature-navigation-item ${activeFeature === "export" ? "active" : ""}`}
                aria-pressed={activeFeature === "export"}
                onClick={() => setActiveFeature("export")}
              >
                <span className="feature-navigation-copy">
                  <strong>Playlist Export</strong>
                  <small>Esporta le playlist in CSV</small>
                </span>
              </button>
              <button
                type="button"
                className={`feature-navigation-item ${activeFeature === "duplicates" ? "active" : ""}`}
                aria-pressed={activeFeature === "duplicates"}
                onClick={() => setActiveFeature("duplicates")}
              >
                <span className="feature-navigation-copy">
                  <strong>Duplicate Finder</strong>
                  <small>Trova brani duplicati</small>
                </span>
              </button>
              <button
                type="button"
                className={`feature-navigation-item ${activeFeature === "optimizer" ? "active" : ""}`}
                aria-pressed={activeFeature === "optimizer"}
                onClick={() => setActiveFeature("optimizer")}
              >
                <span className="feature-navigation-copy">
                  <strong>Playlist Optimizer</strong>
                  <small>Analizza e sostituisci versioni</small>
                </span>
              </button>
            </nav>

            <section className="feature-description" aria-live="polite">
              <p>
                {activeFeature === "artists"
                  ? "Organizza i brani per artista: seleziona le playlist sorgente, scegli gli artisti e crea raccolte dedicate."
                  : activeFeature === "export"
                    ? "Esporta le tue playlist in CSV con i principali metadati dei brani, pronti da consultare o elaborare."
                    : activeFeature === "duplicates"
                      ? "Seleziona una playlist per individuare brani con lo stesso ISRC oppure con titolo e artisti uguali ma Spotify ID differenti."
                      : "Analizza le playlist, individua versioni alternative dei brani e prepara sostituzioni controllate."}
              </p>
            </section>

            {activeFeature === "artists" ? (
              <>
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
                    <span className="step-label">{label}</span>
                    {index !== 2 && (
                      <span className="step-count-pill">
                        {index === 0 ? sourceIds.length : artistIds.length}
                      </span>
                    )}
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
                <div className="panel-heading panel-heading-split">
                  <div className="panel-heading-copy">
                    <h2>Scegli le playlist sorgente</h2>
                    <p>Seleziona una o più playlist di tua proprietà da cui leggere i brani.</p>
                  </div>
                  <div className="panel-heading-actions">
                    <span className="list-count">{ownedPlaylists.length} playlist disponibili</span>
                    <button
                      className="primary-button"
                      disabled={!sourceIds.length || loadingAccount}
                      onClick={() => setStep(2)}
                    >
                      Scegli gli artisti <ArrowRight size={16} />
                    </button>
                  </div>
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
                  </>
                )}
              </section>
            )}

            {step === 2 && (
              <section className="workflow-panel">
                <div className="panel-heading panel-heading-split">
                  <div className="panel-heading-copy">
                    <h2>Quali artisti vuoi ascoltare?</h2>
                    <p>Gli artisti vengono raccolti dai brani delle playlist selezionate.</p>
                  </div>
                  <div className="panel-heading-actions">
                    <button
                      className="primary-button"
                      disabled={!artistIds.length || loadingArtists}
                      onClick={openAssignments}
                    >
                      Configura abbinamenti <ArrowRight size={16} />
                    </button>
                  </div>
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

                  </>
                )}
              </section>
            )}

            {step === 3 && (
              <section className="workflow-panel">
                <div className="panel-heading panel-heading-split">
                  <div className="panel-heading-copy">
                    <h2>Abbina artisti e playlist</h2>
                    <p>Crea un abbinamento per ogni artista e playlist di destinazione. Puoi gestirne anche 10 o 20 insieme.</p>
                  </div>
                  <div className="bulk-actions panel-heading-actions">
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
                        <div className="assignment-control-row">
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
                        </div>

                        {isDuplicate && (
                          <p className="assignment-warning">
                            Questo abbinamento artista/playlist è già presente.
                          </p>
                        )}
                        {assignmentPreview && (
                          <div className="assignment-preview">
                            <div>
                              <strong className={assignmentPreview.tracks.length > 0 ? "new-tracks-count" : ""}>{assignmentPreview.tracks.length} brani nuovi</strong>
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

              </section>
            )}
              </>
            ) : activeFeature === "export" ? (
              <>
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

                <section className="workflow-panel">
                  <div className="panel-heading panel-heading-split">
                    <div className="panel-heading-copy">
                      <h2>Esporta una playlist</h2>
                      <p>Il CSV contiene titolo, artista, album, durata e data di uscita di ogni brano.</p>
                    </div>
                    <div className="panel-heading-actions">
                      <span className="list-count">{ownedPlaylists.length} playlist disponibili</span>
                    </div>
                  </div>

                  {loadingAccount ? (
                    <div className="loading-state"><LoaderCircle className="spin" /> Caricamento libreria…</div>
                  ) : ownedPlaylists.length === 0 ? (
                    <div className="empty-state">Non sono state trovate playlist di tua proprietà.</div>
                  ) : (
                    <div className="playlist-grid playlist-export-grid">
                      {sortedOwnedPlaylists.map((playlist) => (
                        <article className="playlist-card export-playlist-card" key={playlist.id}>
                          <Cover images={playlist.images} label={playlist.name} />
                          <div className="playlist-meta">
                            <strong>{playlist.name}</strong>
                            <span>{playlist.items?.total ?? playlist.tracks?.total ?? "—"} brani</span>
                          </div>
                          <button
                            type="button"
                            className="playlist-export-button"
                            disabled={!api || exportingPlaylistId !== null}
                            onClick={() => exportPlaylistCsv(playlist)}
                            title={`Esporta “${playlist.name}” in CSV`}
                            aria-label={`Esporta la playlist ${playlist.name} in CSV`}
                            aria-busy={exportingPlaylistId === playlist.id}
                          >
                            {exportingPlaylistId === playlist.id
                              ? <LoaderCircle className="spin" size={17} />
                              : <Download size={17} />}
                          </button>
                        </article>
                      ))}
                    </div>
                  )}
                </section>
              </>

            ) : activeFeature === "duplicates" ? (
              <>
                {notice && (
                  <div className="notice toast-notice" role="status" aria-live="polite">
                    <CheckCircle2 size={18} /><span>{notice}</span>
                    <button onClick={() => setNotice("")} aria-label="Chiudi notifica"><X size={16} /></button>
                  </div>
                )}
                {error && (
                  <div className="error-banner">
                    <CircleAlert size={18} /><span>{error}</span>
                    <button onClick={() => setError("")}><X size={16} /></button>
                  </div>
                )}
                <section className="workflow-panel">
                  <div className="panel-heading panel-heading-split">
                    <div className="panel-heading-copy">
                      <h2>Duplicate Finder</h2>
                      <p>Analizza una playlist e confronta ISRC, titolo, artisti e Spotify ID. I brani vengono solo letti: nessuna modifica alla playlist.</p>
                    </div>
                    <span className="list-count">{ownedPlaylists.length} playlist disponibili</span>
                  </div>
                  {loadingAccount ? (
                    <div className="loading-state"><LoaderCircle className="spin" /> Caricamento libreria…</div>
                  ) : ownedPlaylists.length === 0 ? (
                    <div className="empty-state">Non sono state trovate playlist di tua proprietà.</div>
                  ) : (
                    <div className="duplicate-playlist-grid">
                      {sortedOwnedPlaylists.map((playlist) => (
                        <button
                          type="button"
                          key={playlist.id}
                          className={`playlist-card ${duplicatePlaylistId === playlist.id ? "selected" : ""}`}
                          disabled={scanningDuplicates}
                          onClick={() => findPlaylistDuplicates(playlist)}
                        >
                          <Cover images={playlist.images} label={playlist.name} />
                          <div className="playlist-meta">
                            <strong>{playlist.name}</strong>
                            <span>{playlist.items?.total ?? playlist.tracks?.total ?? "—"} brani</span>
                          </div>
                          <span className="duplicate-scan-action">
                            {scanningDuplicates && duplicatePlaylistId === playlist.id
                              ? <LoaderCircle className="spin" size={16} />
                              : "Analizza"}
                          </span>
                        </button>
                      ))}
                    </div>
                  )}
                </section>
                {duplicateResults.length > 0 && (
                  <section className="workflow-panel duplicate-results">
                    <div className="panel-heading">
                      <div className="panel-heading-copy">
                        <h2>{duplicateResults.length} gruppi di duplicati</h2>
                        <p>Ogni gruppo contiene versioni con Spotify ID distinti. Uno stesso gruppo può corrispondere a entrambe le regole.</p>
                      </div>
                    </div>
                    {duplicateResults.map((group, index) => (
                      <article className="duplicate-group" key={group.type + group.key}>
                        <div className="duplicate-group-heading">
                          <strong>{String(index + 1).padStart(2, "0")} · {group.type === "isrc" ? "ISRC uguale" : "Titolo e artista uguali"}</strong>
                          <span>{group.tracks.length} versioni</span>
                        </div>
                        {group.type === "isrc" && <code className="duplicate-isrc">{group.key}</code>}
                        {group.tracks.map((track) => (
                          <div className="duplicate-track" key={track.id}>
                            <Cover images={track.album?.images} label={track.name} small />
                            <div className="duplicate-track-copy">
                              <strong>{track.name}</strong>
                              <span>{(track.artists || []).map((artist) => artist.name).join(", ")} · {track.album?.name || "Album sconosciuto"}</span>
                              <code>Spotify ID: {track.id}</code>
                            </div>
                            {track.external_urls?.spotify && (
                              <a className="duplicate-open-link" href={track.external_urls.spotify} target="_blank" rel="noreferrer" aria-label={"Apri " + track.name + " su Spotify"}>
                                <ExternalLink size={15} />
                              </a>
                            )}
                          </div>
                        ))}
                      </article>
                    ))}
                  </section>
                )}
              </>
            ) : (
              <PlaylistOptimizer
                api={api}
                playlists={playlists}
                userId={user?.id || ""}
              />
            )}
          </>
        )}
      </main>

    </div>
  );
}