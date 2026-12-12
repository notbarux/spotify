import {
  getTrackFromPlaylistItem,
  SpotifyApi,
  SpotifyApiRequestError,
} from "./spotify";
import type {
  SpotifyPlaylist,
  SpotifyPlaylistItem,
  SpotifyTrack,
} from "./types";

export type OptimizerConfidence = "alta" | "media" | "bassa";
export type OptimizerMatchType = "spotify-id" | "linked" | "isrc";

export interface OptimizerAlternative {
  track: SpotifyTrack;
  confidence: OptimizerConfidence;
  reason: string;
}

export interface OptimizerFinding {
  id: string;
  sourceTrack: SpotifyTrack;
  sourcePositions: number[];
  alternatives: OptimizerAlternative[];
  recommendation: OptimizerAlternative | null;
  category: "single-in-album" | "same-recording" | "possible-version" | "unresolved";
  confidence: OptimizerConfidence | null;
  reason: string;
}

export interface OptimizerPlaylistMatch {
  position: number;
  uri: string;
  track: SpotifyTrack;
  matchType: OptimizerMatchType;
}

export interface OptimizerPlaylistScan {
  playlist: SpotifyPlaylist;
  snapshotId: string;
  canEdit: boolean;
  matches: OptimizerPlaylistMatch[];
}

export interface OptimizerScanResult {
  playlists: OptimizerPlaylistScan[];
  errors: string[];
}

export interface OptimizerUndoPlan {
  playlistId: string;
  playlistName: string;
  snapshotId: string;
  replacementUri: string;
  replacementWasPresent: boolean;
  originalOccurrences: Array<{ position: number; uri: string }>;
  expectedAfterUris: Array<string | null>;
  expectedBeforeUris: Array<string | null>;
}

export interface ReplacementResult {
  status: "completed" | "unverified";
  playlistId: string;
  playlistName: string;
  replacedOccurrences: number;
  detail: string;
  snapshotId?: string;
  undoPlan?: OptimizerUndoPlan;
}

function mapWithConcurrency<T, R>(
  values: T[],
  concurrency: number,
  worker: (value: T, index: number) => Promise<R>,
  onProgress?: (completed: number, total: number) => void
): Promise<R[]> {
  const results = new Array<R>(values.length);
  let nextIndex = 0;
  let completed = 0;
  let fatalError: unknown = null;

  const runWorker = async (): Promise<void> => {
    while (fatalError === null) {
      const index = nextIndex++;
      if (index >= values.length) return;
      try {
        results[index] = await worker(values[index], index);
        completed += 1;
        onProgress?.(completed, values.length);
      } catch (error) {
        // Stop assigning new work as soon as the API signals a global limit.
        fatalError = error;
        return;
      }
    }
  };

  return Promise.all(
    Array.from(
      { length: Math.min(Math.max(1, concurrency), values.length) },
      () => runWorker()
    )
  ).then(() => {
    if (fatalError !== null) throw fatalError;
    return results;
  });
}

