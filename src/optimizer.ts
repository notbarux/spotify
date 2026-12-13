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
  searchTruncated?: boolean;
  searchPages?: number;
  searchDepth?: number;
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

function albumTypeRank(albumType: string | undefined): number {
  return albumType === "compilation" ? 0 :
    albumType === "single" ? 1 :
    albumType === "ep" ? 2 :
    albumType === "album" ? 3 : 4;
}

function isEligibleEdition(source: SpotifyTrack, candidate: SpotifyTrack): boolean {
  const sourceRank = albumTypeRank(source.album?.album_type);
  const candidateRank = albumTypeRank(candidate.album?.album_type);

  // The source can only move right in the hierarchy:
  // Compilation -> Single -> EP -> Album.
  if (sourceRank === 4 || candidateRank === 4 || candidateRank < sourceRank) {
    return false;
  }

  // At the same level, recommend only a strictly newer release.
  if (candidateRank === sourceRank) {
    const sourceDate = source.album?.release_date;
    const candidateDate = candidate.album?.release_date;
    if (!sourceDate || !candidateDate || candidateDate <= sourceDate) return false;
  }

  // Any later level in the hierarchy is eligible, regardless of release date.
  return true;
}

function candidateRank(alternative: OptimizerAlternative): number {
  const albumRank = albumTypeRank(alternative.track.album?.album_type);
  const confidenceRank =
    alternative.confidence === "alta" ? 0 : alternative.confidence === "media" ? 1 : 2;
  return albumRank * 10 + confidenceRank;
}

const OPTIMIZER_CACHE_PREFIX = "spotify-tools-optimizer-cache:v4:";
const OPTIMIZER_RECOMMENDATION_POLICY_VERSION = 6;
const OPTIMIZER_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const OPTIMIZER_CACHE_DB_NAME = "spotify-tools-optimizer";
const OPTIMIZER_CACHE_DB_VERSION = 2;
const OPTIMIZER_CACHE_STORE = "findings";
const OPTIMIZER_OPERATION_STORE = "operations";
const OPTIMIZER_OPERATION_FALLBACK_KEY = "spotify-tools-optimizer-operations:v1";

interface CachedOptimizerFinding {
  cachedAt: number;
  recommendationPolicyVersion: number;
  alternatives: OptimizerAlternative[];
  recommendationId: string | null;
  category: OptimizerFinding["category"];
  reason: string;
  searchTruncated?: boolean;
  searchPages?: number;
  searchDepth?: number;
}

export interface OptimizerAnalysisStats {
  cachedTracks: number;
  checkpointFailures: number;
  failedSearches: number;
  truncatedSearches: number;
  batchesCompleted: number;
  batchesTotal: number;
  requests: number;
  searchRequests: number;
  retries: number;
  rateLimitResponses: number;
  quotaExceededResponses: number;
}

export interface OptimizerAnalysisOptions {
  batchSize?: number;
  maxSearchPages?: number;
  shouldPause?: () => boolean;
  onBatchComplete?: (
    findings: OptimizerFinding[],
    stats: OptimizerAnalysisStats
  ) => void;
}

export interface OptimizerInsertRun {
  position: number;
  uris: string[];
}

export type OptimizerOperationStatus = "pending" | "partial" | "conflict" | "completed";

export interface OptimizerOperationJournal {
  id: string;
  userId: string;
  kind: "replace" | "restore";
  playlistId: string;
  playlistName: string;
  createdAt: string;
  updatedAt: string;
  initialSnapshotId: string;
  latestSnapshotId: string;
  baseUris: Array<string | null>;
  expectedFinalUris: Array<string | null>;
  plannedRuns: OptimizerInsertRun[];
  insertedRunPositions: number[];
  pendingRunPosition: number | null;
  removeUris: string[];
  status: OptimizerOperationStatus;
  phase: "prepared" | "inserting" | "removing" | "verifying" | "completed";
  replacementWasPresent: boolean;
  lastError?: string;
}

export class OptimizerPartialOperationError extends Error {
  constructor(
    message: string,
    readonly operationId: string
  ) {
    super(message);
    this.name = "OptimizerPartialOperationError";
  }
}

let optimizerCacheDbPromise: Promise<IDBDatabase | null> | null = null;