function normalizeText(value: string | undefined): string {
  return (value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function normalizedBaseTrackTitle(value: string | undefined): string {
  const titleWithoutVersionSuffix = (value || "").replace(
    /\s*[([\-–—:]\s*(?:live|remix|acoustic|radio edit|remaster(?:ed)?|anniversary|demo|instrumental|karaoke|edit)\b.*$/i,
    ""
  );
  return normalizeText(titleWithoutVersionSuffix);
}

function samePrimaryArtist(left: SpotifyTrack, right: SpotifyTrack): boolean {
  const leftArtist = left.artists?.[0];
  const rightArtist = right.artists?.[0];
  if (!leftArtist || !rightArtist) return false;
  if (leftArtist.id && rightArtist.id) return leftArtist.id === rightArtist.id;
  return normalizeText(leftArtist.name) === normalizeText(rightArtist.name);
}

function compareCandidate(
  source: SpotifyTrack,
  candidate: SpotifyTrack
): OptimizerAlternative | null {
  if (
    !candidate.id ||
    candidate.id === source.id ||
    !candidate.uri ||
    candidate.uri === source.uri
  ) return null;

  const sourceIsrc = source.external_ids?.isrc?.toUpperCase();
  const candidateIsrc = candidate.external_ids?.isrc?.toUpperCase();
  const normalizedSourceTitle = normalizeText(source.name);
  const normalizedCandidateTitle = normalizeText(candidate.name);
  const sameTitle =
    normalizedSourceTitle !== "" &&
    normalizedSourceTitle === normalizedCandidateTitle;
  const sameBaseTitle =
    normalizedBaseTrackTitle(source.name) !== "" &&
    normalizedBaseTrackTitle(source.name) === normalizedBaseTrackTitle(candidate.name);
  const isNamedVersionVariant = sameBaseTitle && !sameTitle;
  const sameArtist = samePrimaryArtist(source, candidate);
  const sameExplicit = source.explicit === candidate.explicit;
  const durationDifference = Math.abs(
    (source.duration_ms || 0) - (candidate.duration_ms || 0)
  );

  if (sourceIsrc && candidateIsrc && sourceIsrc === candidateIsrc) {
    if (
      isNamedVersionVariant ||
      (
        typeof source.explicit === "boolean" &&
        typeof candidate.explicit === "boolean" &&
        source.explicit !== candidate.explicit
      )
    ) {
      return {
        track: candidate,
        confidence: "bassa",
        reason:
          "L'ISRC coincide, ma il titolo o i metadati indicano una versione live/remix/acoustic/remastered oppure una differenza explicit/clean. Verifica manualmente prima di sostituire.",
      };
    }

    return {
      track: candidate,
      confidence: "alta",
      reason: "ISRC identico e nessuna differenza di versione evidente: corrispondenza della registrazione.",
    };
  }

  if (
    sourceIsrc &&
    candidateIsrc &&
    sourceIsrc !== candidateIsrc &&
    (sameTitle || isNamedVersionVariant) &&
    sameArtist &&
    durationDifference <= 8000
  ) {
    return {
      track: candidate,
      confidence: "bassa",
      reason:
        "Gli ISRC sono differenti: la versione potrebbe essere una nuova registrazione, un remix, una versione live/acoustic o un remaster; non è proposta come sostituzione equivalente.",
    };
  }

  if (isNamedVersionVariant && sameArtist && durationDifference <= 12000) {
    return {
      track: candidate,
      confidence: "bassa",
      reason:
        "Il titolo indica una versione alternativa (ad esempio live, remix, acoustic o remastered). È mostrata per verifica, ma non viene considerata la stessa registrazione.",
    };
  }

  if (sameTitle && sameArtist && !sameExplicit && durationDifference <= 5000) {
    return {
      track: candidate,
      confidence: "bassa",
      reason:
        "La versione ha un'indicazione explicit/clean differente: verifica quale edizione desideri mantenere.",
    };
  }

  if (sameTitle && sameArtist && sameExplicit && durationDifference <= 1800) {
    return {
      track: candidate,
      confidence: "media",
      reason:
        "Titolo, artista principale, indicazione explicit e durata sono coerenti; ISRC non coincidente o non disponibile.",
    };
  }

  if (sameTitle && sameArtist && durationDifference <= 5000) {
    return {
      track: candidate,
      confidence: "bassa",
      reason:
        "Titolo e artista principale coincidono, ma durata, versione o metadati richiedono una verifica manuale.",
    };
  }

  return null;
}

function candidateRank(alternative: OptimizerAlternative): number {
  const albumType = alternative.track.album?.album_type;
  const albumRank = albumType === "album" ? 0 : albumType === "compilation" ? 1 : 2;
  const confidenceRank =
    alternative.confidence === "alta" ? 0 : alternative.confidence === "media" ? 1 : 2;
  return confidenceRank * 10 + albumRank;
}

const OPTIMIZER_CACHE_PREFIX = "spotify-tools-optimizer-cache:v3:";
const LEGACY_OPTIMIZER_CACHE_PREFIX = "spotify-tools-optimizer-cache:v2:";
const OPTIMIZER_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const OPTIMIZER_CACHE_DB_NAME = "spotify-tools-optimizer";
const OPTIMIZER_CACHE_STORE = "findings";

interface CachedOptimizerFinding {
  cachedAt: number;
  alternatives: OptimizerAlternative[];
  recommendationId: string | null;
  category: OptimizerFinding["category"];
  reason: string;
}

export interface OptimizerAnalysisStats {
  cachedTracks: number;
  checkpointFailures: number;
  batchesCompleted: number;
  batchesTotal: number;
  requests: number;
  searchRequests: number;
}

let optimizerCacheDbPromise: Promise<IDBDatabase | null> | null = null;

function openOptimizerCacheDb(): Promise<IDBDatabase | null> {
  if (optimizerCacheDbPromise) return optimizerCacheDbPromise;
  if (typeof indexedDB === "undefined") return Promise.resolve(null);

  optimizerCacheDbPromise = new Promise((resolve) => {
    try {
      const request = indexedDB.open(OPTIMIZER_CACHE_DB_NAME, 1);
      request.onupgradeneeded = () => {
        const database = request.result;
        if (!database.objectStoreNames.contains(OPTIMIZER_CACHE_STORE)) {
          database.createObjectStore(OPTIMIZER_CACHE_STORE, { keyPath: "trackId" });
        }
      };
      request.onsuccess = () => {
        request.result.onversionchange = () => request.result.close();
        resolve(request.result);
      };
      request.onerror = () => resolve(null);
      request.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return optimizerCacheDbPromise;
}

function isFreshCachedFinding(
  cached: CachedOptimizerFinding | null | undefined
): cached is CachedOptimizerFinding {
  return Boolean(
    cached &&
    Number.isFinite(cached.cachedAt) &&
    Date.now() - cached.cachedAt < OPTIMIZER_CACHE_TTL_MS &&
    Array.isArray(cached.alternatives)
  );
}

async function readCachedFinding(track: SpotifyTrack): Promise<CachedOptimizerFinding | null> {
  const database = await openOptimizerCacheDb();
  if (database) {
    try {
      const cached = await new Promise<CachedOptimizerFinding | null>((resolve, reject) => {
        const transaction = database.transaction(OPTIMIZER_CACHE_STORE, "readonly");
        const request = transaction.objectStore(OPTIMIZER_CACHE_STORE).get(track.id);
        request.onsuccess = () => resolve(request.result || null);
        request.onerror = () => reject(request.error);
      });
      if (isFreshCachedFinding(cached)) return cached;
    } catch {
      // Fall back to the browser's legacy localStorage cache below.
    }
  }

  try {
    const keys = [
      OPTIMIZER_CACHE_PREFIX + track.id,
      LEGACY_OPTIMIZER_CACHE_PREFIX + track.id,
    ];
    for (const key of keys) {
      const cached = JSON.parse(localStorage.getItem(key) || "null") as CachedOptimizerFinding | null;
      if (!cached) continue;
      if (!isFreshCachedFinding(cached)) {
        localStorage.removeItem(key);
        continue;
      }

      // Migrate an existing cache entry into IndexedDB when possible.
      if (database) {
        await new Promise<void>((resolve) => {
          try {
            const transaction = database.transaction(OPTIMIZER_CACHE_STORE, "readwrite");
            transaction.objectStore(OPTIMIZER_CACHE_STORE).put({
              trackId: track.id,
              ...cached,
            });
            transaction.oncomplete = () => resolve();
            transaction.onerror = () => resolve();
            transaction.onabort = () => resolve();
          } catch {
            resolve();
          }
        });
      }
      return cached;
    }
  } catch {
    return null;
  }
  return null;
}

async function writeCachedFinding(
  track: SpotifyTrack,
  finding: OptimizerFinding
): Promise<boolean> {
  try {
    const cached: CachedOptimizerFinding = {
      cachedAt: Date.now(),
      alternatives: finding.alternatives.slice(0, 10),
      recommendationId: finding.recommendation?.track.id || null,
      category: finding.category,
      reason: finding.reason,
    };
    const database = await openOptimizerCacheDb();
    if (database) {
      const saved = await new Promise<boolean>((resolve) => {
        try {
          const transaction = database.transaction(OPTIMIZER_CACHE_STORE, "readwrite");
          transaction.objectStore(OPTIMIZER_CACHE_STORE).put({
            trackId: track.id,
            ...cached,
          });
          transaction.oncomplete = () => resolve(true);
          transaction.onerror = () => resolve(false);
          transaction.onabort = () => resolve(false);
        } catch {
          resolve(false);
        }
      });
      if (saved) return true;
    }

    localStorage.setItem(
      OPTIMIZER_CACHE_PREFIX + track.id,
      JSON.stringify(cached)
    );
    return true;
  } catch {
    return false;
  }
}

function getRawTrack(item: SpotifyPlaylistItem | null | undefined): SpotifyTrack | null {
  return item?.item ?? item?.track ?? null;
}

function getItemUri(item: SpotifyPlaylistItem | null | undefined): string | null {
  return getRawTrack(item)?.uri || null;
}

export async function analyzePlaylistTracks(
  api: SpotifyApi,
  playlistItems: SpotifyPlaylistItem[],
  onProgress?: (
    completed: number,
    total: number,
    stats: OptimizerAnalysisStats
  ) => void
): Promise<OptimizerFinding[]> {
  const groupedTracks = new Map<string, { track: SpotifyTrack; positions: number[] }>();

  playlistItems.forEach((item, position) => {
    const track = getTrackFromPlaylistItem(item);
    if (!track) return;
    const existing = groupedTracks.get(track.id);
    if (existing) {
      existing.positions.push(position);
    } else {
      groupedTracks.set(track.id, { track, positions: [position] });
    }
  });

  const uniqueTracks = [...groupedTracks.values()];
  const total = uniqueTracks.length;
  const batchSize = 100;
  const batchesTotal = Math.ceil(total / batchSize);
  const findings: OptimizerFinding[] = [];
  let completed = 0;
  let cachedTracks = 0;
  let checkpointFailures = 0;

  const reportProgress = (processed: number) => {
    const metrics = api.getRequestMetrics();
    onProgress?.(processed, total, {
      cachedTracks,
      checkpointFailures,
      batchesCompleted: Math.floor(processed / batchSize),
      batchesTotal,
      requests: metrics.totalRequests,
      searchRequests: metrics.searchRequests,
    });
  };

  for (let batchStart = 0; batchStart < total; batchStart += batchSize) {
    const batch = uniqueTracks.slice(batchStart, batchStart + batchSize);
    const batchFindings = await mapWithConcurrency(
      batch,
      3,
      async ({ track, positions }): Promise<OptimizerFinding> => {
        try {
          const cached = await readCachedFinding(track);
          if (cached) {
            cachedTracks += 1;
            const recommendation =
              cached.alternatives.find(
                (alternative) => alternative.track.id === cached.recommendationId
              ) || null;
            return {
              id: track.id,
              sourceTrack: track,
              sourcePositions: positions,
              alternatives: cached.alternatives,
              recommendation,
              category: cached.category,
              confidence: recommendation?.confidence || cached.alternatives[0]?.confidence || null,
              reason: cached.reason,
            };
          }

          const isrc = track.external_ids?.isrc;
          let catalogTracks = isrc
            ? await api.searchTracks("isrc:" + isrc)
            : [];

          const hasAlternativeAlbum = catalogTracks.some(
            (candidate) =>
              candidate.id !== track.id &&
              (candidate.album?.album_type === "album" ||
                candidate.album?.album_type === "compilation")
          );

          if (!hasAlternativeAlbum) {
            const cleanTitle = (track.name || "").replace(/["\\]/g, " ").trim();
            const leadArtist = (track.artists?.[0]?.name || "").replace(/["\\]/g, " ").trim();
            if (cleanTitle && leadArtist) {
              const query =
                'track:"' + cleanTitle + '" artist:"' + leadArtist + '"';
              const titleMatches = await api.searchTracks(query);
              catalogTracks = [...catalogTracks, ...titleMatches];
            }
          }

          const alternativesById = new Map<string, OptimizerAlternative>();
          catalogTracks.forEach((candidate) => {
            const alternative = compareCandidate(track, candidate);
            if (!alternative) return;
            const previous = alternativesById.get(candidate.id);
            if (!previous || candidateRank(alternative) < candidateRank(previous)) {
              alternativesById.set(candidate.id, alternative);
            }
          });

          const alternatives = [...alternativesById.values()].sort(
            (left, right) =>
              candidateRank(left) - candidateRank(right) ||
              Math.abs((track.duration_ms || 0) - (left.track.duration_ms || 0)) -
                Math.abs((track.duration_ms || 0) - (right.track.duration_ms || 0))
          );

          const recommendation =
            alternatives.find(
              (alternative) =>
                alternative.confidence !== "bassa" &&
                (alternative.track.album?.album_type === "album" ||
                  alternative.track.album?.album_type === "compilation")
            ) ||
            alternatives.find((alternative) => alternative.confidence !== "bassa") ||
            null;

          const category =
            recommendation &&
            track.album?.album_type === "single" &&
            recommendation.track.album?.album_type === "album"
              ? "single-in-album"
              : recommendation?.confidence === "alta"
                ? "same-recording"
                : recommendation
                  ? "possible-version"
                  : "unresolved";

          const finding: OptimizerFinding = {
            id: track.id,
            sourceTrack: track,
            sourcePositions: positions,
            alternatives,
            recommendation,
            category,
            confidence: recommendation?.confidence || alternatives[0]?.confidence || null,
            reason: recommendation?.reason ||
              (alternatives.length
                ? "Sono presenti possibili versioni, ma nessuna raggiunge una soglia sufficiente per una raccomandazione."
                : "Nessuna versione alternativa verificabile è stata trovata nel catalogo Spotify."),
          };
          if (!(await writeCachedFinding(track, finding))) checkpointFailures += 1;
          return finding;
        } catch (error) {
          if (
            error instanceof SpotifyApiRequestError &&
            (error.isQuotaExceeded || error.isRateLimited)
          ) {
            throw error;
          }
          return {
            id: track.id,
            sourceTrack: track,
            sourcePositions: positions,
            alternatives: [],
            recommendation: null,
            category: "unresolved",
            confidence: null,
            reason: "Ricerca catalogo non riuscita: " +
              (error instanceof Error ? error.message : String(error)),
          };
        }
      },
      (batchCompleted) => reportProgress(completed + batchCompleted)
    );

    findings.push(...batchFindings);
    completed += batch.length;
    reportProgress(completed);
  }

  return findings;
}

function classifyPlaylistMatches(
  items: SpotifyPlaylistItem[],
  sourceTrack: SpotifyTrack
): OptimizerPlaylistMatch[] {
  const sourceIsrc = sourceTrack.external_ids?.isrc?.toUpperCase();
  const matches: OptimizerPlaylistMatch[] = [];

  items.forEach((item, position) => {
    const track = getRawTrack(item);
    const uri = track?.uri;
    if (!track || !uri) return;

    let matchType: OptimizerMatchType | null = null;
    if (track.id === sourceTrack.id || uri === sourceTrack.uri) {
      matchType = "spotify-id";
    } else if (track.linked_from?.id === sourceTrack.id) {
      matchType = "linked";
    } else if (
      sourceIsrc &&
      track.external_ids?.isrc?.toUpperCase() === sourceIsrc
    ) {
      matchType = "isrc";
    }

    if (matchType) matches.push({ position, uri, track, matchType });
  });

  return matches;
}

export async function scanPlaylistOccurrences(
  api: SpotifyApi,
  playlists: SpotifyPlaylist[],
  userId: string,
  sourceTrack: SpotifyTrack,
  onProgress?: (completed: number, total: number) => void
): Promise<OptimizerScanResult> {
  const errors: string[] = [];
  const results = await mapWithConcurrency(
    playlists,
    3,
    async (playlist): Promise<OptimizerPlaylistScan | null> => {
      try {
        const details = await api.getPlaylistDetails(playlist.id);
        const items = await api.getPlaylistItems(playlist.id);
        const matches = classifyPlaylistMatches(items, sourceTrack);
        if (!matches.length) return null;

        const effectivePlaylist = { ...playlist, ...details };
        return {
          playlist: effectivePlaylist,
          snapshotId: details.snapshot_id || playlist.snapshot_id || "",
          canEdit:
            effectivePlaylist.owner?.id === userId ||
            effectivePlaylist.collaborative === true,
          matches,
        };
      } catch (error) {
        if (
          error instanceof SpotifyApiRequestError &&
          (error.isQuotaExceeded || error.isRateLimited)
        ) {
          throw error;
        }
        errors.push(
          playlist.name +
            ": " +
            (error instanceof Error ? error.message : String(error))
        );
        return null;
      }
    },
    onProgress
  );

  return {
    playlists: results.filter((result): result is OptimizerPlaylistScan => Boolean(result)),
    errors,
  };
}

export async function replacePlaylistOccurrences(
  api: SpotifyApi,
  scan: OptimizerPlaylistScan,
  sourceTrack: SpotifyTrack,
  replacementTrack: SpotifyTrack,
  selectedPositions: number[]
): Promise<ReplacementResult> {
  if (!scan.canEdit) {
    throw new Error("Non disponi dei permessi di modifica per questa playlist.");
  }
  if (!scan.snapshotId) {
    throw new Error("Spotify non ha restituito lo snapshot della playlist; modifica bloccata.");
  }
  if (!replacementTrack.uri || replacementTrack.id === sourceTrack.id) {
    throw new Error("La versione sostitutiva non è valida.");
  }

  const positions = [...new Set(selectedPositions)].sort((a, b) => a - b);
  if (!positions.length) throw new Error("Nessuna occorrenza selezionata.");
  if (positions.length > 100) {
    throw new Error("Sono state selezionate più di 100 occorrenze: operazione non eseguita.");
  }

  const initialDetails = await api.getPlaylistDetails(scan.playlist.id);
  if (initialDetails.snapshot_id !== scan.snapshotId) {
    throw new Error("La playlist è cambiata dopo l'anteprima. Esegui nuovamente la scansione.");
  }

  const originalItems = await api.getPlaylistItems(scan.playlist.id);
  const confirmationDetails = await api.getPlaylistDetails(scan.playlist.id);
  if (confirmationDetails.snapshot_id !== initialDetails.snapshot_id) {
    throw new Error("La playlist è cambiata durante la verifica preliminare. Nessuna modifica applicata.");
  }

  const selectedPositionSet = new Set(positions);
  const selectedUris = new Set<string>();
  positions.forEach((position) => {
    const item = originalItems[position];
    const track = getRawTrack(item);
    if (!track?.uri) {
      throw new Error("Una delle posizioni selezionate non contiene più una traccia modificabile.");
    }
    const exactMatch =
      track.id === sourceTrack.id || track.uri === sourceTrack.uri;
    const linkedMatch = track.linked_from?.id === sourceTrack.id;
    const isrcMatch =
      Boolean(sourceTrack.external_ids?.isrc) &&
      track.external_ids?.isrc?.toUpperCase() ===
        sourceTrack.external_ids?.isrc?.toUpperCase();
    if (!exactMatch && !linkedMatch && !isrcMatch) {
      throw new Error(
        "La traccia in posizione " +
          (position + 1) +
          " non corrisponde più a quella selezionata. Esegui nuovamente la scansione."
      );
    }
    selectedUris.add(track.uri);
  });

  if (selectedUris.has(replacementTrack.uri)) {
    throw new Error(
      "La URI sostitutiva coincide con una delle URI originali da rimuovere. Operazione bloccata per evitare di eliminare anche la nuova traccia."
    );
  }

  // Spotify's documented remove operation targets URIs, not an individual
  // duplicate position. Never proceed if a URI has unselected occurrences.
  const allPositionsByUri = new Map<string, number[]>();
  originalItems.forEach((item, position) => {
    const uri = getItemUri(item);
    if (!uri) return;
    const currentPositions = allPositionsByUri.get(uri) || [];
    currentPositions.push(position);
    allPositionsByUri.set(uri, currentPositions);
  });

  selectedUris.forEach((uri) => {
    const allPositions = allPositionsByUri.get(uri) || [];
    const omittedPosition = allPositions.find(
      (position) => !selectedPositionSet.has(position)
    );
    if (omittedPosition !== undefined) {
      throw new Error(
        "Spotify rimuove le occorrenze tramite URI e non consente di isolare questo duplicato. " +
          "Seleziona tutte le occorrenze della stessa traccia in questa playlist (posizioni " +
          allPositions.map((position) => position + 1).join(", ") +
          ") oppure escludi la playlist."
      );
    }
  });

  const expectedBeforeUris = originalItems.map(getItemUri);
  const expectedUris = originalItems.map((item, position) =>
    selectedPositionSet.has(position)
      ? replacementTrack.uri
      : getItemUri(item)
  );
  const replacementWasPresent = expectedBeforeUris.includes(replacementTrack.uri);
  const originalOccurrences = positions.map((position) => ({
    position,
    uri: getItemUri(originalItems[position]) || "",
  }));

  // Insert the replacement from the end towards the start so original indexes
  // stay valid, then remove all selected original URIs in one snapshot-aware call.
  let snapshotId = confirmationDetails.snapshot_id;
  let insertedCopies = 0;
  try {
    for (const position of [...positions].sort((a, b) => b - a)) {
      const response = await api.addItemAtPosition(
        scan.playlist.id,
        replacementTrack.uri,
        position
      );
      snapshotId = response.snapshot_id;
      insertedCopies += 1;
    }

    const beforeRemoval = await api.getPlaylistDetails(scan.playlist.id);
    if (beforeRemoval.snapshot_id !== snapshotId) {
      throw new Error(
        "La playlist è cambiata durante l'inserimento delle versioni sostitutive. " +
          "Le originali non sono state rimosse; controlla i duplicati prima di riprovare."
      );
    }

    const removalResponse = await api.removePlaylistItems(
      scan.playlist.id,
      [...selectedUris],
      snapshotId
    );
    snapshotId = removalResponse.snapshot_id;
  } catch (error) {
    if (
      error instanceof SpotifyApiRequestError &&
      (error.isQuotaExceeded || error.isRateLimited)
    ) {
      throw error;
    }
    throw new Error(
      "Operazione parziale: " +
        insertedCopies +
        " versioni sostitutive inserite, ma le tracce originali potrebbero essere ancora presenti. " +
        "Verifica la playlist prima di riprovare. " +
        (error instanceof Error ? error.message : String(error))
    );
  }

  let finalItems: SpotifyPlaylistItem[];
  try {
    finalItems = await api.getPlaylistItems(scan.playlist.id);
  } catch (error) {
    return {
      status: "unverified",
      playlistId: scan.playlist.id,
      playlistName: scan.playlist.name,
      replacedOccurrences: positions.length,
      snapshotId,
      detail:
        "Spotify ha accettato le richieste di modifica, ma la rilettura della playlist non è riuscita: non è possibile confermare il risultato. Controlla la playlist prima di riprovare. " +
        (error instanceof Error ? error.message : String(error)),
    };
  }

  const actualUris = finalItems.map(getItemUri);
  const verified =
    expectedUris.length === actualUris.length &&
    expectedUris.every((uri, index) => uri === actualUris[index]);

  const undoPlan: OptimizerUndoPlan | undefined =
    verified && !replacementWasPresent
      ? {
          playlistId: scan.playlist.id,
          playlistName: scan.playlist.name,
          snapshotId,
          replacementUri: replacementTrack.uri,
          replacementWasPresent,
          originalOccurrences,
          expectedAfterUris: expectedUris,
          expectedBeforeUris,
        }
      : undefined;

  return {
    status: verified ? "completed" : "unverified",
    playlistId: scan.playlist.id,
    playlistName: scan.playlist.name,
    replacedOccurrences: positions.length,
    snapshotId,
    undoPlan,
    detail: verified
      ? "Sostituzione verificata: numero, ordine e URI delle tracce corrispondono all'anteprima." +
        (undoPlan
          ? " Ripristino disponibile finché la playlist non cambia."
          : " Ripristino automatico non disponibile: la versione sostitutiva era già presente nella playlist.")
      : "Le richieste di modifica sono state accettate, ma la verifica finale non corrisponde all'anteprima. Controlla la playlist manualmente.",
  };
}

export async function restorePlaylistReplacement(
  api: SpotifyApi,
  plan: OptimizerUndoPlan
): Promise<void> {
  if (plan.replacementWasPresent) {
    throw new Error("La versione sostitutiva era già presente: il ripristino automatico non è sicuro.");
  }

  const details = await api.getPlaylistDetails(plan.playlistId);
  if (details.snapshot_id !== plan.snapshotId) {
    throw new Error("La playlist è cambiata dopo la sostituzione. Ripristino bloccato per non sovrascrivere modifiche successive.");
  }

  const currentItems = await api.getPlaylistItems(plan.playlistId);
  const confirmation = await api.getPlaylistDetails(plan.playlistId);
  if (confirmation.snapshot_id !== plan.snapshotId) {
    throw new Error("La playlist è cambiata durante la verifica. Ripristino bloccato.");
  }

  const currentUris = currentItems.map(getItemUri);
  const matchesExpected =
    currentUris.length === plan.expectedAfterUris.length &&
    plan.expectedAfterUris.every((uri, index) => uri === currentUris[index]);
  if (!matchesExpected) {
    throw new Error("Il contenuto attuale non coincide con quello della sostituzione registrata. Ripristino bloccato.");
  }

  let snapshotId = plan.snapshotId;
  let restoredCopies = 0;
  try {
    for (const occurrence of [...plan.originalOccurrences].sort(
      (left, right) => right.position - left.position
    )) {
      if (!occurrence.uri) {
        throw new Error("URI originale non disponibile per una delle occorrenze.");
      }
      const response = await api.addItemAtPosition(
        plan.playlistId,
        occurrence.uri,
        occurrence.position
      );
      snapshotId = response.snapshot_id;
      restoredCopies += 1;
    }

    const beforeRemoval = await api.getPlaylistDetails(plan.playlistId);
    if (beforeRemoval.snapshot_id !== snapshotId) {
      throw new Error(
        "La playlist è cambiata durante il ripristino. Le versioni originali reinserite potrebbero essere presenti insieme alla sostitutiva."
      );
    }

    const removal = await api.removePlaylistItems(
      plan.playlistId,
      [plan.replacementUri],
      snapshotId
    );
    snapshotId = removal.snapshot_id;
  } catch (error) {
    if (
      error instanceof SpotifyApiRequestError &&
      (error.isQuotaExceeded || error.isRateLimited)
    ) {
      throw error;
    }
    throw new Error(
      "Ripristino parziale: " +
        restoredCopies +
        " tracce originali reinserite, ma la versione sostitutiva potrebbe essere ancora presente. " +
        (error instanceof Error ? error.message : String(error))
    );
  }

  const restoredItems = await api.getPlaylistItems(plan.playlistId);
  const restoredUris = restoredItems.map(getItemUri);
  const restoredCorrectly =
    restoredUris.length === plan.expectedBeforeUris.length &&
    plan.expectedBeforeUris.every((uri, index) => uri === restoredUris[index]);
  if (!restoredCorrectly) {
    throw new Error("Ripristino eseguito ma non verificato: controlla manualmente la playlist.");
  }
}