function openOptimizerCacheDb(): Promise<IDBDatabase | null> {
  if (optimizerCacheDbPromise) return optimizerCacheDbPromise;
  if (typeof indexedDB === "undefined") return Promise.resolve(null);

  optimizerCacheDbPromise = new Promise((resolve) => {
    try {
      const request = indexedDB.open(
        OPTIMIZER_CACHE_DB_NAME,
        OPTIMIZER_CACHE_DB_VERSION
      );
      request.onupgradeneeded = () => {
        const database = request.result;
        if (!database.objectStoreNames.contains(OPTIMIZER_CACHE_STORE)) {
          database.createObjectStore(OPTIMIZER_CACHE_STORE, { keyPath: "trackId" });
        }
        if (!database.objectStoreNames.contains(OPTIMIZER_OPERATION_STORE)) {
          database.createObjectStore(OPTIMIZER_OPERATION_STORE, { keyPath: "id" });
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
    cached.recommendationPolicyVersion === OPTIMIZER_RECOMMENDATION_POLICY_VERSION &&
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
    const keys = [OPTIMIZER_CACHE_PREFIX + track.id];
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
      recommendationPolicyVersion: OPTIMIZER_RECOMMENDATION_POLICY_VERSION,
      alternatives: finding.alternatives.slice(0, 10),
      recommendationId: finding.recommendation?.track.id || null,
      category: finding.category,
      reason: finding.reason,
      searchTruncated: finding.searchTruncated,
      searchPages: finding.searchPages,
      searchDepth: finding.searchDepth,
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


export interface OptimizerCacheExport {
  exportedAt: string;
  formatVersion: 1;
  entryCount: number;
  entries: Array<{ trackId: string } & CachedOptimizerFinding>;
}

/**
 * Collects the complete optimizer findings cache from IndexedDB and the
 * legacy localStorage fallback. IndexedDB wins when the same track exists
 * in both stores.
 */
export async function exportOptimizerCache(): Promise<OptimizerCacheExport> {
  const entries = new Map<string, { trackId: string } & CachedOptimizerFinding>();
  const database = await openOptimizerCacheDb();

  if (database) {
    try {
      const stored = await new Promise<Array<{ trackId: string } & CachedOptimizerFinding>>((resolve, reject) => {
        const transaction = database.transaction(OPTIMIZER_CACHE_STORE, "readonly");
        const request = transaction.objectStore(OPTIMIZER_CACHE_STORE).getAll();
        request.onsuccess = () => resolve(request.result || []);
        request.onerror = () => reject(request.error);
      });
      stored.forEach((entry) => {
        if (entry?.trackId && Array.isArray(entry.alternatives)) {
          entries.set(entry.trackId, entry);
        }
      });
    } catch {
      // Continue with the localStorage fallback; export what is accessible.
    }
  }

  try {
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index);
      if (!key?.startsWith(OPTIMIZER_CACHE_PREFIX)) continue;
      const trackId = key.slice(OPTIMIZER_CACHE_PREFIX.length);
      if (!trackId) continue;
      try {
        const cached = JSON.parse(localStorage.getItem(key) || "null") as CachedOptimizerFinding | null;
        if (cached && Array.isArray(cached.alternatives) && !entries.has(trackId)) {
          entries.set(trackId, { trackId, ...cached });
        }
      } catch {
        // Ignore malformed legacy entries without aborting the export.
      }
    }
  } catch {
    // Storage can be unavailable in private browsing or restricted contexts.
  }

  const sortedEntries = [...entries.values()].sort((left, right) =>
    left.trackId.localeCompare(right.trackId)
  );
  return {
    exportedAt: new Date().toISOString(),
    formatVersion: 1,
    entryCount: sortedEntries.length,
    entries: sortedEntries,
  };
}


function arraysEqual(
  left: Array<string | null>,
  right: Array<string | null>
): boolean {
  return left.length === right.length &&
    left.every((value, index) => value === right[index]);
}

function getLocalOperationFallback(): OptimizerOperationJournal[] {
  try {
    const parsed = JSON.parse(
      localStorage.getItem(OPTIMIZER_OPERATION_FALLBACK_KEY) || "[]"
    ) as OptimizerOperationJournal[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function saveOptimizerOperation(
  journal: OptimizerOperationJournal
): Promise<void> {
  journal.updatedAt = new Date().toISOString();
  const database = await openOptimizerCacheDb();
  if (database) {
    const saved = await new Promise<boolean>((resolve) => {
      try {
        const transaction = database.transaction(
          OPTIMIZER_OPERATION_STORE,
          "readwrite"
        );
        transaction.objectStore(OPTIMIZER_OPERATION_STORE).put(journal);
        transaction.oncomplete = () => resolve(true);
        transaction.onerror = () => resolve(false);
        transaction.onabort = () => resolve(false);
      } catch {
        resolve(false);
      }
    });
    if (saved) return;
  }

  try {
    const existing = getLocalOperationFallback().filter(
      (entry) => entry.id !== journal.id
    );
    localStorage.setItem(
      OPTIMIZER_OPERATION_FALLBACK_KEY,
      JSON.stringify([journal, ...existing].slice(0, 30))
    );
  } catch {
    throw new Error(
      "Impossibile salvare il registro di sicurezza nel browser. Nessuna modifica alla playlist è stata avviata."
    );
  }
}

export async function getOptimizerOperations(
  userId: string
): Promise<OptimizerOperationJournal[]> {
  const database = await openOptimizerCacheDb();
  let stored: OptimizerOperationJournal[] = [];
  if (database) {
    try {
      stored = await new Promise<OptimizerOperationJournal[]>((resolve, reject) => {
        const transaction = database.transaction(
          OPTIMIZER_OPERATION_STORE,
          "readonly"
        );
        const request = transaction.objectStore(OPTIMIZER_OPERATION_STORE).getAll();
        request.onsuccess = () => resolve(request.result || []);
        request.onerror = () => reject(request.error);
      });
    } catch {
      stored = [];
    }
  }

  const fallback = getLocalOperationFallback();
  const merged = new Map<string, OptimizerOperationJournal>();
  [...stored, ...fallback].forEach((entry) => {
    if (entry?.id && entry.userId === userId) {
      const previous = merged.get(entry.id);
      if (!previous || previous.updatedAt < entry.updatedAt) {
        merged.set(entry.id, entry);
      }
    }
  });

  return [...merged.values()].sort(
    (left, right) => right.updatedAt.localeCompare(left.updatedAt)
  );
}

function getInsertedUris(
  baseUris: Array<string | null>,
  runs: OptimizerInsertRun[]
): Array<string | null> {
  const result = [...baseUris];
  [...runs]
    .sort((left, right) => right.position - left.position)
    .forEach((run) => {
      result.splice(run.position, 0, ...run.uris);
    });
  return result;
}

function buildInsertRuns(
  positions: number[],
  getUris: (positions: number[]) => string[]
): OptimizerInsertRun[] {
  const ascending = [...new Set(positions)].sort((left, right) => left - right);
  const groups: number[][] = [];
  ascending.forEach((position) => {
    const last = groups[groups.length - 1];
    if (last && position === last[last.length - 1] + 1) {
      last.push(position);
    } else {
      groups.push([position]);
    }
  });

  return groups
    .map((group) => ({
      position: group[0],
      uris: getUris(group),
    }))
    .sort((left, right) => right.position - left.position);
}

function createOperationId(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : "optimizer-" + Date.now() + "-" + Math.random().toString(36).slice(2);
}

function markOperationConflict(
  journal: OptimizerOperationJournal,
  message: string
): never {
  journal.status = "conflict";
  journal.lastError = message;
  throw new OptimizerPartialOperationError(message, journal.id);
}

async function readPlaylistState(
  api: SpotifyApi,
  playlistId: string
): Promise<{
  snapshotId: string;
  uris: Array<string | null>;
}> {
  const before = await api.getPlaylistDetails(playlistId);
  const items = await api.getPlaylistItems(playlistId);
  const after = await api.getPlaylistDetails(playlistId);
  if (!before.snapshot_id || before.snapshot_id !== after.snapshot_id) {
    throw new Error(
      "La playlist è cambiata durante la lettura di controllo. Nessuna ulteriore modifica è stata applicata."
    );
  }
  return {
    snapshotId: after.snapshot_id,
    uris: items.map(getItemUri),
  };
}

async function executeOptimizerOperation(
  api: SpotifyApi,
  journal: OptimizerOperationJournal
): Promise<void> {
  if (journal.status === "completed") return;
  if (journal.status === "conflict") {
    throw new OptimizerPartialOperationError(
      journal.lastError || "Operazione in conflitto: controllo manuale necessario.",
      journal.id
    );
  }

  try {
    const initialState = await readPlaylistState(api, journal.playlistId);
    if (arraysEqual(initialState.uris, journal.expectedFinalUris)) {
      journal.status = "completed";
      journal.phase = "completed";
      journal.latestSnapshotId = initialState.snapshotId;
      journal.pendingRunPosition = null;
      journal.lastError = undefined;
      await saveOptimizerOperation(journal);
      return;
    }

    const confirmedRuns = journal.plannedRuns.filter((run) =>
      journal.insertedRunPositions.includes(run.position)
    );
    const withoutPending = getInsertedUris(journal.baseUris, confirmedRuns);

    if (journal.pendingRunPosition !== null) {
      const pendingRun = journal.plannedRuns.find(
        (run) => run.position === journal.pendingRunPosition
      );
      if (!pendingRun) {
        markOperationConflict(
          journal,
          "Il registro indica un inserimento pendente non presente nel piano. Intervento manuale necessario."
        );
      }
      const withPending = getInsertedUris(
        journal.baseUris,
        [...confirmedRuns, pendingRun]
      );
      if (arraysEqual(initialState.uris, withPending)) {
        if (!journal.insertedRunPositions.includes(pendingRun.position)) {
          journal.insertedRunPositions.push(pendingRun.position);
        }
      } else if (!arraysEqual(initialState.uris, withoutPending)) {
        markOperationConflict(
          journal,
          "La playlist è stata modificata al di fuori dell'Optimizer durante un inserimento pendente, oppure il risultato della richiesta non è riconciliabile con gli stati attesi. Nessuna ulteriore modifica automatica è stata eseguita."
        );
      }
      journal.pendingRunPosition = null;
    } else if (!arraysEqual(initialState.uris, withoutPending)) {
      markOperationConflict(
        journal,
        "La playlist è stata modificata al di fuori dell'Optimizer. Il recupero automatico è stato bloccato."
      );
    }

    journal.latestSnapshotId = initialState.snapshotId;
    journal.status = "pending";
    journal.lastError = undefined;
    await saveOptimizerOperation(journal);

    for (const run of journal.plannedRuns) {
      if (journal.insertedRunPositions.includes(run.position)) continue;

      journal.phase = "inserting";
      journal.pendingRunPosition = run.position;
      await saveOptimizerOperation(journal);

      const response = await api.addItemsAtPosition(
        journal.playlistId,
        run.uris,
        run.position
      );

      journal.latestSnapshotId = response.snapshot_id;
      journal.insertedRunPositions.push(run.position);
      journal.pendingRunPosition = null;
      await saveOptimizerOperation(journal);
    }

    const insertedState = await readPlaylistState(api, journal.playlistId);
    const expectedInserted = getInsertedUris(
      journal.baseUris,
      journal.plannedRuns
    );
    if (!arraysEqual(insertedState.uris, expectedInserted)) {
      markOperationConflict(
        journal,
        "La verifica prima della rimozione non coincide con gli inserimenti previsti. Le tracce originali non sono state rimosse."
      );
    }

    journal.latestSnapshotId = insertedState.snapshotId;
    journal.phase = "removing";
    await saveOptimizerOperation(journal);

    const removal = await api.removePlaylistItems(
      journal.playlistId,
      journal.removeUris,
      journal.latestSnapshotId
    );
    journal.latestSnapshotId = removal.snapshot_id;
    journal.phase = "verifying";
    await saveOptimizerOperation(journal);

    const finalState = await readPlaylistState(api, journal.playlistId);
    if (!arraysEqual(finalState.uris, journal.expectedFinalUris)) {
      markOperationConflict(
        journal,
        "La rimozione è stata accettata ma la playlist non corrisponde al risultato previsto. Controlla manualmente il contenuto."
      );
    }

    journal.latestSnapshotId = finalState.snapshotId;
    journal.phase = "completed";
    journal.status = "completed";
    journal.pendingRunPosition = null;
    journal.lastError = undefined;
    await saveOptimizerOperation(journal);
  } catch (error) {
    if (error instanceof OptimizerPartialOperationError) {
      journal.status = "conflict";
      journal.lastError = error.message;
      await saveOptimizerOperation(journal);
      throw error;
    }

    journal.status = "partial";
    journal.lastError = error instanceof Error ? error.message : String(error);
    await saveOptimizerOperation(journal);
    throw new OptimizerPartialOperationError(
      "Operazione parziale registrata (" + journal.id + "): " +
        journal.lastError +
        " Le modifiche eseguite sono state conservate nel registro; usa la funzione di recupero per verificare e completare in sicurezza.",
      journal.id
    );
  }
}

export async function recoverOptimizerOperation(
  api: SpotifyApi,
  journal: OptimizerOperationJournal
): Promise<OptimizerOperationJournal> {
  await executeOptimizerOperation(api, journal);
  return journal;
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
  ) => void,
  options: OptimizerAnalysisOptions = {}
): Promise<OptimizerFinding[]> {
  const groupedTracks = new Map<string, { track: SpotifyTrack; positions: number[] }>();

  playlistItems.forEach((item, position) => {
    const track = getTrackFromPlaylistItem(item);
    if (!track) return;
    const existing = groupedTracks.get(track.id);
    if (existing) existing.positions.push(position);
    else groupedTracks.set(track.id, { track, positions: [position] });
  });

  const uniqueTracks = [...groupedTracks.values()];
  const total = uniqueTracks.length;
  const batchSize = Math.min(250, Math.max(25, Math.floor(options.batchSize || 100)));
  const maxSearchPages = Math.min(5, Math.max(1, Math.floor(options.maxSearchPages || 2)));
  const batchesTotal = Math.ceil(total / batchSize);
  const findings: OptimizerFinding[] = [];
  let completed = 0;
  let completedBatches = 0;
  let cachedTracks = 0;
  let checkpointFailures = 0;
  let failedSearches = 0;
  let truncatedSearches = 0;

  const getStats = (processed = completed): OptimizerAnalysisStats => {
    const metrics = api.getRequestMetrics();
    return {
      cachedTracks,
      checkpointFailures,
      failedSearches,
      truncatedSearches,
      batchesCompleted: completedBatches,
      batchesTotal,
      requests: metrics.totalRequests,
      searchRequests: metrics.searchRequests,
      retries: metrics.retries,
      rateLimitResponses: metrics.rateLimitResponses,
      quotaExceededResponses: metrics.quotaExceededResponses,
    };
  };

  const reportProgress = (processed = completed) =>
    onProgress?.(processed, total, getStats(processed));

  for (let batchStart = 0; batchStart < total; batchStart += batchSize) {
    if (options.shouldPause?.()) break;
    const batch = uniqueTracks.slice(batchStart, batchStart + batchSize);
    const batchFindings = await mapWithConcurrency(
      batch,
      3,
      async ({ track, positions }): Promise<OptimizerFinding> => {
        try {
          const cached = await readCachedFinding(track);
          const cacheNeedsDeeperSearch = Boolean(
            cached?.searchTruncated &&
            (cached.searchDepth || 1) < maxSearchPages
          );
          if (cached && !cacheNeedsDeeperSearch) {
            cachedTracks += 1;
            const recommendation =
              cached.alternatives.find(
                (alternative) => alternative.track.id === cached.recommendationId
              ) || null;
            if (cached.searchTruncated) truncatedSearches += 1;
            return {
              id: track.id,
              sourceTrack: track,
              sourcePositions: positions,
              alternatives: cached.alternatives,
              recommendation,
              category: cached.category,
              confidence: recommendation?.confidence || cached.alternatives[0]?.confidence || null,
              reason: cached.reason,
              searchTruncated: cached.searchTruncated,
              searchPages: cached.searchPages,
              searchDepth: cached.searchDepth,
            };
          }

          let searchPages = 0;
          let searchTruncated = false;
          let catalogTracks: SpotifyTrack[] = [];
          const isrc = track.external_ids?.isrc;
          if (isrc) {
            const result = await api.searchTracks("isrc:" + isrc, maxSearchPages);
            catalogTracks.push(...result.tracks);
            searchPages += result.pages;
            searchTruncated ||= result.truncated;
          }

          const hasAlternativeAlbum = catalogTracks.some(
            (candidate) =>
              candidate.id !== track.id &&
              candidate.album?.album_type === "album"
          );

          if (!hasAlternativeAlbum) {
            const cleanTitle = (track.name || "").replace(/["\\]/g, " ").trim();
            const leadArtist = (track.artists?.[0]?.name || "").replace(/["\\]/g, " ").trim();
            if (cleanTitle && leadArtist) {
              const query = 'track:"' + cleanTitle + '" artist:"' + leadArtist + '"';
              const titleMatches = await api.searchTracks(query, maxSearchPages);
              catalogTracks.push(...titleMatches.tracks);
              searchPages += titleMatches.pages;
              searchTruncated ||= titleMatches.truncated;
            }
          }

          if (searchTruncated) truncatedSearches += 1;
          const alternativesById = new Map<string, OptimizerAlternative>();
          catalogTracks.forEach((candidate) => {
            if (!isEligibleEdition(track, candidate)) return;
            const alternative = compareCandidate(track, candidate);
            if (!alternative) return;
            const previous = alternativesById.get(candidate.id);
            if (!previous || candidateRank(alternative) < candidateRank(previous)) {
              alternativesById.set(candidate.id, alternative);
            }
          });

          const alternatives = [...alternativesById.values()]
            .sort(
            (left, right) =>
              candidateRank(left) - candidateRank(right) ||
              Math.abs((track.duration_ms || 0) - (left.track.duration_ms || 0)) -
                Math.abs((track.duration_ms || 0) - (right.track.duration_ms || 0))
          );

          const recommendation =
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
                : "Nessuna versione alternativa verificabile è stata trovata nel catalogo Spotify.") +
              (searchTruncated
                ? " Risultati di ricerca limitati dal tetto configurato; approfondisci la ricerca prima di concludere che non esistano alternative."
                : ""),
            searchTruncated,
            searchPages,
            searchDepth: maxSearchPages,
          };
          if (!(await writeCachedFinding(track, finding))) checkpointFailures += 1;
          return finding;
        } catch (error) {
          if (
            error instanceof SpotifyApiRequestError &&
            (error.isQuotaExceeded || error.isRateLimited)
          ) throw error;
          failedSearches += 1;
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
      (batchCompleted) => {
        if (batchCompleted % 5 === 0 || batchCompleted === batch.length) {
          reportProgress(completed + batchCompleted);
        }
      }
    );

    findings.push(...batchFindings);
    completed += batchFindings.length;
    completedBatches += 1;
    reportProgress();
    options.onBatchComplete?.([...findings], getStats());
    if (options.shouldPause?.()) break;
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
  selectedPositions: number[],
  userId = ""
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
    const track = getRawTrack(originalItems[position]);
    if (!track?.uri) {
      throw new Error("Una delle posizioni selezionate non contiene più una traccia modificabile.");
    }
    const exactMatch = track.id === sourceTrack.id || track.uri === sourceTrack.uri;
    const linkedMatch = track.linked_from?.id === sourceTrack.id;
    const isrcMatch =
      Boolean(sourceTrack.external_ids?.isrc) &&
      track.external_ids?.isrc?.toUpperCase() ===
        sourceTrack.external_ids?.isrc?.toUpperCase();
    if (!exactMatch && !linkedMatch && !isrcMatch) {
      throw new Error(
        "La traccia in posizione " + (position + 1) +
        " non corrisponde più a quella selezionata. Esegui nuovamente la scansione."
      );
    }
    selectedUris.add(track.uri);
  });

  if (selectedUris.has(replacementTrack.uri)) {
    throw new Error(
      "La URI sostitutiva coincide con una delle URI originali da rimuovere. Operazione bloccata."
    );
  }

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
        "Spotify rimuove le occorrenze tramite URI e non isola i duplicati per posizione. " +
        "Seleziona tutte le occorrenze della stessa URI (posizioni " +
        allPositions.map((position) => position + 1).join(", ") +
        ") oppure escludi la playlist."
      );
    }
  });

  const originalUris = originalItems.map(getItemUri);
  const expectedFinalUris = originalItems.map((item, position) =>
    selectedPositionSet.has(position) ? replacementTrack.uri : getItemUri(item)
  );
  const replacementWasPresent = originalUris.includes(replacementTrack.uri);
  const originalOccurrences = positions.map((position) => ({
    position,
    uri: getItemUri(originalItems[position]) || "",
  }));
  const plannedRuns = buildInsertRuns(
    positions,
    (group) => group.map(() => replacementTrack.uri)
  );

  const journal: OptimizerOperationJournal = {
    id: createOperationId(),
    userId,
    kind: "replace",
    playlistId: scan.playlist.id,
    playlistName: scan.playlist.name,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    initialSnapshotId: confirmationDetails.snapshot_id || "",
    latestSnapshotId: confirmationDetails.snapshot_id || "",
    baseUris: originalUris,
    expectedFinalUris,
    plannedRuns,
    insertedRunPositions: [],
    pendingRunPosition: null,
    removeUris: [...selectedUris],
    status: "pending",
    phase: "prepared",
    replacementWasPresent,
  };

  // Persist the recovery journal before the first mutating request.
  await saveOptimizerOperation(journal);
  await executeOptimizerOperation(api, journal);

  const undoPlan: OptimizerUndoPlan | undefined = !replacementWasPresent
    ? {
        playlistId: scan.playlist.id,
        playlistName: scan.playlist.name,
        snapshotId: journal.latestSnapshotId,
        replacementUri: replacementTrack.uri,
        replacementWasPresent,
        originalOccurrences,
        expectedAfterUris: expectedFinalUris,
        expectedBeforeUris: originalUris,
      }
    : undefined;

  return {
    status: "completed",
    playlistId: scan.playlist.id,
    playlistName: scan.playlist.name,
    replacedOccurrences: positions.length,
    snapshotId: journal.latestSnapshotId,
    undoPlan,
    detail:
      "Sostituzione verificata: numero, ordine e URI delle tracce corrispondono all'anteprima." +
      (undoPlan
        ? " Ripristino disponibile finché la playlist non cambia."
        : " Ripristino automatico non disponibile: la versione sostitutiva era già presente nella playlist."),
  };
}

export async function restorePlaylistReplacement(
  api: SpotifyApi,
  plan: OptimizerUndoPlan,
  userId = ""
): Promise<void> {
  if (plan.replacementWasPresent) {
    throw new Error("La versione sostitutiva era già presente: il ripristino automatico non è sicuro.");
  }

  const details = await api.getPlaylistDetails(plan.playlistId);
  if (details.snapshot_id !== plan.snapshotId) {
    throw new Error(
      "La playlist è cambiata dopo la sostituzione. Ripristino bloccato per non sovrascrivere modifiche successive."
    );
  }

  const currentItems = await api.getPlaylistItems(plan.playlistId);
  const confirmation = await api.getPlaylistDetails(plan.playlistId);
  if (confirmation.snapshot_id !== plan.snapshotId) {
    throw new Error("La playlist è cambiata durante la verifica. Ripristino bloccato.");
  }

  const currentUris = currentItems.map(getItemUri);
  if (!arraysEqual(currentUris, plan.expectedAfterUris)) {
    throw new Error(
      "Il contenuto attuale non coincide con quello della sostituzione registrata. Ripristino bloccato."
    );
  }

  const originalOccurrences = [...plan.originalOccurrences].sort(
    (left, right) => left.position - right.position
  );
  if (originalOccurrences.some((occurrence) => !occurrence.uri)) {
    throw new Error("URI originale non disponibile per una delle occorrenze.");
  }

  const plannedRuns = buildInsertRuns(
    originalOccurrences.map((occurrence) => occurrence.position),
    (positions) => positions.map(
      (position) =>
        originalOccurrences.find((occurrence) => occurrence.position === position)!.uri
    )
  );

  const journal: OptimizerOperationJournal = {
    id: createOperationId(),
    userId,
    kind: "restore",
    playlistId: plan.playlistId,
    playlistName: plan.playlistName,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    initialSnapshotId: confirmation.snapshot_id || "",
    latestSnapshotId: confirmation.snapshot_id || "",
    baseUris: currentUris,
    expectedFinalUris: plan.expectedBeforeUris,
    plannedRuns,
    insertedRunPositions: [],
    pendingRunPosition: null,
    removeUris: [plan.replacementUri],
    status: "pending",
    phase: "prepared",
    replacementWasPresent: false,
  };

  await saveOptimizerOperation(journal);
  await executeOptimizerOperation(api, journal);
}

